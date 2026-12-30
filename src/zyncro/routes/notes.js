/**
 * /notes — notas tipo post-it (ampliación, fuera de la sección 5).
 *
 *   GET    /notes                    las que el usuario puede ver, recientes primero
 *   POST   /notes                    crear
 *   PATCH  /notes/:id                editar (solo el autor)
 *   DELETE /notes/:id                borrar (autor o Admin)
 *   POST   /notes/:id/attachments    adjuntar un archivo (solo el autor)
 *
 * Ver y borrar un adjunto usa las rutas comunes /attachments/:id(/download).
 * Las reglas de visibilidad están en services/notes.js.
 */

const express = require('express');
const { randomUUID } = require('crypto');
const { T, query, withTransaction } = require('../db');
const { AppError, asyncHandler, badRequest, forbidden } = require('../http/errors');
const { validate, fail } = require('../services/validation');
const { UUID_RE, canAccessProject } = require('../services/access');
const { serializeBasic } = require('../services/users');
const { isInline } = require('../services/fileType');
const { storage } = require('../services/storage');
const N = require('../services/notes');
const { receiveAndUpload, removeFromStorage } = require('./attachments');

const router = express.Router();

const USER_JSON = (a) => `json_build_object('id', ${a}.id, 'name', ${a}.name, 'role', ${a}.role,
  'github_username', ${a}.github_username)`;

const COLS = `n.id, n.body, n.color, n.visibility, n.project_id, n.author_id, n.created_at, n.updated_at,
  ${USER_JSON('u')} AS author,
  CASE WHEN p.id IS NULL THEN NULL
       ELSE json_build_object('id', p.id, 'key', p.key, 'name', p.name, 'color', p.color) END AS project,
  coalesce((SELECT json_agg(${USER_JSON('ru')} ORDER BY lower(ru.name), ru.id)
              FROM ${T.nota_destinatarios} d JOIN ${T.usuarios} ru ON ru.id = d.user_id
             WHERE d.note_id = n.id), '[]'::json) AS recipients,
  coalesce((SELECT json_agg(json_build_object('id', a.id, 'original_name', a.original_name,
                     'mime_type', a.mime_type, 'size_bytes', a.size_bytes, 'created_at', a.created_at)
                   ORDER BY a.created_at, a.id)
              FROM ${T.adjuntos} a WHERE a.note_id = n.id AND a.deleted_at IS NULL), '[]'::json) AS attachments`;

const FROM = `${T.notas} n JOIN ${T.usuarios} u ON u.id = n.author_id
  LEFT JOIN ${T.proyectos} p ON p.id = n.project_id`;

function serializeAttachment(a) {
  return {
    id: a.id,
    name: a.original_name,
    mimeType: a.mime_type,
    size: Number(a.size_bytes),
    previewable: isInline(a.mime_type),
    createdAt: a.created_at,
    downloadUrl: `/api/zyncro/attachments/${a.id}/download`,
  };
}

function serialize(row, user) {
  return {
    id: row.id,
    body: row.body,
    color: row.color,
    visibility: row.visibility,
    author: serializeBasic(row.author),
    project: row.project,
    recipients: row.recipients.map(serializeBasic),
    attachments: row.attachments.map(serializeAttachment),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    permissions: { canEdit: N.canEditNote(user, row), canDelete: N.canDeleteNote(user, row) },
  };
}

async function fetchOne(client, id, user) {
  const { rows } = await client.query(`SELECT ${COLS} FROM ${FROM} WHERE n.id = $1`, [id]);
  return serialize(rows[0], user);
}

// ── Validación ───────────────────────────────────────────────────────
const rules = {
  // Los saltos de línea y espacios internos se conservan; solo no puede ir vacía.
  body: (raw) => {
    if (typeof raw !== 'string') fail('Debe ser texto');
    if (!raw.trim()) fail('Escribe algo en la nota');
    if (raw.length > N.MAX_BODY) fail(`Máximo ${N.MAX_BODY.toLocaleString('es-MX')} caracteres`);
    return raw;
  },
  color: (raw) => (N.COLORS.includes(raw) ? raw : fail('Color inválido')),
  visibility: (raw) => (N.VISIBILITIES.includes(raw) ? raw : fail(`Debe ser uno de: ${N.VISIBILITIES.join(', ')}`)),
  recipientIds: (raw) => {
    if (raw === null || raw === undefined) return [];
    if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string' || !UUID_RE.test(x))) fail('Lista de personas inválida');
    const ids = [...new Set(raw.map((x) => x.toLowerCase()))];
    if (ids.length > N.MAX_RECIPIENTS) fail(`Máximo ${N.MAX_RECIPIENTS} personas`);
    return ids;
  },
  projectId: (raw) => {
    if (raw === null || raw === undefined || raw === '') return null;
    if (typeof raw !== 'string' || !UUID_RE.test(raw)) fail('Proyecto inválido');
    return raw;
  },
};

/** El proyecto debe existir y ser visible para quien escribe la nota. */
async function assertProject(client, user, projectId) {
  if (!projectId) return;
  try {
    await canAccessProject(user, projectId, client);
  } catch (err) {
    if (err instanceof AppError && err.status === 404) {
      throw badRequest('Datos inválidos', { projectId: 'Proyecto no encontrado' });
    }
    throw err;
  }
}

/**
 * Reemplaza los destinatarios. Con alcance "selected" exige al menos una
 * persona activa distinta del autor; con cualquier otro alcance queda vacío.
 */
async function saveRecipients(client, note, visibility, ids) {
  await client.query(`DELETE FROM ${T.nota_destinatarios} WHERE note_id = $1`, [note.id]);
  if (visibility !== 'selected') return;
  const wanted = ids.filter((id) => id !== note.author_id);
  if (wanted.length === 0) {
    throw badRequest('Datos inválidos', { recipientIds: 'Elige al menos una persona' });
  }
  const { rows } = await client.query(
    `SELECT id FROM ${T.usuarios} WHERE id = ANY($1::uuid[]) AND is_active`,
    [wanted],
  );
  if (rows.length !== wanted.length) {
    throw badRequest('Datos inválidos', { recipientIds: 'Alguna persona ya no está activa' });
  }
  await client.query(
    `INSERT INTO ${T.nota_destinatarios} (note_id, user_id) SELECT $1, unnest($2::uuid[])`,
    [note.id, wanted],
  );
}

// ── Rutas ────────────────────────────────────────────────────────────
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `SELECT ${COLS} FROM ${FROM}
        WHERE ${N.visibleNoteSql('n', '$1', '$2')}
        ORDER BY n.created_at DESC, n.id
        LIMIT 500`,
      [req.user.id, req.user.role === 'admin'],
    );
    res.json({ items: rows.map((r) => serialize(r, req.user)) });
  }),
);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const data = validate(
      { color: 'yellow', visibility: 'global', recipientIds: [], projectId: null, ...req.body },
      rules,
    );
    const note = await withTransaction(async (client) => {
      await assertProject(client, req.user, data.projectId);
      const { rows } = await client.query(
        `INSERT INTO ${T.notas} (author_id, project_id, body, color, visibility)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [req.user.id, data.projectId, data.body, data.color, data.visibility],
      );
      await saveRecipients(client, rows[0], data.visibility, data.recipientIds);
      return fetchOne(client, rows[0].id, req.user);
    });
    res.status(201).json({ note });
  }),
);

router.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, rules, { partial: true });
    const note = await withTransaction(async (client) => {
      const current = await N.loadNote(client, req.user, req.params.id, { forUpdate: true });
      if (!N.canEditNote(req.user, current)) throw forbidden('Solo quien la escribió puede editarla');

      if ('projectId' in data && data.projectId !== current.project_id) {
        await assertProject(client, req.user, data.projectId);
      }
      const next = {
        body: data.body ?? current.body,
        color: data.color ?? current.color,
        visibility: data.visibility ?? current.visibility,
        project_id: 'projectId' in data ? data.projectId : current.project_id,
      };
      await client.query(
        `UPDATE ${T.notas} SET body = $2, color = $3, visibility = $4, project_id = $5 WHERE id = $1`,
        [current.id, next.body, next.color, next.visibility, next.project_id],
      );
      // Los destinatarios se tocan si llegaron o si cambió el alcance (al
      // dejar de ser "selected" se vacían; al volverse "selected" son obligatorios).
      if ('recipientIds' in data || next.visibility !== current.visibility) {
        let ids = data.recipientIds;
        if (!ids) {
          const { rows } = await client.query(
            `SELECT user_id FROM ${T.nota_destinatarios} WHERE note_id = $1`,
            [current.id],
          );
          ids = rows.map((r) => r.user_id);
        }
        await saveRecipients(client, current, next.visibility, ids);
      }
      return fetchOne(client, current.id, req.user);
    });
    res.json({ note });
  }),
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const files = await withTransaction(async (client) => {
      const note = await N.loadNote(client, req.user, req.params.id, { forUpdate: true });
      if (!N.canDeleteNote(req.user, note)) throw forbidden('Solo quien la escribió o un Admin pueden borrarla');
      await client.query(`UPDATE ${T.notas} SET deleted_at = now() WHERE id = $1`, [note.id]);
      const { rows } = await client.query(
        `UPDATE ${T.adjuntos} SET deleted_at = now()
          WHERE note_id = $1 AND deleted_at IS NULL RETURNING id, storage_key`,
        [note.id],
      );
      return rows;
    });
    res.status(204).end();
    // Sin bloquear al usuario; lo que falle lo reintenta el job (RF-ATT-06).
    for (const f of files) removeFromStorage(f.id, f.storage_key);
  }),
);

router.post(
  '/:id/attachments',
  asyncHandler(async (req, res) => {
    if (!storage().isConfigured()) {
      throw new AppError(503, 'storage_unavailable', 'El almacenamiento de archivos no está configurado');
    }
    const note = await N.loadNote(null, req.user, req.params.id);
    if (!N.canEditNote(req.user, note)) throw forbidden('Solo quien la escribió puede adjuntar archivos');
    const { rows: count } = await query(
      `SELECT count(*)::int AS n FROM ${T.adjuntos} WHERE note_id = $1 AND deleted_at IS NULL`,
      [note.id],
    );
    if (count[0].n >= N.MAX_ATTACHMENTS) {
      throw badRequest(`Una nota admite hasta ${N.MAX_ATTACHMENTS} archivos`, {
        file: `Máximo ${N.MAX_ATTACHMENTS} archivos por nota`,
      });
    }

    // RF-ATT-03: llave aleatoria, nunca el nombre original.
    const key = `${storage().prefix()}notes/${note.id}/${randomUUID()}`;
    const file = await receiveAndUpload(req, key);
    try {
      const { rows } = await query(
        `INSERT INTO ${T.adjuntos} (note_id, uploaded_by, original_name, storage_key, mime_type, size_bytes)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [note.id, req.user.id, file.originalName, key, file.mime, file.size],
      );
      res.status(201).json({ attachment: serializeAttachment(rows[0]) });
    } catch (err) {
      // Sin fila en BD no debe quedar el objeto huérfano.
      await storage().remove(key).catch(() => {});
      throw err;
    }
  }),
);

module.exports = router;
