/**
 * Sprints: trabajos cortos con su propia lista de actividades. Modelo
 * independiente de los proyectos (tablas zyncro_sprint_*, ver
 * sql/007_sprints.up.sql); aquí viven acceso, validación, serialización,
 * bitácora y miembros.
 *
 * Acceso "solo participantes": Admin, creador, responsable (owner_id) y
 * miembros. Sin acceso se responde 404, no 403, igual que en proyectos.
 *
 *   Ver / crear actividades / comentar → cualquier participante.
 *   Editar datos y participantes       → Admin, creador o responsable.
 *   Eliminar (solo sin actividades)    → Admin o creador.
 */

const { T, query } = require('../db');
const { v, optional, fail } = require('./validation');
const { serializeBasic } = require('./users');
const { badRequest, conflict, notFound } = require('../http/errors');

const STATUSES = ['not_started', 'active', 'paused', 'completed', 'archived'];
const TASK_STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'blocked'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[A-Za-z]{2,6}$/;

// Fechas como texto YYYY-MM-DD (ver PROJECT_COLS en access.js).
const SPRINT_COLS = `id, key, name, description, status, owner_id, start_date::text AS start_date,
  end_date::text AS end_date, task_seq, created_by, created_at, updated_at`;

const USER_COLS = 'id, name, role, github_username';

function sprintKey() {
  return (raw) => {
    if (typeof raw !== 'string') fail('Debe ser texto');
    const k = raw.trim().toUpperCase();
    if (!/^[A-Z]{2,6}$/.test(k)) fail('De 2 a 6 letras, sin números ni espacios');
    return k;
  };
}

function uuidList() {
  return (raw) => {
    if (raw === null || raw === undefined) return [];
    if (!Array.isArray(raw)) fail('Debe ser una lista');
    if (raw.some((id) => typeof id !== 'string' || !UUID_RE.test(id))) fail('Contiene ids inválidos');
    return [...new Set(raw)];
  };
}

const rules = {
  key: sprintKey(),
  name: v.string({ min: 1, max: 200 }),
  description: (raw) => (raw === null || raw === undefined ? '' : v.string({ max: 50000, trim: false })(raw)),
  status: v.enumOf(STATUSES),
  owner_id: optional(v.string({ pattern: UUID_RE, patternMessage: 'Usuario inválido' })),
  start_date: optional(v.date()),
  end_date: optional(v.date()),
  member_ids: uuidList(),
};

function checkDates(start, end) {
  if (start && end && end < start) {
    throw badRequest('Datos inválidos', { end_date: 'Debe ser igual o posterior al inicio' });
  }
}

function mapUniqueViolation(err) {
  if (err.code === '23505' && err.constraint === 'zyncro_sprints_key_uq') {
    return conflict('La clave ya está en uso', { key: 'Ya está en uso por otro sprint' });
  }
  return err;
}

// ── Acceso ───────────────────────────────────────────────────────────

/** Predicado SQL de visibilidad para listados (alias de zyncro_sprints). */
function visibleSprintSql(alias, userParam, adminParam) {
  return `(${adminParam}::boolean
    OR ${alias}.created_by = ${userParam}
    OR ${alias}.owner_id = ${userParam}
    OR EXISTS (SELECT 1 FROM ${T.sprint_miembros} sm
                WHERE sm.sprint_id = ${alias}.id AND sm.user_id = ${userParam}))`;
}

/** `sprint` necesita { id, created_by, owner_id }. */
async function userHasSprintAccess(sprint, { id, role }, client = { query }) {
  if (role === 'admin' || sprint.created_by === id || sprint.owner_id === id) return true;
  const { rowCount } = await client.query(
    `SELECT 1 FROM ${T.sprint_miembros} WHERE sprint_id = $1 AND user_id = $2`,
    [sprint.id, id],
  );
  return rowCount > 0;
}

/** Carga el sprint por id (uuid) o clave y verifica acceso; 404 si no. */
async function canAccessSprint(user, ref, client = { query }) {
  const raw = String(ref || '');
  let where;
  if (UUID_RE.test(raw)) where = 'id = $1';
  else if (KEY_RE.test(raw)) where = 'key = upper($1)';
  else throw notFound('Sprint no encontrado');
  const { rows } = await client.query(`SELECT ${SPRINT_COLS} FROM ${T.sprints} WHERE ${where}`, [raw]);
  const sprint = rows[0];
  if (!sprint || !(await userHasSprintAccess(sprint, user, client))) throw notFound('Sprint no encontrado');
  return sprint;
}

function canEditSprint(user, sprint) {
  return user.role === 'admin' || sprint.created_by === user.id || sprint.owner_id === user.id;
}

function canDeleteSprint(user, sprint) {
  return user.role === 'admin' || sprint.created_by === user.id;
}

// ── Bitácora ─────────────────────────────────────────────────────────

/**
 * Solo inserción, dentro de la transacción del cambio. Acciones:
 * sprint.created, sprint.updated, sprint.member_added, sprint.member_removed,
 * task.created, task.updated, task.status_changed, task.assigned,
 * task.unassigned, task.deleted, task.restored, attachment.added,
 * attachment.deleted, comment.deleted (las de actividad usan los mismos
 * nombres que las tareas de proyecto para que el front las describa igual).
 */
async function logSprint(client, { sprintId, taskId = null, actorId, action, payload = {} }) {
  await client.query(
    `INSERT INTO ${T.sprint_bitacora} (sprint_id, task_id, actor_id, action, payload)
     VALUES ($1, $2, $3, $4, $5)`,
    [sprintId, taskId, actorId, action, JSON.stringify(payload)],
  );
}

// ── Serialización ────────────────────────────────────────────────────

function progressOf(total, done) {
  return total > 0 ? Math.round((done / total) * 100) : 0;
}

const basicFromJson = (u) => (u ? serializeBasic(u) : null);

function serializeListItem(row, user) {
  const total = Number(row.task_total || 0);
  const done = Number(row.task_done || 0);
  return {
    kind: 'sprint',
    id: row.id,
    key: row.key,
    name: row.name,
    status: row.status,
    startDate: row.start_date,
    endDate: row.end_date,
    owner: basicFromJson(row.owner),
    stats: { total, done, progress: progressOf(total, done) },
    members: (row.members || []).map(basicFromJson),
    memberCount: Number(row.member_count || 0),
    isCreator: row.created_by === user.id,
    updatedAt: row.updated_at,
  };
}

function serializeDetail(sprint, { members, creator, owner, counts }, user) {
  const byStatus = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
  for (const c of counts) byStatus[c.status] = Number(c.n);
  const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
  return {
    kind: 'sprint',
    id: sprint.id,
    key: sprint.key,
    name: sprint.name,
    description: sprint.description,
    status: sprint.status,
    startDate: sprint.start_date,
    endDate: sprint.end_date,
    owner: basicFromJson(owner),
    createdBy: basicFromJson(creator),
    createdAt: sprint.created_at,
    updatedAt: sprint.updated_at,
    hasTasks: sprint.task_seq > 0,
    members: members.map(serializeBasic),
    stats: { total, done: byStatus.done, progress: progressOf(total, byStatus.done), byStatus },
    permissions: {
      canEdit: canEditSprint(user, sprint),
      canDelete: canDeleteSprint(user, sprint) && sprint.task_seq === 0,
    },
  };
}

async function loadDetailParts(client, sprint) {
  const [members, creator, owner, counts] = await Promise.all([
    client.query(
      `SELECT u.${USER_COLS.split(', ').join(', u.')}
         FROM ${T.sprint_miembros} sm JOIN ${T.usuarios} u ON u.id = sm.user_id
        WHERE sm.sprint_id = $1 ORDER BY lower(u.name)`,
      [sprint.id],
    ),
    client.query(`SELECT ${USER_COLS} FROM ${T.usuarios} WHERE id = $1`, [sprint.created_by]),
    sprint.owner_id
      ? client.query(`SELECT ${USER_COLS} FROM ${T.usuarios} WHERE id = $1`, [sprint.owner_id])
      : { rows: [] },
    client.query(
      `SELECT status, count(*) AS n FROM ${T.sprint_tareas}
        WHERE sprint_id = $1 AND deleted_at IS NULL GROUP BY status`,
      [sprint.id],
    ),
  ]);
  return { members: members.rows, creator: creator.rows[0], owner: owner.rows[0], counts: counts.rows };
}

async function detailResponse(client, sprint, user) {
  return { sprint: serializeDetail(sprint, await loadDetailParts(client, sprint), user) };
}

// ── Participantes ────────────────────────────────────────────────────

async function assertActiveUsers(client, ids, field) {
  if (ids.length === 0) return;
  const { rows } = await client.query(`SELECT id FROM ${T.usuarios} WHERE id = ANY($1::uuid[]) AND is_active`, [ids]);
  if (rows.length !== ids.length) {
    throw badRequest('Datos inválidos', { [field]: 'Hay usuarios inexistentes o desactivados' });
  }
}

/**
 * Quien deja de participar (lo quitaron de miembros o dejó de ser
 * responsable) queda desasignado de las actividades abiertas, con registro.
 */
async function unassignUsersWithoutAccess(client, sprintId, actorId) {
  const { rows } = await client.query(
    `DELETE FROM ${T.sprint_tarea_asignados} ta
      USING ${T.sprint_tareas} t, ${T.sprints} s, ${T.usuarios} u
      WHERE ta.task_id = t.id AND t.sprint_id = s.id AND u.id = ta.user_id
        AND s.id = $1 AND t.status <> 'done' AND t.deleted_at IS NULL
        AND u.role <> 'admin' AND s.created_by <> ta.user_id
        AND s.owner_id IS DISTINCT FROM ta.user_id
        AND NOT EXISTS (SELECT 1 FROM ${T.sprint_miembros} sm
                         WHERE sm.sprint_id = s.id AND sm.user_id = ta.user_id)
      RETURNING ta.task_id, ta.user_id, t.number`,
    [sprintId],
  );
  for (const r of rows) {
    await logSprint(client, {
      sprintId,
      taskId: r.task_id,
      actorId,
      action: 'task.unassigned',
      payload: { user_id: r.user_id, number: r.number, reason: 'lost_sprint_access' },
    });
  }
  return rows;
}

/** Reemplaza la lista de miembros. */
async function replaceMembers(client, sprint, userIds, actorId) {
  await assertActiveUsers(client, userIds, 'member_ids');
  const { rows: current } = await client.query(`SELECT user_id FROM ${T.sprint_miembros} WHERE sprint_id = $1`, [
    sprint.id,
  ]);
  const actuales = new Set(current.map((r) => r.user_id));
  const nuevos = new Set(userIds);
  const toAdd = userIds.filter((id) => !actuales.has(id));
  const toRemove = [...actuales].filter((id) => !nuevos.has(id));
  for (const id of toAdd) {
    await client.query(`INSERT INTO ${T.sprint_miembros} (sprint_id, user_id, added_by) VALUES ($1, $2, $3)`, [
      sprint.id,
      id,
      actorId,
    ]);
    await logSprint(client, { sprintId: sprint.id, actorId, action: 'sprint.member_added', payload: { user_id: id } });
  }
  if (toRemove.length > 0) {
    await client.query(`DELETE FROM ${T.sprint_miembros} WHERE sprint_id = $1 AND user_id = ANY($2::uuid[])`, [
      sprint.id,
      toRemove,
    ]);
    for (const id of toRemove) {
      await logSprint(client, { sprintId: sprint.id, actorId, action: 'sprint.member_removed', payload: { user_id: id } });
    }
  }
  const unassigned = await unassignUsersWithoutAccess(client, sprint.id, actorId);
  return { added: toAdd, removed: toRemove, unassigned };
}

module.exports = {
  STATUSES,
  UUID_RE,
  SPRINT_COLS,
  USER_COLS,
  rules,
  checkDates,
  mapUniqueViolation,
  visibleSprintSql,
  userHasSprintAccess,
  canAccessSprint,
  canEditSprint,
  canDeleteSprint,
  logSprint,
  serializeListItem,
  detailResponse,
  assertActiveUsers,
  replaceMembers,
  unassignUsersWithoutAccess,
};
