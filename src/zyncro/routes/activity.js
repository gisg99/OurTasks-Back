/**
 * Bitácora (RF-ACT): GET /projects/:id/activity y GET /tasks/:id/activity.
 * Más recientes primero, paginada. Los ids de usuario que vienen en el
 * payload (asignaciones, miembros) se resuelven a nombres en `users`, para
 * que el front no tenga que pedirlos uno por uno.
 */

const express = require('express');
const { T, query } = require('../db');
const { asyncHandler } = require('../http/errors');
const { pagination } = require('../services/validation');
const { canAccessProject } = require('../services/access');
const { canAccessTask } = require('../services/tasks');
const { serializeBasic } = require('../services/users');

const projectActivity = express.Router({ mergeParams: true });
const taskActivity = express.Router({ mergeParams: true });

const USER_COLS = 'id, name, role, github_username';

async function list(req, res, where, param) {
  const { page, pageSize, offset } = pagination({ pageSize: 50, ...req.query });
  const { rows } = await query(
    `SELECT a.id, a.action, a.payload, a.created_at, a.task_id,
            t.number AS task_number, t.title AS task_title, p.key AS project_key,
            json_build_object('id', u.id, 'name', u.name, 'role', u.role, 'github_username', u.github_username) AS actor,
            count(*) OVER () AS total_rows
       FROM ${T.actividad} a
       JOIN ${T.usuarios} u ON u.id = a.actor_id
       JOIN ${T.proyectos} p ON p.id = a.project_id
       LEFT JOIN ${T.tareas} t ON t.id = a.task_id
      WHERE ${where}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT ${pageSize} OFFSET ${offset}`,
    [param],
  );

  // Usuarios mencionados en los payloads (user_id, author_id).
  const ids = new Set();
  for (const r of rows) {
    for (const k of ['user_id', 'author_id']) if (r.payload?.[k]) ids.add(r.payload[k]);
  }
  const users = {};
  if (ids.size > 0) {
    const { rows: us } = await query(`SELECT ${USER_COLS} FROM ${T.usuarios} WHERE id = ANY($1::uuid[])`, [[...ids]]);
    for (const u of us) users[u.id] = serializeBasic(u);
  }

  res.json({
    items: rows.map((r) => ({
      id: String(r.id),
      action: r.action,
      payload: r.payload,
      actor: serializeBasic(r.actor),
      task: r.task_id
        ? { id: r.task_id, number: r.task_number, title: r.task_title, ref: `${r.project_key}-${r.task_number}` }
        : null,
      createdAt: r.created_at,
    })),
    users,
    total: rows[0] ? Number(rows[0].total_rows) : 0,
    page,
    pageSize,
  });
}

// Del proyecto: incluye también los eventos de sus tareas.
projectActivity.get(
  '/',
  asyncHandler(async (req, res) => {
    const project = await canAccessProject(req.user, req.params.id);
    await list(req, res, 'a.project_id = $1', project.id);
  }),
);

taskActivity.get(
  '/',
  asyncHandler(async (req, res) => {
    const task = await canAccessTask({ query }, req.user, req.params.id);
    await list(req, res, 'a.task_id = $1', task.id);
  }),
);

module.exports = { projectActivity, taskActivity };
