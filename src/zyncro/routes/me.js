/**
 * /me — perfil propio (RF-USR-01..03, RF-AUTH-05). Requiere sesión.
 */

const express = require('express');
const { T, query, withTransaction } = require('../db');
const { asyncHandler, AppError } = require('../http/errors');
const { destroyUserSessions } = require('../services/sessions');
const { hashPassword, verifyPassword } = require('../services/passwords');
const { validate, v } = require('../services/validation');
const { rules, SELECT_COLS, serializeFull, mapUniqueViolation } = require('../services/users');
const { visibleProjectSql } = require('../services/access');
const Tk = require('../services/tasks');
const St = require('../services/sprintTasks');
const { visibleSprintSql } = require('../services/sprints');

const router = express.Router();

router.get(
  '/',
  asyncHandler(async (req, res) => {
    res.json({ user: serializeFull(req.user) });
  }),
);

// El email no se edita desde aquí: es el identificador de login y lo cambia un
// Admin con PATCH /users/:id.
const PROFILE_RULES = {
  name: rules.name,
  birth_date: rules.birth_date,
  github_username: rules.github_username,
};

router.patch(
  '/',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, PROFILE_RULES, { partial: true });
    const keys = Object.keys(data);
    if (keys.length === 0) return res.json({ user: serializeFull(req.user) });

    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
    try {
      const { rows } = await query(
        `UPDATE ${T.usuarios} SET ${sets} WHERE id = $1 RETURNING ${SELECT_COLS}`,
        [req.user.id, ...keys.map((k) => data[k])],
      );
      return res.json({ user: serializeFull(rows[0]) });
    } catch (err) {
      throw mapUniqueViolation(err);
    }
  }),
);

// RF-AUTH-05: pide la actual y cierra las demás sesiones.
router.patch(
  '/password',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, {
      current_password: v.string({ min: 1, max: 200, trim: false }),
      new_password: rules.password,
    });
    await withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT password_hash FROM ${T.usuarios} WHERE id = $1 FOR UPDATE`,
        [req.user.id],
      );
      if (!(await verifyPassword(data.current_password, rows[0]?.password_hash))) {
        throw new AppError(400, 'validation_error', 'Datos inválidos', {
          current_password: 'La contraseña actual no es correcta',
        });
      }
      await client.query(`UPDATE ${T.usuarios} SET password_hash = $2 WHERE id = $1`, [
        req.user.id,
        await hashPassword(data.new_password),
      ]);
      await destroyUserSessions(req.user.id, req.sessionId, client);
    });
    req.log.info('password_changed');
    res.status(204).end();
  }),
);

/**
 * RF-VIEW-03 / CA-12: tareas abiertas asignadas a mí en proyectos a los que
 * sigo teniendo acceso, más mis actividades abiertas de sprints, agrupadas por vencidas / hoy / próximas / sin fecha.
 * "Hoy" lo manda el navegador (?today=YYYY-MM-DD) para respetar su zona.
 */
router.get(
  '/tasks',
  asyncHandler(async (req, res) => {
    const today = Tk.todayFrom(req.query.today);
    const { rows } = await query(
      `SELECT ${Tk.TASK_SELECT}
         FROM ${T.tarea_asignados} mine
         JOIN ${T.tareas} t ON t.id = mine.task_id
         JOIN ${T.proyectos} p ON p.id = t.project_id
        WHERE mine.user_id = $1 AND t.deleted_at IS NULL AND t.status <> 'done'
          AND p.status <> 'archived'
          AND ${visibleProjectSql('p', '$1', '$2')}
        ORDER BY t.due_date ASC NULLS LAST,
                 array_position(ARRAY['urgent','high','medium','low']::text[], t.priority::text),
                 t.updated_at DESC
        LIMIT 500`,
      [req.user.id, req.user.role === 'admin'],
    );
    // Actividades de sprint: se mezclan con las de proyecto; cada una trae
    // `kind` para que el front la etiquete y la abra en su pantalla.
    const { rows: sprintRows } = await query(
      `SELECT ${St.TASK_SELECT}
         FROM ${T.sprint_tarea_asignados} mine
         JOIN ${T.sprint_tareas} t ON t.id = mine.task_id
         JOIN ${T.sprints} s ON s.id = t.sprint_id
        WHERE mine.user_id = $1 AND t.deleted_at IS NULL AND t.status <> 'done'
          AND s.status <> 'archived'
          AND ${visibleSprintSql('s', '$1', '$2')}
        LIMIT 500`,
      [req.user.id, req.user.role === 'admin'],
    );

    const PRIO = ['urgent', 'high', 'medium', 'low'];
    const all = [
      ...rows.map((r) => ({ r, task: Tk.serializeTask(r, { today, withDescription: false }) })),
      ...sprintRows.map((r) => ({ r, task: St.serializeTask(r, { today, withDescription: false }) })),
    ].sort(
      (a, b) =>
        (a.r.due_date || '9999-99-99').localeCompare(b.r.due_date || '9999-99-99') ||
        PRIO.indexOf(a.r.priority) - PRIO.indexOf(b.r.priority) ||
        new Date(b.r.updated_at) - new Date(a.r.updated_at),
    );

    const groups = { overdue: [], today: [], upcoming: [], no_date: [] };
    for (const { r, task } of all) {
      if (!r.due_date) groups.no_date.push(task);
      else if (r.due_date < today) groups.overdue.push(task);
      else if (r.due_date === today) groups.today.push(task);
      else groups.upcoming.push(task);
    }
    res.json({ today, groups, total: all.length });
  }),
);

module.exports = router;
