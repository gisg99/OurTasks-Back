/**
 * Actividades de sprint. Dos routers, con la misma forma que las tareas de
 * proyecto para que el front reutilice sus vistas:
 *   sprintTasks → /sprints/:id/tasks…   (listar, crear, borradas)
 *   tasks       → /sprint-tasks/:id…    (detalle, editar, mover, asignar, borrar, restaurar)
 * Todo pasa por canAccessSprint / canAccessTask: sin acceso, 404.
 */

const express = require('express');
const { T, query, withTransaction } = require('../db');
const { asyncHandler, forbidden, notFound, conflict } = require('../http/errors');
const { validate, likeEscape, pagination, v } = require('../services/validation');
const { diffFields } = require('../services/activity');
const { serializeBasic } = require('../services/users');
const { RESTORE_DAYS } = require('../jobs');
const { canAccessSprint, logSprint, UUID_RE } = require('../services/sprints');
const S = require('../services/sprintTasks');

const sprintTasks = express.Router({ mergeParams: true });
const tasks = express.Router();

const SORTS = {
  position: 't.status, t.position',
  number: 't.number',
  due_date: 't.due_date',
  priority: `array_position(ARRAY['urgent','high','medium','low']::text[], t.priority::text)`,
  status: `array_position(ARRAY['todo','in_progress','in_review','blocked','done']::text[], t.status::text)`,
  updated_at: 't.updated_at',
};

function listFilter(raw, allowed) {
  if (typeof raw !== 'string' || !raw) return [];
  return raw.split(',').filter((x) => allowed.includes(x));
}

sprintTasks.get(
  '/',
  asyncHandler(async (req, res) => {
    const sprint = await canAccessSprint(req.user, req.params.id);
    const today = S.todayFrom(req.query.today);
    const params = [sprint.id];
    const where = ['t.sprint_id = $1', 't.deleted_at IS NULL'];

    const statuses = listFilter(req.query.status, S.STATUSES);
    if (statuses.length) {
      params.push(statuses);
      where.push(`t.status::text = ANY($${params.length})`);
    }
    const priorities = listFilter(req.query.priority, S.PRIORITIES);
    if (priorities.length) {
      params.push(priorities);
      where.push(`t.priority::text = ANY($${params.length})`);
    }
    const assignee = req.query.assignee === 'me' ? req.user.id : req.query.assignee;
    if (assignee === 'none') {
      where.push(`NOT EXISTS (SELECT 1 FROM ${T.sprint_tarea_asignados} x WHERE x.task_id = t.id)`);
    } else if (typeof assignee === 'string' && UUID_RE.test(assignee)) {
      params.push(assignee);
      where.push(
        `EXISTS (SELECT 1 FROM ${T.sprint_tarea_asignados} x WHERE x.task_id = t.id AND x.user_id = $${params.length})`,
      );
    }
    if (req.query.overdue === '1') {
      params.push(today);
      where.push(`t.due_date < $${params.length}::date AND t.status <> 'done'`);
    }
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      params.push(`%${likeEscape(req.query.q.trim())}%`);
      where.push(`t.title ILIKE $${params.length}`);
    }

    const sort = SORTS[req.query.sort] ? req.query.sort : 'position';
    const dir = req.query.dir === 'desc' ? 'DESC' : 'ASC';
    const all = req.query.all === '1';
    const { page, pageSize, offset } = all ? { page: 1, pageSize: 1000, offset: 0 } : pagination(req.query);

    const { rows } = await query(
      `SELECT ${S.TASK_SELECT}, count(*) OVER () AS total_rows
         FROM ${S.FROM}
        WHERE ${where.join(' AND ')}
        ORDER BY ${SORTS[sort]} ${dir} NULLS LAST, t.number ${dir}
        LIMIT ${pageSize} OFFSET ${offset}`,
      params,
    );
    res.json({
      items: rows.map((r) => S.serializeTask(r, { today, withDescription: false })),
      total: rows[0] ? Number(rows[0].total_rows) : 0,
      page,
      pageSize,
    });
  }),
);

sprintTasks.post(
  '/',
  asyncHandler(async (req, res) => {
    const data = validate({ status: 'todo', priority: 'medium', ...req.body }, S.rules);
    S.checkDates(data.start_date, data.due_date);

    const task = await withTransaction(async (client) => {
      const sprint = await canAccessSprint(req.user, req.params.id, client);
      await S.assertAssignable(client, sprint, data.assignee_ids);
      // El UPDATE … RETURNING bloquea el sprint: números consecutivos sin choques.
      const { rows: seq } = await client.query(
        `UPDATE ${T.sprints} SET task_seq = task_seq + 1 WHERE id = $1 RETURNING task_seq`,
        [sprint.id],
      );
      const position = await S.endOfColumn(client, sprint.id, data.status);
      const { rows } = await client.query(
        `INSERT INTO ${T.sprint_tareas}
           (sprint_id, number, title, description, status, priority, start_date, due_date,
            position, created_by, completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $11 THEN now() END)
         RETURNING id, sprint_id, number`,
        [
          sprint.id,
          seq[0].task_seq,
          data.title,
          data.description,
          data.status,
          data.priority,
          data.start_date,
          data.due_date,
          position,
          req.user.id,
          data.status === 'done',
        ],
      );
      const created = rows[0];
      await logSprint(client, {
        sprintId: sprint.id,
        taskId: created.id,
        actorId: req.user.id,
        action: 'task.created',
        payload: { number: created.number, title: data.title, status: data.status },
      });
      await S.replaceAssignees(client, created, sprint, data.assignee_ids, req.user.id);
      return S.reload(client, created.id);
    });
    res.status(201).json({ task: S.serializeTask(task, { today: S.todayFrom(req.query.today) }) });
  }),
);

// Papelera del sprint (solo Admin), restaurable 30 días.
sprintTasks.get(
  '/deleted',
  asyncHandler(async (req, res) => {
    const sprint = await canAccessSprint(req.user, req.params.id);
    if (req.user.role !== 'admin') throw forbidden('Solo administradores');
    const { rows } = await query(
      `SELECT ${S.TASK_SELECT}
         FROM ${S.FROM}
        WHERE t.sprint_id = $1 AND t.deleted_at IS NOT NULL
          AND t.deleted_at > now() - make_interval(days => $2)
        ORDER BY t.deleted_at DESC`,
      [sprint.id, RESTORE_DAYS],
    );
    res.json({ items: rows.map((r) => S.serializeTask(r, { withDescription: false })) });
  }),
);

// ── /sprint-tasks/:id ────────────────────────────────────────────────

async function taskDetail(client, row, user, today) {
  const { rows: creator } = await client.query(
    `SELECT id, name, role, github_username FROM ${T.usuarios} WHERE id = $1`,
    [row.created_by],
  );
  return {
    ...S.serializeTask(row, { today }),
    createdBy: creator[0] ? serializeBasic(creator[0]) : null,
    permissions: { canDelete: S.canDeleteTask(user, row) },
  };
}

tasks.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const row = await S.canAccessTask({ query }, req.user, req.params.id);
    res.json({ task: await taskDetail({ query }, row, req.user, S.todayFrom(req.query.today)) });
  }),
);

const EDITABLE = ['title', 'description', 'status', 'priority', 'start_date', 'due_date'];

tasks.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, Object.fromEntries(EDITABLE.map((k) => [k, S.rules[k]])), { partial: true });

    const row = await withTransaction(async (client) => {
      const task = await S.canAccessTask(client, req.user, req.params.id, { forUpdate: true });
      S.checkDates(
        'start_date' in data ? data.start_date : task.start_date,
        'due_date' in data ? data.due_date : task.due_date,
      );
      const sets = [];
      const params = [task.id];
      for (const k of Object.keys(data)) {
        params.push(data[k]);
        sets.push(`${k} = $${params.length}`);
      }
      const cambiaStatus = 'status' in data && data.status !== task.status;
      if (cambiaStatus) {
        sets.push(`completed_at = ${data.status === 'done' ? 'now()' : 'NULL'}`);
        params.push(await S.endOfColumn(client, task.sprint_id, data.status));
        sets.push(`position = $${params.length}`);
      }
      if (sets.length === 0) return task;

      await client.query(`UPDATE ${T.sprint_tareas} SET ${sets.join(', ')} WHERE id = $1`, params);
      const updated = await S.reload(client, task.id);

      if (cambiaStatus) {
        await logSprint(client, {
          sprintId: task.sprint_id,
          taskId: task.id,
          actorId: req.user.id,
          action: 'task.status_changed',
          payload: { number: task.number, from: task.status, to: data.status },
        });
      }
      const campos = Object.keys(data).filter((k) => !['status', 'description'].includes(k));
      const changes = diffFields(task, updated, campos);
      if ('description' in data && data.description !== task.description) changes.description = { changed: true };
      if (Object.keys(changes).length > 0) {
        await logSprint(client, {
          sprintId: task.sprint_id,
          taskId: task.id,
          actorId: req.user.id,
          action: 'task.updated',
          payload: { number: task.number, changes },
        });
      }
      return updated;
    });
    res.json({ task: await taskDetail({ query }, row, req.user, S.todayFrom(req.query.today)) });
  }),
);

// Drag & drop → { status, beforeId?, afterId? }
tasks.patch(
  '/:id/move',
  asyncHandler(async (req, res) => {
    const opt = (raw) => (raw === null || raw === undefined ? null : v.string({ pattern: UUID_RE })(raw));
    const data = validate(req.body, { status: S.rules.status, beforeId: opt, afterId: opt });

    const row = await withTransaction(async (client) => {
      const task = await S.canAccessTask(client, req.user, req.params.id, { forUpdate: true });
      const position = await S.positionBetween(client, task, data.status, data.beforeId, data.afterId);
      await client.query(
        `UPDATE ${T.sprint_tareas}
            SET position = $2, status = $3,
                completed_at = CASE WHEN $4 THEN coalesce(completed_at, now()) ELSE NULL END
          WHERE id = $1`,
        [task.id, position, data.status, data.status === 'done'],
      );
      if (data.status !== task.status) {
        await logSprint(client, {
          sprintId: task.sprint_id,
          taskId: task.id,
          actorId: req.user.id,
          action: 'task.status_changed',
          payload: { number: task.number, from: task.status, to: data.status },
        });
      }
      return S.reload(client, task.id);
    });
    res.json({ task: S.serializeTask(row, { today: S.todayFrom(req.query.today), withDescription: false }) });
  }),
);

tasks.put(
  '/:id/assignees',
  asyncHandler(async (req, res) => {
    const { user_ids: ids } = validate(req.body, { user_ids: S.rules.assignee_ids });
    const row = await withTransaction(async (client) => {
      const task = await S.canAccessTask(client, req.user, req.params.id, { forUpdate: true });
      await S.replaceAssignees(client, task, S.sprintOf(task), ids, req.user.id);
      return S.reload(client, task.id);
    });
    res.json({ task: await taskDetail({ query }, row, req.user, S.todayFrom(req.query.today)) });
  }),
);

// Borrado lógico; Admin o quien la creó.
tasks.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    await withTransaction(async (client) => {
      const task = await S.canAccessTask(client, req.user, req.params.id, { forUpdate: true });
      if (!S.canDeleteTask(req.user, task)) throw forbidden('Solo quien la creó o un Admin pueden eliminarla');
      await client.query(`UPDATE ${T.sprint_tareas} SET deleted_at = now() WHERE id = $1`, [task.id]);
      await logSprint(client, {
        sprintId: task.sprint_id,
        taskId: task.id,
        actorId: req.user.id,
        action: 'task.deleted',
        payload: { number: task.number, title: task.title },
      });
    });
    res.status(204).end();
  }),
);

tasks.post(
  '/:id/restore',
  asyncHandler(async (req, res) => {
    if (req.user.role !== 'admin') throw notFound('Actividad no encontrada');
    const row = await withTransaction(async (client) => {
      const task = await S.canAccessTask(client, req.user, req.params.id, { includeDeleted: true, forUpdate: true });
      if (!task.deleted_at) throw conflict('La actividad no está eliminada');
      if (Date.now() - new Date(task.deleted_at).getTime() > RESTORE_DAYS * 864e5) {
        throw conflict(`Solo se pueden restaurar actividades eliminadas hace menos de ${RESTORE_DAYS} días`);
      }
      const position = await S.endOfColumn(client, task.sprint_id, task.status);
      await client.query(`UPDATE ${T.sprint_tareas} SET deleted_at = NULL, position = $2 WHERE id = $1`, [
        task.id,
        position,
      ]);
      await logSprint(client, {
        sprintId: task.sprint_id,
        taskId: task.id,
        actorId: req.user.id,
        action: 'task.restored',
        payload: { number: task.number },
      });
      return S.reload(client, task.id);
    });
    res.json({ task: await taskDetail({ query }, row, req.user, S.todayFrom(req.query.today)) });
  }),
);

module.exports = { sprintTasks, tasks };
