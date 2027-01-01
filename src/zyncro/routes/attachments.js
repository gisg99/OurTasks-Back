/**
 * Adjuntos en proyecto y tarea (RF-ATT). Tres routers:
 *   projectAttachments → /projects/:id/attachments   (listar, subir)
 *   taskAttachments    → /tasks/:id/attachments      (listar, subir)
 *   attachments        → /attachments/:id/download, DELETE /attachments/:id
 *
 * Los adjuntos de notas (note_id) se suben en routes/notes.js y los de sprints
 * (sprint_id / sprint_task_id) en routes/sprintCollab.js, con el mismo
 * receiveAndUpload; se ven y borran por las rutas comunes de aquí.
 *
 * Subida (RF-ATT-02): multipart al backend → se leen los primeros bytes para
 * validar tipo por contenido → el resto pasa en streaming a S3 (sin disco y
 * sin cargar el archivo completo en memoria). La fila en BD se crea solo si
 * la subida terminó bien. (Los GET de listado son rutas auxiliares fuera de
 * la tabla de la sección 5, necesarias para las pestañas de la UI.)
 */

const express = require('express');
const { randomUUID } = require('crypto');
const { PassThrough } = require('stream');
const Busboy = require('busboy');
const { T, query, withTransaction } = require('../db');
const { AppError, asyncHandler, badRequest, forbidden, notFound } = require('../http/errors');
const { canAccessProject, userHasAccess, UUID_RE } = require('../services/access');
const { canAccessTask } = require('../services/tasks');
const { loadNote } = require('../services/notes');
const { userHasSprintAccess, logSprint } = require('../services/sprints');
const { logActivity } = require('../services/activity');
const { serializeBasic } = require('../services/users');
const { detect, isInline, HEAD_BYTES, ALLOWED_EXTENSIONS } = require('../services/fileType');
const { storage } = require('../services/storage');
const { log } = require('../http/requestLogger');

const MAX_BYTES = 25 * 1024 * 1024; // RF-ATT-01

const projectAttachments = express.Router({ mergeParams: true });
const taskAttachments = express.Router({ mergeParams: true });
const attachments = express.Router();

const COLS = `a.id, a.project_id, a.task_id, a.original_name, a.mime_type, a.size_bytes, a.created_at, a.uploaded_by,
  json_build_object('id', u.id, 'name', u.name, 'role', u.role, 'github_username', u.github_username) AS uploader`;

function serialize(row, user) {
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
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

const tooLarge = () => new AppError(413, 'file_too_large', 'El archivo supera el límite de 25 MB', { file: 'Máximo 25 MB' });
const badType = () =>
  badRequest('Tipo de archivo no permitido', {
    file: `Tipos permitidos: ${ALLOWED_EXTENSIONS.join(', ')}`,
  });

/**
 * Lee el multipart y sube el único archivo (campo "file") a `key`.
 * Resuelve { originalName, mime, size } o rechaza con AppError.
 */
function receiveAndUpload(req, key) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_BYTES + 64 * 1024) return reject(tooLarge());

    let bb;
    try {
      // fileSize + 1: busboy marca "límite" al llegar exactamente al tope, y
      // 25 MB justos sí se permiten. defParamCharset: nombres con acentos.
      bb = Busboy({
        headers: req.headers,
        defParamCharset: 'utf8',
        limits: { files: 1, fileSize: MAX_BYTES + 1, fields: 5 },
      });
    } catch {
      return reject(badRequest('Se esperaba multipart/form-data con un campo "file"', { file: 'Requerido' }));
    }

    let settled = false;
    let gotFile = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) {
        req.unpipe(bb);
        req.resume();
        reject(err);
      } else resolve(value);
    };

    bb.on('file', (field, file, info) => {
      if (field !== 'file' || gotFile) {
        file.resume();
        return;
      }
      gotFile = true;
      const originalName = String(info.filename || '').slice(0, 255).trim();
      let head = Buffer.alloc(0);
      let size = 0;
      let truncated = false;
      let pass = null;
      let uploading = null;

      const start = () => {
        const type = detect(originalName, head);
        if (!originalName || !type) {
          file.resume();
          return done(badType());
        }
        pass = new PassThrough();
        // Sin este listener, un error en el stream (p. ej. si el SDK destruye
        // el cuerpo al abortar la subida) sería un 'error' sin escuchar: Node
        // lo convierte en uncaughtException y **tumba el proceso**, y el proxy
        // de enfrente responde 502. Aquí se traduce al mismo 503 que un fallo
        // de S3; `done` ignora la segunda llamada si ya se respondió.
        pass.on('error', (err) => {
          log.error('attachment_stream_failed', { name: err.name, message: err.message });
          done(new AppError(503, 'storage_error', 'No se pudo guardar el archivo; intenta de nuevo más tarde'));
        });
        uploading = storage()
          .upload({ key, body: pass, contentType: type.mime })
          .then(async () => {
            if (truncated) {
              await storage().remove(key).catch(() => {});
              return done(tooLarge());
            }
            return done(null, { originalName, mime: type.mime, size });
          })
          .catch((err) => {
            // Permisos IAM, red, bucket inexistente…: el detalle va al log, no al usuario.
            log.error('attachment_upload_failed', { name: err.name, message: err.message });
            done(new AppError(503, 'storage_error', 'No se pudo guardar el archivo; intenta de nuevo más tarde'));
          });
        pass.write(head);
        return null;
      };

      file.on('data', (chunk) => {
        size += chunk.length;
        if (pass) {
          if (!pass.write(chunk)) {
            file.pause();
            pass.once('drain', () => file.resume());
          }
          return;
        }
        head = Buffer.concat([head, chunk]);
        if (head.length >= HEAD_BYTES) start();
      });
      file.on('limit', () => {
        truncated = true;
      });
      file.on('data', () => {
        if (size > MAX_BYTES) truncated = true;
      });
      file.on('end', () => {
        if (settled) return;
        if (!pass) {
          if (head.length === 0) return done(badRequest('El archivo está vacío', { file: 'Archivo vacío' }));
          start();
        }
        if (pass) pass.end();
        // Si se truncó sin haber empezado a subir (archivo enorme con head
        // inválido) ya se respondió con badType.
        void uploading;
      });
    });
    bb.on('error', () => done(badRequest('Multipart inválido', { file: 'No se pudo leer el archivo' })));
    bb.on('close', () => {
      if (!gotFile) done(badRequest('Falta el archivo', { file: 'Requerido' }));
    });
    req.pipe(bb);
  });
}

async function upload(req, res, { project, taskId, number }) {
  if (!storage().isConfigured()) {
    throw new AppError(503, 'storage_unavailable', 'El almacenamiento de archivos no está configurado');
  }
  // RF-ATT-03: llave aleatoria, nunca el nombre original.
  const key = taskId
    ? `${storage().prefix()}projects/${project.id}/tasks/${taskId}/${randomUUID()}`
    : `${storage().prefix()}projects/${project.id}/${randomUUID()}`;

  const file = await receiveAndUpload(req, key);
  try {
    const row = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `WITH a AS (
           INSERT INTO ${T.adjuntos} (project_id, task_id, uploaded_by, original_name, storage_key, mime_type, size_bytes)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *)
         SELECT ${COLS} FROM a JOIN ${T.usuarios} u ON u.id = a.uploaded_by`,
        [taskId ? null : project.id, taskId, req.user.id, file.originalName, key, file.mime, file.size],
      );
      await logActivity(client, {
        projectId: project.id,
        taskId,
        actorId: req.user.id,
        action: 'attachment.added',
        payload: { attachment_id: rows[0].id, name: file.originalName, size: file.size, number },
      });
      return rows[0];
    });
    res.status(201).json({ attachment: serialize(row, req.user) });
  } catch (err) {
    // Sin fila en BD no debe quedar el objeto huérfano.
    await storage().remove(key).catch(() => {});
    throw err;
  }
}

async function list(req, res, where, param) {
  const { rows } = await query(
    `SELECT ${COLS} FROM ${T.adjuntos} a JOIN ${T.usuarios} u ON u.id = a.uploaded_by
      WHERE ${where} AND a.deleted_at IS NULL ORDER BY a.created_at DESC`,
    [param],
  );
  res.json({ items: rows.map((r) => serialize(r, req.user)) });
}

// Del proyecto: los generales y los de sus tareas; estos traen `task` para
// etiquetarlos. Los de tareas eliminadas no salen (vuelven si se restaura).
projectAttachments.get(
  '/',
  asyncHandler(async (req, res) => {
    const project = await canAccessProject(req.user, req.params.id);
    const { rows } = await query(
      `SELECT ${COLS}, t.number AS task_number, t.title AS task_title
         FROM ${T.adjuntos} a
         JOIN ${T.usuarios} u ON u.id = a.uploaded_by
         LEFT JOIN ${T.tareas} t ON t.id = a.task_id
        WHERE (a.project_id = $1 OR (t.project_id = $1 AND t.deleted_at IS NULL))
          AND a.deleted_at IS NULL
        ORDER BY a.created_at DESC`,
      [project.id],
    );
    res.json({
      items: rows.map((r) => ({
        ...serialize(r, req.user),
        task: r.task_id
          ? { id: r.task_id, number: r.task_number, title: r.task_title, ref: `${project.key}-${r.task_number}` }
          : null,
      })),
    });
  }),
);
projectAttachments.post(
  '/',
  asyncHandler(async (req, res) => {
    const project = await canAccessProject(req.user, req.params.id);
    await upload(req, res, { project, taskId: null });
  }),
);

taskAttachments.get(
  '/',
  asyncHandler(async (req, res) => {
    const task = await canAccessTask({ query }, req.user, req.params.id);
    await list(req, res, 'a.task_id = $1', task.id);
  }),
);
taskAttachments.post(
  '/',
  asyncHandler(async (req, res) => {
    const task = await canAccessTask({ query }, req.user, req.params.id);
    await upload(req, res, { project: { id: task.project_id }, taskId: task.id, number: task.number });
  }),
);

/**
 * Adjunto no borrado + verificación de acceso (404 si no): a su proyecto, o a
 * su nota si es un adjunto de nota (loadNote lanza el 404).
 */
async function loadAttachment(client, user, id, { forUpdate = false } = {}) {
  if (!UUID_RE.test(String(id))) throw notFound('Adjunto no encontrado');
  const { rows } = await client.query(
    `SELECT a.*, coalesce(a.project_id, t.project_id) AS owner_project_id, t.number AS task_number,
            p.visibility, p.created_by AS project_created_by,
            coalesce(a.sprint_id, st.sprint_id) AS owner_sprint_id, st.number AS sprint_task_number,
            s.created_by AS sprint_created_by, s.owner_id AS sprint_owner_id
       FROM ${T.adjuntos} a
       LEFT JOIN ${T.tareas} t ON t.id = a.task_id
       LEFT JOIN ${T.proyectos} p ON p.id = coalesce(a.project_id, t.project_id)
       LEFT JOIN ${T.sprint_tareas} st ON st.id = a.sprint_task_id
       LEFT JOIN ${T.sprints} s ON s.id = coalesce(a.sprint_id, st.sprint_id)
      WHERE a.id = $1 AND a.deleted_at IS NULL AND (t.id IS NULL OR t.deleted_at IS NULL)
        AND (st.id IS NULL OR st.deleted_at IS NULL)
      ${forUpdate ? 'FOR UPDATE OF a' : ''}`,
    [id],
  );
  const a = rows[0];
  if (a?.note_id) {
    await loadNote(client, user, a.note_id);
    return a;
  }
  // Adjunto de un sprint o de una de sus actividades.
  if (a?.owner_sprint_id) {
    const sprint = { id: a.owner_sprint_id, created_by: a.sprint_created_by, owner_id: a.sprint_owner_id };
    if (!(await userHasSprintAccess(sprint, user, client))) throw notFound('Adjunto no encontrado');
    return a;
  }
  const project = a && { id: a.owner_project_id, visibility: a.visibility, created_by: a.project_created_by };
  if (!a || !(await userHasAccess(project, user, client))) throw notFound('Adjunto no encontrado');
  return a;
}

// RF-ATT-04 / CA-10: solo con sesión y acceso; redirige a una URL prefirmada de 5 min.
attachments.get(
  '/:id/download',
  asyncHandler(async (req, res) => {
    const a = await loadAttachment({ query }, req.user, req.params.id);
    const url = await storage().signedUrl(a.storage_key, {
      filename: a.original_name,
      inline: isInline(a.mime_type),
      contentType: a.mime_type,
    });
    if (req.query.json === '1') return res.json({ url, expiresIn: 300 });
    return res.redirect(302, url);
  }),
);

/** Borra el objeto en S3; si falla, queda pendiente para el job de reintento. */
async function removeFromStorage(id, key) {
  try {
    await storage().remove(key);
    await query(`UPDATE ${T.adjuntos} SET storage_deleted_at = now() WHERE id = $1`, [id]);
    return true;
  } catch (err) {
    log.error('attachment_storage_delete_failed', { attachmentId: id, message: err.message });
    return false;
  }
}

// RF-ATT-06: autor o Admin; borrado lógico + DeleteObject sin bloquear al usuario.
attachments.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const a = await withTransaction(async (client) => {
      const row = await loadAttachment(client, req.user, req.params.id, { forUpdate: true });
      if (req.user.role !== 'admin' && row.uploaded_by !== req.user.id) {
        throw forbidden('Solo quien lo subió o un Admin pueden borrarlo');
      }
      await client.query(`UPDATE ${T.adjuntos} SET deleted_at = now() WHERE id = $1`, [row.id]);
      // La bitácora es por proyecto o por sprint; las notas no llevan.
      if (row.note_id) return row;
      if (row.owner_sprint_id) {
        await logSprint(client, {
          sprintId: row.owner_sprint_id,
          taskId: row.sprint_task_id,
          actorId: req.user.id,
          action: 'attachment.deleted',
          payload: { attachment_id: row.id, name: row.original_name, number: row.sprint_task_number ?? undefined },
        });
        return row;
      }
      await logActivity(client, {
        projectId: row.owner_project_id,
        taskId: row.task_id,
        actorId: req.user.id,
        action: 'attachment.deleted',
        payload: { attachment_id: row.id, name: row.original_name, number: row.task_number ?? undefined },
      });
      return row;
    });
    res.status(204).end();
    removeFromStorage(a.id, a.storage_key);
  }),
);

module.exports = { projectAttachments, taskAttachments, attachments, receiveAndUpload, removeFromStorage, MAX_BYTES };
