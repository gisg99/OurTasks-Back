/**
 * Comentarios, bitácora y adjuntos de sprints y de sus actividades. Misma
 * forma de respuesta que los de proyecto (routes/comments.js, activity.js,
 * attachments.js) para que el front reutilice sus componentes.
 *
 *   /sprints/:id/comments · /sprint-tasks/:id/comments   (listar, crear)
 *   /sprint-comments/:id                                 (editar, borrar)
 *   /sprints/:id/activity · /sprint-tasks/:id/activity   (bitácora)
 *   /sprints/:id/attachments · /sprint-tasks/:id/attachments (listar, subir)
 *
 * Descargar y borrar adjuntos usa las rutas comunes /attachments/:id (la fila
 * vive en zyncro_adjuntos con sprint_id / sprint_task_id).
 */

const express = require('express');
const { randomUUID } = require('crypto');
const { T, query, withTransaction } = require('../db');
const { AppError, asyncHandler, forbidden, notFound } = require('../http/errors');
const { validate, pagination, fail } = require('../services/validation');
const { serializeBasic } = require('../services/users');
const { isInline } = require('../services/fileType');
const { storage } = require('../services/storage');
const { canAccessSprint, userHasSprintAccess, logSprint, UUID_RE } = require('../services/sprints');
const { canAccessTask } = require('../services/sprintTasks');

const USER_JSON = (a) => `json_build_object('id', ${a}.id, 'name', ${a}.name, 'role', ${a}.role,
  'github_username', ${a}.github_username)`;

// ── Comentarios ──────────────────────────────────────────────────────

const sprintComments = express.Router({ mergeParams: true });
const taskComments = express.Router({ mergeParams: true });
const comments = express.Router();

const bodyRule = (raw) => {
  if (typeof raw !== 'string') fail('Debe ser texto');
  if (!raw.trim()) fail('Es obligatorio');
  if (raw.length > 10000) fail('Máximo 10,000 caracteres');
  return raw;
};

const COMMENT_COLS = `c.id, c.sprint_id, c.task_id, c.body, c.edited_at, c.created_at, c.author_id, ${USER_JSON('u')} AS author`;

function serializeComment(row, user) {
  const own = row.author_id === user.id;
  return {
    kind: 'sprint',
    id: row.id,
    sprintId: row.sprint_id,
    taskId: row.task_id,
    body: row.body,
    author: serializeBasic(row.author),
    createdAt: row.created_at,
    editedAt: row.edited_at,
    permissions: { canEdit: own || user.role === 'admin', canDelete: own || user.role === 'admin' },
  };
}

async function listComments(req, res, where, param) {
  const { page, pageSize, offset } = pagination({ pageSize: 50, ...req.query });
  const { rows } = await query(
    `SELECT ${COMMENT_COLS}, count(*) OVER () AS total_rows
       FROM ${T.sprint_comentarios} c JOIN ${T.usuarios} u ON u.id = c.author_id
      WHERE ${where} AND c.deleted_at IS NULL
      ORDER BY c.created_at, c.id
      LIMIT ${pageSize} OFFSET ${offset}`,
    [param],
  );
  res.json({
    items: rows.map((r) => serializeComment(r, req.user)),
    total: rows[0] ? Number(rows[0].total_rows) : 0,
    page,
    pageSize,
  });
}

async function createComment(req, res, { sprintId, taskId }) {
  const { body } = validate(req.body, { body: bodyRule });
  const { rows } = await query(
    `WITH c AS (
       INSERT INTO ${T.sprint_comentarios} (sprint_id, task_id, author_id, body)
       VALUES ($1, $2, $3, $4) RETURNING *)
     SELECT ${COMMENT_COLS} FROM c JOIN ${T.usuarios} u ON u.id = c.author_id`,
    [sprintId, taskId, req.user.id, body],
  );
  res.status(201).json({ comment: serializeComment(rows[0], req.user) });
}

sprintComments.get(
  '/',
  asyncHandler(async (req, res) => {
    const sprint = await canAccessSprint(req.user, req.params.id);
    await listComments(req, res, 'c.sprint_id = $1', sprint.id);
  }),
);
sprintComments.post(
  '/',
  asyncHandler(async (req, res) => {
    const sprint = await canAccessSprint(req.user, req.params.id);
    await createComment(req, res, { sprintId: sprint.id, taskId: null });
  }),
);
taskComments.get(
  '/',
  asyncHandler(async (req, res) => {
    const task = await canAccessTask({ query }, req.user, req.params.id);
    await listComments(req, res, 'c.task_id = $1', task.id);
  }),
);
taskComments.post(
  '/',
  asyncHandler(async (req, res) => {
    const task = await canAccessTask({ query }, req.user, req.params.id);
    await createComment(req, res, { sprintId: null, taskId: task.id });
  }),
);

async function loadComment(client, user, id) {
  if (!UUID_RE.test(String(id))) throw notFound('Comentario no encontrado');
  const { rows } = await client.query(
    `SELECT c.*, coalesce(c.sprint_id, t.sprint_id) AS owner_sprint_id, t.number AS task_number,
            s.created_by AS sprint_created_by, s.owner_id AS sprint_owner_id
       FROM ${T.sprint_comentarios} c
       LEFT JOIN ${T.sprint_tareas} t ON t.id = c.task_id
       JOIN ${T.sprints} s ON s.id = coalesce(c.sprint_id, t.sprint_id)
      WHERE c.id = $1 AND c.deleted_at IS NULL AND (t.id IS NULL OR t.deleted_at IS NULL)
      FOR UPDATE OF c`,
    [id],
  );
  const c = rows[0];
  const sprint = c && { id: c.owner_sprint_id, created_by: c.sprint_created_by, owner_id: c.sprint_owner_id };
  if (!c || !(await userHasSprintAccess(sprint, user, client))) throw notFound('Comentario no encontrado');
  return c;
}

const canModify = (user, c) => user.role === 'admin' || c.author_id === user.id;

comments.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const { body } = validate(req.body, { body: bodyRule });
    const row = await withTransaction(async (client) => {
      const c = await loadComment(client, req.user, req.params.id);
      if (!canModify(req.user, c)) throw forbidden('Solo el autor o un Admin pueden editarlo');
      if (body !== c.body) {
        await client.query(`UPDATE ${T.sprint_comentarios} SET body = $2, edited_at = now() WHERE id = $1`, [c.id, body]);
      }
      return c;
    });
    const { rows } = await query(
      `SELECT ${COMMENT_COLS} FROM ${T.sprint_comentarios} c JOIN ${T.usuarios} u ON u.id = c.author_id WHERE c.id = $1`,
      [row.id],
    );
    res.json({ comment: serializeComment(rows[0], req.user) });
  }),
);

comments.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    await withTransaction(async (client) => {
      const c = await loadComment(client, req.user, req.params.id);
      if (!canModify(req.user, c)) throw forbidden('Solo el autor o un Admin pueden borrarlo');
      await client.query(`UPDATE ${T.sprint_comentarios} SET deleted_at = now() WHERE id = $1`, [c.id]);
      await logSprint(client, {
        sprintId: c.owner_sprint_id,
        taskId: c.task_id,
        actorId: req.user.id,
        action: 'comment.deleted',
        payload: { comment_id: c.id, author_id: c.author_id, number: c.task_number ?? undefined },
      });
    });
    res.status(204).end();
  }),
);

// ── Bitácora ─────────────────────────────────────────────────────────

const sprintActivity = express.Router({ mergeParams: true });
const taskActivity = express.Router({ mergeParams: true });

/** Llaves del payload con ids de usuario que se resuelven a nombres en `users`. */
const USER_KEYS = ['user_id', 'author_id', 'from_user_id', 'to_user_id'];

async function listActivity(req, res, where, param) {
  const { page, pageSize, offset } = pagination({ pageSize: 50, ...req.query });
  const { rows } = await query(
    `SELECT a.id, a.action, a.payload, a.created_at, a.task_id,
            t.number AS task_number, t.title AS task_title, s.key AS sprint_key,
            ${USER_JSON('u')} AS actor,
            count(*) OVER () AS total_rows
       FROM ${T.sprint_bitacora} a
       JOIN ${T.usuarios} u ON u.id = a.actor_id
       JOIN ${T.sprints} s ON s.id = a.sprint_id
       LEFT JOIN ${T.sprint_tareas} t ON t.id = a.task_id
      WHERE ${where}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT ${pageSize} OFFSET ${offset}`,
    [param],
  );
  const ids = new Set();
  for (const r of rows) for (const k of USER_KEYS) if (r.payload?.[k]) ids.add(r.payload[k]);
  const users = {};
  if (ids.size > 0) {
    const { rows: us } = await query(
      `SELECT id, name, role, github_username FROM ${T.usuarios} WHERE id = ANY($1::uuid[])`,
      [[...ids]],
    );
    for (const u of us) users[u.id] = serializeBasic(u);
  }
  res.json({
    items: rows.map((r) => ({
      id: String(r.id),
      action: r.action,
      payload: r.payload,
      actor: serializeBasic(r.actor),
      task: r.task_id
        ? { id: r.task_id, number: r.task_number, title: r.task_title, ref: `${r.sprint_key}-${r.task_number}` }
        : null,
      createdAt: r.created_at,
    })),
    users,
    total: rows[0] ? Number(rows[0].total_rows) : 0,
    page,
    pageSize,
  });
}

sprintActivity.get(
  '/',
  asyncHandler(async (req, res) => {
    const sprint = await canAccessSprint(req.user, req.params.id);
    await listActivity(req, res, 'a.sprint_id = $1', sprint.id);
  }),
);
taskActivity.get(
  '/',
  asyncHandler(async (req, res) => {
    const task = await canAccessTask({ query }, req.user, req.params.id);
    await listActivity(req, res, 'a.task_id = $1', task.id);
  }),
);

// ── Adjuntos ─────────────────────────────────────────────────────────

const sprintAttachments = express.Router({ mergeParams: true });
const taskAttachments = express.Router({ mergeParams: true });

const ATT_COLS = `a.id, a.sprint_id, a.sprint_task_id, a.original_name, a.mime_type, a.size_bytes, a.created_at,
  a.uploaded_by, ${USER_JSON('u')} AS uploader`;

function serializeAttachment(row, user) {
  return {
    id: row.id,
    sprintId: row.sprint_id,
    taskId: row.sprint_task_id,
    name: row.original_name,
    mimeType: row.mime_type,
    size: Number(row.size_bytes),
    previewable: isInline(row.mime_type),
    uploadedBy: serializeBasic(row.uploader),
    createdAt: row.created_at,
    downloadUrl: `/api/zyncro/attachments/${row.id}/download`,
    permissions: { canDelete: user.role === 'admin' || row.uploaded_by === user.id },
  };
}

async function listAttachments(req, res, where, param) {
  const { rows } = await query(
    `SELECT ${ATT_COLS} FROM ${T.adjuntos} a JOIN ${T.usuarios} u ON u.id = a.uploaded_by
      WHERE ${where} AND a.deleted_at IS NULL ORDER BY a.created_at DESC`,
    [param],
  );
  res.json({ items: rows.map((r) => serializeAttachment(r, req.user)) });
}

async function upload(req, res, { sprintId, taskId, number }) {
  // Requerido aquí (y no arriba) para no crear un ciclo con routes/attachments.js.
  const { receiveAndUpload } = require('./attachments');
  if (!storage().isConfigured()) {
    throw new AppError(503, 'storage_unavailable', 'El almacenamiento de archivos no está configurado');
  }
  const key = taskId
    ? `${storage().prefix()}sprints/${sprintId}/tasks/${taskId}/${randomUUID()}`
    : `${storage().prefix()}sprints/${sprintId}/${randomUUID()}`;
  const file = await receiveAndUpload(req, key);
  try {
    const row = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `WITH a AS (
           INSERT INTO ${T.adjuntos} (sprint_id, sprint_task_id, uploaded_by, original_name, storage_key, mime_type, size_bytes)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *)
         SELECT ${ATT_COLS} FROM a JOIN ${T.usuarios} u ON u.id = a.uploaded_by`,
        [taskId ? null : sprintId, taskId, req.user.id, file.originalName, key, file.mime, file.size],
      );
      await logSprint(client, {
        sprintId,
        taskId,
        actorId: req.user.id,
        action: 'attachment.added',
        payload: { attachment_id: rows[0].id, name: file.originalName, size: file.size, number },
      });
      return rows[0];
    });
    res.status(201).json({ attachment: serializeAttachment(row, req.user) });
  } catch (err) {
    await storage().remove(key).catch(() => {});
    throw err;
  }
}

sprintAttachments.get(
  '/',
  asyncHandler(async (req, res) => {
    const sprint = await canAccessSprint(req.user, req.params.id);
    await listAttachments(req, res, 'a.sprint_id = $1', sprint.id);
  }),
);
sprintAttachments.post(
  '/',
  asyncHandler(async (req, res) => {
    const sprint = await canAccessSprint(req.user, req.params.id);
    await upload(req, res, { sprintId: sprint.id, taskId: null });
  }),
);
taskAttachments.get(
  '/',
  asyncHandler(async (req, res) => {
    const task = await canAccessTask({ query }, req.user, req.params.id);
    await listAttachments(req, res, 'a.sprint_task_id = $1', task.id);
  }),
);
taskAttachments.post(
  '/',
  asyncHandler(async (req, res) => {
    const task = await canAccessTask({ query }, req.user, req.params.id);
    await upload(req, res, { sprintId: task.sprint_id, taskId: task.id, number: task.number });
  }),
);

module.exports = {
  sprintComments,
  taskComments,
  comments,
  sprintActivity,
  taskActivity,
  sprintAttachments,
  taskAttachments,
};
