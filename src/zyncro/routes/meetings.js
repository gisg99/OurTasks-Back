/**
 * Agenda: reuniones y sus comentarios. Requiere sesión.
 *
 *   /meetings?from=&to=      (listar por rango, crear)
 *   /meetings/:id            (ver, editar, eliminar)
 *   /meetings/:id/comments   (listar, comentar)
 *   /meeting-comments/:id    (editar, borrar)
 *
 * Los comentarios responden con la misma forma que los de proyecto y sprint
 * para que el front reutilice su componente.
 */

const express = require('express');
const { T, query, withTransaction } = require('../db');
const { asyncHandler, badRequest, forbidden, notFound } = require('../http/errors');
const { validate, pagination, fail } = require('../services/validation');
const { UUID_RE, canAccessProject } = require('../services/access');
const { serializeBasic } = require('../services/users');
const M = require('../services/meetings');

const meetings = express.Router();
const meetingComments = express.Router();

const COLS = ['title', 'reason', 'link', 'starts_at', 'ends_at', 'project_id'];
// El calendario pide 6 semanas; se deja holgura sin permitir pedir todo.
const MAX_RANGE_MS = 100 * 24 * 60 * 60 * 1000;

/** Solo se puede ligar un proyecto que quien edita puede ver. */
async function assertProject(client, user, projectId) {
  try {
    await canAccessProject(user, projectId, client);
  } catch (err) {
    if (err.status !== 404) throw err;
    throw badRequest('Datos inválidos', { project_id: 'El proyecto no existe o no tienes acceso' });
  }
}

meetings.get(
  '/',
  asyncHandler(async (req, res) => {
    const { from, to } = validate(req.query, { from: M.instant(), to: M.instant() });
    if (to <= from) throw badRequest('Datos inválidos', { to: 'Debe ser posterior a from' });
    if (to - from > MAX_RANGE_MS) throw badRequest('Datos inválidos', { to: 'El rango máximo es de 100 días' });
    const rows = await M.listMeetings(req.user, from, to);
    res.json({ items: rows.map((r) => M.serializeMeeting(r, req.user)) });
  }),
);

meetings.post(
  '/',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, M.rules);
    M.checkSchedule(data.starts_at, data.ends_at);
    const meeting = await withTransaction(async (client) => {
      if (data.project_id) await assertProject(client, req.user, data.project_id);
      const { rows } = await client.query(
        `INSERT INTO ${T.reuniones} (${COLS.join(', ')}, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [...COLS.map((c) => data[c]), req.user.id],
      );
      await M.replaceMembers(client, rows[0].id, data.member_ids, req.user.id);
      return M.canAccessMeeting(req.user, rows[0].id, client);
    });
    res.status(201).json({ meeting: M.serializeMeeting(meeting, req.user) });
  }),
);

meetings.get(
  '/:id',
  asyncHandler(async (req, res) => {
    res.json({ meeting: M.serializeMeeting(await M.canAccessMeeting(req.user, req.params.id), req.user) });
  }),
);

meetings.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, M.rules, { partial: true });
    const meeting = await withTransaction(async (client) => {
      const current = await M.canAccessMeeting(req.user, req.params.id, client, { lock: true });
      if (!M.canEditMeeting(req.user, current)) throw forbidden('Solo quien la creó o un Admin pueden editarla');
      M.checkSchedule(data.starts_at || current.starts_at, data.ends_at || current.ends_at);
      if (data.project_id && data.project_id !== current.project_id) {
        await assertProject(client, req.user, data.project_id);
      }
      const keys = COLS.filter((c) => c in data);
      if (keys.length > 0) {
        await client.query(
          `UPDATE ${T.reuniones} SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`,
          [current.id, ...keys.map((k) => data[k])],
        );
      }
      if (data.member_ids) await M.replaceMembers(client, current.id, data.member_ids, req.user.id);
      return M.canAccessMeeting(req.user, current.id, client);
    });
    res.json({ meeting: M.serializeMeeting(meeting, req.user) });
  }),
);

meetings.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const meeting = await M.canAccessMeeting(req.user, req.params.id);
    if (!M.canEditMeeting(req.user, meeting)) throw forbidden('Solo quien la creó o un Admin pueden eliminarla');
    await query(`DELETE FROM ${T.reuniones} WHERE id = $1`, [meeting.id]);
    req.log.info('meeting_deleted', { meetingId: meeting.id });
    res.status(204).end();
  }),
);

// ── Comentarios ──────────────────────────────────────────────────────

const bodyRule = (raw) => {
  if (typeof raw !== 'string') fail('Debe ser texto');
  if (!raw.trim()) fail('Es obligatorio');
  if (raw.length > 10000) fail('Máximo 10,000 caracteres');
  return raw;
};

const COMMENT_COLS = `c.id, c.meeting_id, c.author_id, c.body, c.edited_at, c.created_at, ${M.USER_JSON('u')} AS author`;

const canModify = (user, c) => user.role === 'admin' || c.author_id === user.id;

function serializeComment(row, user) {
  return {
    kind: 'meeting',
    id: row.id,
    meetingId: row.meeting_id,
    body: row.body,
    author: serializeBasic(row.author),
    createdAt: row.created_at,
    editedAt: row.edited_at,
    permissions: { canEdit: canModify(user, row), canDelete: canModify(user, row) },
  };
}

meetings.get(
  '/:id/comments',
  asyncHandler(async (req, res) => {
    const meeting = await M.canAccessMeeting(req.user, req.params.id);
    const { page, pageSize, offset } = pagination({ pageSize: 50, ...req.query });
    const { rows } = await query(
      `SELECT ${COMMENT_COLS}, count(*) OVER () AS total_rows
         FROM ${T.reunion_comentarios} c JOIN ${T.usuarios} u ON u.id = c.author_id
        WHERE c.meeting_id = $1 AND c.deleted_at IS NULL
        ORDER BY c.created_at, c.id
        LIMIT ${pageSize} OFFSET ${offset}`,
      [meeting.id],
    );
    res.json({
      items: rows.map((r) => serializeComment(r, req.user)),
      total: rows[0] ? Number(rows[0].total_rows) : 0,
      page,
      pageSize,
    });
  }),
);

meetings.post(
  '/:id/comments',
  asyncHandler(async (req, res) => {
    const meeting = await M.canAccessMeeting(req.user, req.params.id);
    const { body } = validate(req.body, { body: bodyRule });
    const { rows } = await query(
      `WITH c AS (
         INSERT INTO ${T.reunion_comentarios} (meeting_id, author_id, body) VALUES ($1, $2, $3) RETURNING *)
       SELECT ${COMMENT_COLS} FROM c JOIN ${T.usuarios} u ON u.id = c.author_id`,
      [meeting.id, req.user.id, body],
    );
    res.status(201).json({ comment: serializeComment(rows[0], req.user) });
  }),
);

/** Comentario vigente de una reunión a la que el usuario tiene acceso; 404 si no. */
async function loadComment(user, id) {
  if (!UUID_RE.test(String(id))) throw notFound('Comentario no encontrado');
  const { rows } = await query(
    `SELECT ${COMMENT_COLS}
       FROM ${T.reunion_comentarios} c
       JOIN ${T.usuarios} u ON u.id = c.author_id
       JOIN ${T.reuniones} m ON m.id = c.meeting_id
      WHERE c.id = $3 AND c.deleted_at IS NULL AND ${M.visibleMeetingSql('m', '$1', '$2')}`,
    [user.id, user.role === 'admin', id],
  );
  if (!rows[0]) throw notFound('Comentario no encontrado');
  return rows[0];
}

meetingComments.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const { body } = validate(req.body, { body: bodyRule });
    const c = await loadComment(req.user, req.params.id);
    if (!canModify(req.user, c)) throw forbidden('Solo el autor o un Admin pueden editarlo');
    if (body !== c.body) {
      await query(
        `UPDATE ${T.reunion_comentarios} SET body = $2, edited_at = now() WHERE id = $1 AND deleted_at IS NULL`,
        [c.id, body],
      );
    }
    res.json({ comment: serializeComment(await loadComment(req.user, c.id), req.user) });
  }),
);

meetingComments.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const c = await loadComment(req.user, req.params.id);
    if (!canModify(req.user, c)) throw forbidden('Solo el autor o un Admin pueden borrarlo');
    await query(`UPDATE ${T.reunion_comentarios} SET deleted_at = now() WHERE id = $1`, [c.id]);
    res.status(204).end();
  }),
);

module.exports = { meetings, meetingComments };
