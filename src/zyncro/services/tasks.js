/**
 * Reglas, consultas y serialización de tareas (RF-TSK).
 */

const { T } = require('../db');
const { v, optional, fail } = require('./validation');
const { logActivity } = require('./activity');
const { serializeBasic } = require('./users');
const { UUID_RE, userHasAccess } = require('./access');
const { badRequest, notFound } = require('../http/errors');

const STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'blocked'];
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const POSITION_STEP = 1024;

const rules = {
  title: v.string({ min: 1, max: 500 }),
  description: (raw) => (raw === null || raw === undefined ? '' : v.string({ max: 50000, trim: false })(raw)),
  status: v.enumOf(STATUSES),
  priority: v.enumOf(PRIORITIES),
  start_date: optional(v.date()),
  due_date: optional(v.date()),
  group_id: (raw) => {
    if (raw === null || raw === undefined || raw === '') return null;
    return v.string({ pattern: UUID_RE, patternMessage: 'Grupo inválido' })(raw);
  },
  assignee_ids: (raw) => {
    if (raw === null || raw === undefined) return [];
    if (!Array.isArray(raw)) fail('Debe ser una lista');
    if (raw.some((id) => typeof id !== 'string' || !UUID_RE.test(id))) fail('Contiene ids inválidos');
    return [...new Set(raw)];
  },
};

/** RF-TSK-04: límite ≥ inicio, con valores combinados. */
function checkDates(start, due) {
  if (start && due && due < start) {
    throw badRequest('Datos inválidos', { due_date: 'Debe ser igual o posterior al inicio' });
  }
}

/**
 * Columnas de tarea + clave del proyecto + asignados en un solo SELECT
 * (RNF-PERF-02: sin N+1). Requiere `t` (tareas) y `p` (proyectos) en el FROM.
 */
const TASK_SELECT = `
  t.id, t.project_id, p.key AS project_key, p.name AS project_name, t.number, t.title,
  t.description, t.status, t.priority, t.start_date::text AS start_date,
  t.due_date::text AS due_date, t.position, t.created_by, t.completed_at,
  t.deleted_at, t.created_at, t.updated_at, t.group_id,
  (SELECT g.name FROM ${T.tarea_grupos} g WHERE g.id = t.group_id) AS group_name,
  coalesce((SELECT json_agg(json_build_object(
              'id', u.id, 'name', u.name, 'role', u.role,
              'github_username', u.github_username)
            ORDER BY lower(u.name))
       FROM ${T.tarea_asignados} ta JOIN ${T.usuarios} u ON u.id = ta.user_id
      WHERE ta.task_id = t.id), '[]'::json) AS assignees`;

function isOverdue(row, today) {
  return Boolean(row.due_date && row.status !== 'done' && row.due_date < today);
}

function serializeTask(row, { today, withDescription = true } = {}) {
  const out = {
    id: row.id,
    projectId: row.project_id,
    projectKey: row.project_key,
    projectName: row.project_name,
    number: row.number,
    ref: `${row.project_key}-${row.number}`,
    title: row.title,
    status: row.status,
    priority: row.priority,
    startDate: row.start_date,
    dueDate: row.due_date,
    // Como texto: numeric puede tener más precisión que un double.
    position: String(row.position),
    groupId: row.group_id || null,
    groupName: row.group_name || null,
    overdue: isOverdue(row, today || todayUtc()),
    assignees: (row.assignees || []).map(serializeBasic),
    createdBy: row.created_by,
    completedAt: row.completed_at,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (withDescription) out.description = row.description;
  return out;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

/** "Hoy" del navegador (YYYY-MM-DD) si viene y es válido; si no, UTC. */
function todayFrom(q) {
  const s = typeof q === 'string' ? q : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : todayUtc();
}

/**
 * Carga una tarea (no borrada salvo includeDeleted) por uuid o por
 * referencia `WEB-12`, con su proyecto. No verifica acceso.
 */
async function findTask(client, ref, { includeDeleted = false, forUpdate = false } = {}) {
  const raw = String(ref || '');
  let where;
  let params;
  const m = /^([A-Za-z]{2,6})-(\d{1,9})$/.exec(raw);
  if (UUID_RE.test(raw)) {
    where = 't.id = $1';
    params = [raw];
  } else if (m) {
    where = 'p.key = upper($1) AND t.number = $2';
    params = [m[1], Number(m[2])];
  } else {
    return null;
  }
  const { rows } = await client.query(
    `SELECT ${TASK_SELECT}, p.visibility AS project_visibility, p.created_by AS project_created_by
       FROM ${T.tareas} t JOIN ${T.proyectos} p ON p.id = t.project_id
      WHERE ${where} ${includeDeleted ? '' : 'AND t.deleted_at IS NULL'}
      ${forUpdate ? 'FOR UPDATE OF t' : ''}`,
    params,
  );
  return rows[0] || null;
}

/** Carga la tarea y verifica acceso a su proyecto; 404 si no hay acceso (sección 2). */
async function canAccessTask(client, user, ref, opts) {
  const task = await findTask(client, ref, opts);
  if (!task) throw notFound('Tarea no encontrada');
  const project = { id: task.project_id, visibility: task.project_visibility, created_by: task.project_created_by };
  if (!(await userHasAccess(project, user, client))) throw notFound('Tarea no encontrada');
  return task;
}

/** Eliminar: Admin o quien la creó (sección 2). */
function canDeleteTask(user, task) {
  return user.role === 'admin' || task.created_by === user.id;
}

/** Posición al final de una columna. */
async function endOfColumn(client, projectId, status) {
  const { rows } = await client.query(
    `SELECT (coalesce(max(position), 0) + $3)::text AS pos FROM ${T.tareas}
      WHERE project_id = $1 AND status = $2 AND deleted_at IS NULL`,
    [projectId, status, POSITION_STEP],
  );
  return rows[0].pos;
}

/**
 * RF-TSK-07: posición fraccional entre vecinos. `beforeId` es la tarjeta que
 * queda arriba y `afterId` la que queda abajo, ambas en la columna destino.
 * Se calcula en SQL con numeric (precisión arbitraria): nunca se reindexa.
 */
async function positionBetween(client, task, status, beforeId, afterId) {
  const ids = [beforeId, afterId].filter(Boolean);
  const vecinos = {};
  if (ids.length > 0) {
    const { rows } = await client.query(
      `SELECT id, position::text AS position FROM ${T.tareas}
        WHERE id = ANY($1::uuid[]) AND project_id = $2 AND status = $3
          AND deleted_at IS NULL AND id <> $4`,
      [ids, task.project_id, status, task.id],
    );
    for (const r of rows) vecinos[r.id] = r.position;
    for (const id of ids) {
      if (!vecinos[id]) {
        throw badRequest('Datos inválidos', {
          [id === beforeId ? 'beforeId' : 'afterId']: 'No es una tarea de esa columna',
        });
      }
    }
  }
  const a = beforeId ? vecinos[beforeId] : null;
  const b = afterId ? vecinos[afterId] : null;
  if (!a && !b) return endOfColumn(client, task.project_id, status);
  const { rows } = await client.query(
    `SELECT (CASE
               WHEN $1::numeric IS NOT NULL AND $2::numeric IS NOT NULL THEN ($1::numeric + $2::numeric) / 2
               WHEN $1::numeric IS NOT NULL THEN $1::numeric + $3
               ELSE $2::numeric - $3
             END)::text AS pos`,
    [a, b, POSITION_STEP],
  );
  return rows[0].pos;
}

/**
 * RF-TSK-05 / CA-06: solo usuarios activos con acceso al proyecto.
 * Devuelve el detalle de error por campo si alguno no cumple.
 */
async function assertAssignable(client, project, ids) {
  if (ids.length === 0) return;
  const { rows } = await client.query(
    `SELECT id, role FROM ${T.usuarios} WHERE id = ANY($1::uuid[]) AND is_active`,
    [ids],
  );
  const activos = new Map(rows.map((r) => [r.id, r]));
  for (const id of ids) {
    const u = activos.get(id);
    if (!u || !(await userHasAccess(project, u, client))) {
      throw badRequest('Datos inválidos', {
        assignee_ids: 'Solo se puede asignar a usuarios activos con acceso al proyecto',
      });
    }
  }
}

/** Reemplaza asignados y registra cada alta/baja (RF-ACT-01). */
async function replaceAssignees(client, task, project, ids, actorId) {
  await assertAssignable(client, project, ids);
  const { rows } = await client.query(`SELECT user_id FROM ${T.tarea_asignados} WHERE task_id = $1`, [task.id]);
  const actuales = new Set(rows.map((r) => r.user_id));
  const nuevos = new Set(ids);
  const add = ids.filter((id) => !actuales.has(id));
  const remove = [...actuales].filter((id) => !nuevos.has(id));
  for (const id of add) {
    await client.query(
      `INSERT INTO ${T.tarea_asignados} (task_id, user_id, assigned_by) VALUES ($1, $2, $3)`,
      [task.id, id, actorId],
    );
    await logActivity(client, {
      projectId: task.project_id,
      taskId: task.id,
      actorId,
      action: 'task.assigned',
      payload: { user_id: id, number: task.number },
    });
  }
  if (remove.length > 0) {
    await client.query(`DELETE FROM ${T.tarea_asignados} WHERE task_id = $1 AND user_id = ANY($2::uuid[])`, [
      task.id,
      remove,
    ]);
    for (const id of remove) {
      await logActivity(client, {
        projectId: task.project_id,
        taskId: task.id,
        actorId,
        action: 'task.unassigned',
        payload: { user_id: id, number: task.number },
      });
    }
  }
}

/** Relee la tarea con asignados tras un cambio. */
async function reload(client, id) {
  const { rows } = await client.query(
    `SELECT ${TASK_SELECT} FROM ${T.tareas} t JOIN ${T.proyectos} p ON p.id = t.project_id WHERE t.id = $1`,
    [id],
  );
  return rows[0];
}

module.exports = {
  STATUSES,
  PRIORITIES,
  rules,
  checkDates,
  TASK_SELECT,
  serializeTask,
  todayFrom,
  findTask,
  canAccessTask,
  canDeleteTask,
  endOfColumn,
  positionBetween,
  assertAssignable,
  replaceAssignees,
  reload,
};
