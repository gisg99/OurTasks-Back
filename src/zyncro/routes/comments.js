/**
 * Comentarios en proyecto y tarea (RF-CMT). Tres routers:
 *   projectComments → /projects/:id/comments
 *   taskComments    → /tasks/:id/comments
 *   comments        → /comments/:id (editar / borrar)
 * Acceso por canAccessProject / canAccessTask: sin acceso, 404 (CA-04).
 * El cuerpo es Markdown; se guarda tal cual y el front lo sanitiza al
 * renderizar (RNF-SEC-03, CA-11).
 */

const express = require('express');
const { T, query, withTransaction } = require('../db');
const { asyncHandler, forbidden, notFound } = require('../http/errors');
const { validate, pagination, fail } = require('../services/validation');
const { canAccessProject, userHasAccess, UUID_RE } = require('../services/access');
const { canAccessTask } = require('../services/tasks');
const { logActivity } = require('../services/activity');
const { serializeBasic } = require('../services/users');

const projectComments = express.Router({ mergeParams: true });
const taskComments = express.Router({ mergeParams: true });
const comments = express.Router();

// RF-CMT-01: 1–10,000 caracteres; espacios al inicio/fin se conservan (Markdown).
const bodyRule = (raw) => {
  if (typeof raw !== 'string') fail('Debe ser texto');
  if (!raw.trim()) fail('Es obligatorio');
  if (raw.length > 10000) fail('Máximo 10,000 caracteres');
  return raw;
};

const COLS = `c.id, c.project_id, c.task_id, c.body, c.edited_at, c.created_at, c.author_id,
  json_build_object('id', u.id, 'name', u.name, 'role', u.role, 'github_username', u.github_username) AS author`;

function serialize(row, user) {
  const own = row.author_id === user.id;
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    body: row.body,
    author: serializeBasic(row.author),
    createdAt: row.created_at,
    editedAt: row.edited_at,
    permissions: { canEdit: own || user.role === 'admin', canDelete: own || user.role === 'admin' },
  };
}

/** Lista cronológica paginada (más antiguos primero). */
async function list(req, res, where, param) {
  const { page, pageSize, offset } = pagination({ pageSize: 50, ...req.query });
  const { rows } = await query(
    `SELECT ${COLS}, count(*) OVER () AS total_rows
       FROM ${T.comentarios} c JOIN ${T.usuarios} u ON u.id = c.author_id
      WHERE ${where} AND c.deleted_at IS NULL
      ORDER BY c.created_at, c.id
      LIMIT ${pageSize} OFFSET ${offset}`,
    [param],
  );
  res.json({
    items: rows.map((r) => serialize(r, req.user)),
    total: rows[0] ? Number(rows[0].total_rows) : 0,
    page,
    pageSize,
  });
}

async function create(req, res, { projectId, taskId }) {
  const { body } = validate(req.body, { body: bodyRule });
  const { rows } = await query(
    `WITH c AS (
       INSERT INTO ${T.comentarios} (project_id, task_id, author_id, body)
       VALUES ($1, $2, $3, $4) RETURNING *)
     SELECT ${COLS} FROM c JOIN ${T.usuarios} u ON u.id = c.author_id`,
    [projectId, taskId, req.user.id, body],
  );
  res.status(201).json({ comment: serialize(rows[0], req.user) });
}

projectComments.get(
  '/',
  asyncHandler(async (req, res) => {
    const project = await canAccessProject(req.user, req.params.id);
    await list(req, res, 'c.project_id = $1', project.id);
  }),
);
projectComments.post(
  '/',
  asyncHandler(async (req, res) => {
    const project = await canAccessProject(req.user, req.params.id);
    await create(req, res, { projectId: project.id, taskId: null });
  }),
);

taskComments.get(
  '/',
  asyncHandler(async (req, res) => {
    const task = await canAccessTask({ query }, req.user, req.params.id);
    await list(req, res, 'c.task_id = $1', task.id);
  }),
);
taskComments.post(
  '/',
  asyncHandler(async (req, res) => {
    const task = await canAccessTask({ query }, req.user, req.params.id);
    await create(req, res, { projectId: null, taskId: task.id });
  }),
);

/**
 * Carga un comentario no borrado y verifica acceso a su proyecto (directo o
 * vía la tarea). Devuelve la fila con `owner_project_id`.
 */
async function loadComment(client, user, id) {
  if (!UUID_RE.test(String(id))) throw notFound('Comentario no encontrado');
  const { rows } = await client.query(
    `SELECT c.*, coalesce(c.project_id, t.project_id) AS owner_project_id, t.number AS task_number,
            p.visibility, p.created_by AS project_created_by
       FROM ${T.comentarios} c
       LEFT JOIN ${T.tareas} t ON t.id = c.task_id
       JOIN ${T.proyectos} p ON p.id = coalesce(c.project_id, t.project_id)
      WHERE c.id = $1 AND c.deleted_at IS NULL AND (t.id IS NULL OR t.deleted_at IS NULL)
      FOR UPDATE OF c`,
    [id],
  );
  const c = rows[0];
  const project = c && { id: c.owner_project_id, visibility: c.visibility, created_by: c.project_created_by };
  if (!c || !(await userHasAccess(project, user, client))) throw notFound('Comentario no encontrado');
  return c;
}

const canModify = (user, c) => user.role === 'admin' || c.author_id === user.id;

// RF-CMT-02: solo autor o Admin; marca "editado".
comments.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const { body } = validate(req.body, { body: bodyRule });
    const row = await withTransaction(async (client) => {
      const c = await loadComment(client, req.user, req.params.id);
      if (!canModify(req.user, c)) throw forbidden('Solo el autor o un Admin pueden editarlo');
      if (body === c.body) return c;
      await client.query(`UPDATE ${T.comentarios} SET body = $2, edited_at = now() WHERE id = $1`, [c.id, body]);
      return c;
    });
    const { rows } = await query(
      `SELECT ${COLS} FROM ${T.comentarios} c JOIN ${T.usuarios} u ON u.id = c.author_id WHERE c.id = $1`,
      [row.id],
    );
    res.json({ comment: serialize(rows[0], req.user) });
  }),
);

// RF-CMT-02: borrado lógico, queda en la bitácora (RF-ACT-01 "borrado").
comments.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    await withTransaction(async (client) => {
      const c = await loadComment(client, req.user, req.params.id);
      if (!canModify(req.user, c)) throw forbidden('Solo el autor o un Admin pueden borrarlo');
      await client.query(`UPDATE ${T.comentarios} SET deleted_at = now() WHERE id = $1`, [c.id]);
      await logActivity(client, {
        projectId: c.owner_project_id,
        taskId: c.task_id,
        actorId: req.user.id,
        action: 'comment.deleted',
        payload: { comment_id: c.id, author_id: c.author_id, number: c.task_number ?? undefined },
      });
    });
    res.status(204).end();
  }),
);

module.exports = { projectComments, taskComments, comments };
