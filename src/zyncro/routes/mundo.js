/**
 * /mundo — Oficina Virtual. Requiere sesión (se monta tras requireAuth).
 *
 * Fase 1: apariencia del personaje propio.
 *   GET /mundo/me   → mi apariencia (o defaults si aún no tengo personaje)
 *   PUT /mundo/me   → guarda/actualiza mi apariencia (upsert)
 */

const express = require('express');
const Busboy = require('busboy');
const { T, query } = require('../db');
const { asyncHandler, badRequest, notFound } = require('../http/errors');
const { validate } = require('../services/validation');
const { RULES, serialize } = require('../services/mundo');
const { UUID_RE } = require('../services/access');
const { getBalance } = require('../services/wallet');
const { listMessages } = require('../services/mundoChat');
const mundoSocket = require('../realtime/mundoSocket');

const router = express.Router();

// ── KiwiCoins: saldo de la billetera (con recarga diaria automática) ─────────
router.get(
  '/wallet',
  asyncHandler(async (req, res) => {
    const { balance, toppedUp, added } = await getBalance(req.user.id);
    res.json({ balance, toppedUp, added });
  }),
);

// ── Chat: página de mensajes anteriores a `before` (los últimos llegan por WS) ─
router.get(
  '/chat',
  asyncHandler(async (req, res) => {
    const { before } = req.query;
    if (before !== undefined && !/^\d{1,15}$/.test(before)) throw badRequest('Cursor inválido', { before: 'Debe ser un id de mensaje' });
    res.json(await listMessages(before ?? null));
  }),
);

// ── Librería de assets (muebles PNG subidos, compartidos por todos) ──────────
const ASSET_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const ASSET_MAX_DIM = 2048;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Lee ancho/alto del IHDR de un PNG, o null si no es PNG válido. */
function pngDims(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const serializeAsset = (r) => ({
  id: r.id,
  userId: r.user_id,
  label: r.label,
  heightFrac: Number(r.height_frac),
  width: r.width,
  height: r.height,
  createdAt: r.created_at,
});

/** Recibe el multipart: bufferea el PNG (campo "file") y los campos label/height. */
function receiveAsset(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > ASSET_MAX_BYTES + 64 * 1024) {
      return reject(new (require('../http/errors').AppError)(413, 'file_too_large', 'El PNG supera el límite de 2 MB'));
    }
    let bb;
    try {
      bb = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: { files: 1, fileSize: ASSET_MAX_BYTES + 1, fields: 5 } });
    } catch {
      return reject(badRequest('Se esperaba multipart/form-data con un campo "file"', { file: 'Requerido' }));
    }
    const fields = {};
    const chunks = [];
    let gotFile = false;
    let truncated = false;
    let settled = false;
    const done = (err, val) => { if (settled) return; settled = true; if (err) { req.unpipe(bb); req.resume(); reject(err); } else resolve(val); };

    bb.on('field', (name, val) => { if (name === 'label' || name === 'height') fields[name] = val; });
    bb.on('file', (field, file, info) => {
      if (field !== 'file' || gotFile) { file.resume(); return; }
      gotFile = true;
      if (info.mimeType && info.mimeType !== 'image/png') { file.resume(); return done(badRequest('Solo se permiten imágenes PNG', { file: 'Debe ser PNG' })); }
      file.on('data', (d) => chunks.push(d));
      file.on('limit', () => { truncated = true; });
    });
    bb.on('close', () => {
      if (!gotFile) return done(badRequest('Falta el archivo PNG', { file: 'Requerido' }));
      if (truncated) return done(new (require('../http/errors').AppError)(413, 'file_too_large', 'El PNG supera el límite de 2 MB'));
      done(null, { buffer: Buffer.concat(chunks), fields });
    });
    bb.on('error', (e) => done(badRequest(e.message || 'Multipart inválido')));
    req.pipe(bb);
  });
}

router.get(
  '/assets',
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `SELECT id, user_id, label, height_frac, width, height, created_at
         FROM ${T.mundo_asset} ORDER BY created_at ASC`,
    );
    res.json({ assets: rows.map(serializeAsset) });
  }),
);

router.get(
  '/assets/:id/image',
  asyncHandler(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) throw notFound('Asset no encontrado');
    const { rows } = await query(`SELECT bytes FROM ${T.mundo_asset} WHERE id = $1`, [req.params.id]);
    if (!rows[0]) throw notFound('Asset no encontrado');
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(rows[0].bytes);
  }),
);

router.post(
  '/assets',
  asyncHandler(async (req, res) => {
    const { buffer, fields } = await receiveAsset(req);
    const dims = pngDims(buffer);
    if (!dims) throw badRequest('El archivo no es un PNG válido', { file: 'Debe ser PNG' });
    if (dims.width > ASSET_MAX_DIM || dims.height > ASSET_MAX_DIM) {
      throw badRequest(`El PNG no debe exceder ${ASSET_MAX_DIM}px por lado`, { file: 'Imagen demasiado grande' });
    }
    const label = String(fields.label ?? '').trim().slice(0, 60) || 'Mueble';
    let h = Number(fields.height);
    if (!Number.isFinite(h)) h = 0.1;
    h = Math.max(0.02, Math.min(0.5, h));
    const { rows } = await query(
      `INSERT INTO ${T.mundo_asset} (user_id, label, height_frac, width, height, bytes)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, user_id, label, height_frac, width, height, created_at`,
      [req.user.id, label, h, dims.width, dims.height, buffer],
    );
    const asset = serializeAsset(rows[0]);
    mundoSocket.notifyAssetAdded(asset);
    res.status(201).json({ asset });
  }),
);

router.delete(
  '/assets/:id',
  asyncHandler(async (req, res) => {
    if (!UUID_RE.test(req.params.id)) throw notFound('Asset no encontrado');
    const { rowCount } = await query(`DELETE FROM ${T.mundo_asset} WHERE id = $1`, [req.params.id]);
    if (!rowCount) throw notFound('Asset no encontrado');
    // Quita las copias colocadas que usaban este asset (cache + BD + avisa a todos).
    await mundoSocket.purgeAsset(req.params.id);
    res.status(204).end();
  }),
);

router.get(
  '/me',
  asyncHandler(async (req, res) => {
    const { rows } = await query(`SELECT * FROM ${T.mundo_avatar} WHERE user_id = $1`, [req.user.id]);
    // `exists` = ya guardó su personaje (hay fila). El front lo usa para mandar
    // directo al mundo sin pasar por el creador.
    res.json({ avatar: serialize(rows[0]), exists: Boolean(rows[0]) });
  }),
);

/**
 * Ticket de un solo uso para abrir el WebSocket del mundo DIRECTO a este backend
 * cuando el front vive en otro origen (Vercel). Esta ruta sí lleva la cookie
 * (va por el mismo origen vía rewrite), así que aquí ya estamos autenticados.
 */
router.post(
  '/ws-ticket',
  asyncHandler(async (req, res) => {
    const ticket = mundoSocket.issueWsTicket({ id: req.user.id, name: req.user.name, role: req.user.role });
    res.json({ ticket });
  }),
);

/**
 * Apariencias de todos los usuarios con personaje, { userId: appearance }. El
 * componente Avatar la usa para dibujar la CARA como foto de perfil en toda la
 * app (comentarios, asignados, miembros…). Pocos usuarios: se manda entera.
 */
router.get(
  '/appearances',
  asyncHandler(async (req, res) => {
    const { rows } = await query(`SELECT * FROM ${T.mundo_avatar}`);
    const appearances = {};
    for (const row of rows) appearances[row.user_id] = serialize(row);
    res.json({ appearances });
  }),
);

router.put(
  '/me',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, RULES);
    const { rows } = await query(
      `INSERT INTO ${T.mundo_avatar}
         (user_id, body, face, hair, clothes, shoes, hair_color, clothes_color, shoes_color, name_color)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (user_id) DO UPDATE
         SET body = EXCLUDED.body,
             face = EXCLUDED.face,
             hair = EXCLUDED.hair,
             clothes = EXCLUDED.clothes,
             shoes = EXCLUDED.shoes,
             hair_color = EXCLUDED.hair_color,
             clothes_color = EXCLUDED.clothes_color,
             shoes_color = EXCLUDED.shoes_color,
             name_color = EXCLUDED.name_color
       RETURNING *`,
      [
        req.user.id, data.body, data.face ?? null, data.hair ?? null,
        data.clothes ?? null, data.shoes ?? null,
        data.hair_color ?? null, data.clothes_color ?? null, data.shoes_color ?? null,
        data.name_color ?? null,
      ],
    );
    res.json({ avatar: serialize(rows[0]) });
  }),
);

module.exports = router;
