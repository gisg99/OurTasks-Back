/**
 * Oficina Virtual (Fase 2) — servidor WebSocket del mundo 2D.
 *
 * Se cuelga del mismo http.Server del backend, en la ruta /api/zyncro/mundo/ws.
 * El upgrade se autentica con la MISMA cookie de sesión del resto de la API
 * (reusa resolveSession), así que no hay tokens nuevos. La presencia (quién está
 * conectado, su posición y apariencia) vive en memoria; nada de esto se
 * persiste salvo la asignación de cubículo.
 *
 * Protocolo (JSON por mensaje):
 *   server→cliente:
 *     { type:'welcome', selfId, players:[player], messages:[chat] }
 *     { type:'join',  player }
 *     { type:'move',  id, x, y, facing }
 *     { type:'chat',  ...chat }
 *     { type:'leave', id }
 *   cliente→server:
 *     { type:'move', x, y, facing }   // destino normalizado 0..1
 *     { type:'chat', text }
 *
 * player = { id, name, slot, appearance, x, y, facing }
 * chat   = { id, name, text, ts }
 */

const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { T, query } = require('../db');
const { readCookie, COOKIE_NAME } = require('../http/auth');
const { resolveSession } = require('../services/sessions');
const { serialize } = require('../services/mundo');

const WS_PATH = '/api/zyncro/mundo/ws';

// ── Tickets de WebSocket ─────────────────────────────────────────────────────
// En producción el front (Vercel) y la API comparten origen vía rewrite, así que
// la cookie de sesión viaja en HTTP. Pero el WebSocket va DIRECTO a Render (otro
// origen) y ahí la cookie no se envía. Solución: el front pide por HTTP (ya
// autenticado) un ticket de un solo uso y lo manda en ?ticket= al abrir el WS.
const WS_TICKET_TTL_MS = 30 * 1000;
const wsTickets = new Map(); // token → { user, expires }

/** Emite un ticket de un solo uso para el usuario (expira a los 30 s). */
function issueWsTicket(user) {
  const token = crypto.randomBytes(24).toString('base64url');
  wsTickets.set(token, { user, expires: Date.now() + WS_TICKET_TTL_MS });
  return token;
}

/** Canjea un ticket: lo borra (un solo uso) y devuelve el usuario, o null. */
function consumeWsTicket(token) {
  const entry = token && wsTickets.get(token);
  if (!entry) return null;
  wsTickets.delete(token);
  if (entry.expires < Date.now()) return null;
  return entry.user;
}

// Barre tickets vencidos cada minuto (evita que se acumulen si no se canjean).
setInterval(() => {
  const now = Date.now();
  for (const [token, entry] of wsTickets) if (entry.expires < now) wsTickets.delete(token);
}, 60 * 1000).unref();

// Spawns por cubículo (2 filas × 4), coords normalizadas de los PIES del avatar
// sobre el fondo office-bg.png. El front usa las mismas proporciones.
const SPAWNS = {
  1: { x: 0.155, y: 0.46 }, 2: { x: 0.39, y: 0.46 }, 3: { x: 0.63, y: 0.46 }, 4: { x: 0.865, y: 0.46 },
  5: { x: 0.155, y: 0.86 }, 6: { x: 0.39, y: 0.86 }, 7: { x: 0.63, y: 0.86 }, 8: { x: 0.865, y: 0.86 },
};
const DEFAULT_SPAWN = { x: 0.5, y: 0.6 };

// Zona caminable (deja fuera la pared de ventanas de arriba).
const BOUNDS = { minX: 0.03, maxX: 0.97, minY: 0.2, maxY: 0.97 };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const CHAT_MAX = 300;
const HISTORY = 50;

// Acepta slugs de fábrica (desk_01) y UUIDs de assets subidos (con guiones).
const DECOR_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_DECOR_PER_USER = 16;

// userId → { ws, player }. Una conexión por usuario (la nueva reemplaza a la vieja).
const presence = new Map();
const history = [];
// id → { id, userId, decorId, x, y, flipped }. Decoración colocada (espejo de BD).
const decor = new Map();
// id → { id, userId, label, heightFrac, width, height }. Librería de assets subidos.
const assets = new Map();

function playersSnapshot() {
  return [...presence.values()].map((e) => e.player);
}

function broadcast(msg, exceptUserId) {
  const data = JSON.stringify(msg);
  for (const [uid, entry] of presence) {
    if (uid === exceptUserId) continue;
    if (entry.ws.readyState === entry.ws.OPEN) {
      try { entry.ws.send(data); } catch { /* conexión cayendo */ }
    }
  }
}

/** Devuelve el slot del usuario; asigna el primero libre (1..8) si no tiene. */
async function getOrAssignCubicle(userId) {
  const existing = await query(`SELECT slot FROM ${T.mundo_cubiculos} WHERE user_id = $1`, [userId]);
  if (existing.rows[0]) return existing.rows[0].slot;
  const ins = await query(
    `INSERT INTO ${T.mundo_cubiculos} (slot, user_id)
       SELECT s, $1 FROM generate_series(1, 8) s
        WHERE s NOT IN (SELECT slot FROM ${T.mundo_cubiculos})
        ORDER BY s LIMIT 1
     ON CONFLICT (slot) DO NOTHING
     RETURNING slot`,
    [userId],
  );
  if (ins.rows[0]) return ins.rows[0].slot;
  const retry = await query(`SELECT slot FROM ${T.mundo_cubiculos} WHERE user_id = $1`, [userId]);
  return retry.rows[0]?.slot ?? null;
}

async function loadAppearance(userId) {
  const { rows } = await query(`SELECT * FROM ${T.mundo_avatar} WHERE user_id = $1`, [userId]);
  return serialize(rows[0]);
}

const ghostFromRow = (r) => ({
  id: r.user_id,
  name: r.user_name || 'Alguien',
  appearance: serialize(r),
  x: r.last_x == null ? 0.5 : Number(r.last_x),
  y: r.last_y == null ? 0.6 : Number(r.last_y),
  facing: r.last_facing === 'left' ? 'left' : 'right',
  lastSeen: r.last_seen,
});

/** Usuarios con personaje que ya estuvieron en el mundo y hoy están offline. */
async function loadGhosts(excludeIds, log) {
  try {
    const hasExcl = excludeIds && excludeIds.length;
    const { rows } = await query(
      `SELECT a.*, u.name AS user_name
         FROM ${T.mundo_avatar} a
         JOIN ${T.usuarios} u ON u.id = a.user_id
        WHERE a.last_seen IS NOT NULL
          AND a.last_x IS NOT NULL
          ${hasExcl ? 'AND a.user_id <> ALL($1::uuid[])' : ''}`,
      hasExcl ? [excludeIds] : [],
    );
    return rows.map(ghostFromRow);
  } catch (err) {
    log?.error?.('mundo_ghosts_load', { message: err.message });
    return [];
  }
}

const decorItem = (row) => ({
  id: row.id,
  userId: row.user_id,
  decorId: row.decor_id,
  x: Number(row.x),
  y: Number(row.y),
  flipped: row.flipped,
  z: row.z == null ? 0 : Number(row.z),
});

/** Carga toda la decoración de BD al cache en memoria (al arrancar). */
async function loadAllDecor(log) {
  try {
    const { rows } = await query(`SELECT * FROM ${T.mundo_decor}`);
    decor.clear();
    for (const r of rows) decor.set(r.id, decorItem(r));
  } catch (err) {
    log?.error?.('mundo_decor_load', { message: err.message });
  }
}

const assetMeta = (r) => ({
  id: r.id,
  userId: r.user_id ?? r.userId ?? null,
  label: r.label,
  heightFrac: Number(r.height_frac ?? r.heightFrac),
  width: r.width,
  height: r.height,
});

/** Carga la metadata (sin bytes) de los assets subidos (al arrancar). */
async function loadAllAssets(log) {
  try {
    const { rows } = await query(
      `SELECT id, user_id, label, height_frac, width, height FROM ${T.mundo_asset}`,
    );
    assets.clear();
    for (const r of rows) assets.set(r.id, assetMeta(r));
  } catch (err) {
    log?.error?.('mundo_assets_load', { message: err.message });
  }
}

/** Lo llama la ruta HTTP tras insertar un asset: lo publica a todos en vivo. */
function notifyAssetAdded(asset) {
  const meta = assetMeta(asset);
  assets.set(meta.id, meta);
  broadcast({ type: 'asset', asset: meta });
}

/** Lo llama la ruta HTTP tras borrar un asset: quita sus copias colocadas y avisa. */
async function purgeAsset(assetId) {
  assets.delete(assetId);
  const gone = [];
  for (const [id, d] of decor) if (d.decorId === assetId) gone.push(id);
  for (const id of gone) {
    decor.delete(id);
    broadcast({ type: 'decorRemove', id });
  }
  if (gone.length) {
    try { await query(`DELETE FROM ${T.mundo_decor} WHERE decor_id = $1`, [assetId]); } catch { /* noop */ }
  }
  broadcast({ type: 'assetRemove', id: assetId });
}

function attachMundoSocket(server, { log = console } = {}) {
  const wss = new WebSocketServer({ noServer: true });

  // Precarga la decoración y la librería de assets (no bloquea el arranque).
  loadAllDecor(log);
  loadAllAssets(log);

  server.on('upgrade', async (req, socket, head) => {
    // Solo la ruta del mundo; otras upgrades no son nuestras.
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { url = null; }
    if (!url || url.pathname !== WS_PATH) return;

    try {
      // Mismo origen (dev con proxy, o despliegue unificado): cookie de sesión.
      // Cross-origin (front Vercel + API Render): ticket de un solo uso en ?ticket.
      const ticket = url.searchParams.get('ticket');
      const user = ticket
        ? consumeWsTicket(ticket)
        : (await resolveSession(readCookie(req, COOKIE_NAME)))?.user || null;
      if (!user) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, user);
      });
    } catch (err) {
      log.error?.('mundo_ws_upgrade', { message: err.message });
      socket.destroy();
    }
  });

  wss.on('connection', async (ws, req, user) => {
    let player;
    try {
      const [slot, appearance] = await Promise.all([
        getOrAssignCubicle(user.id),
        loadAppearance(user.id),
      ]);
      const spawn = SPAWNS[slot] || DEFAULT_SPAWN;
      player = {
        id: user.id,
        name: user.name || 'Alguien',
        slot,
        appearance,
        x: spawn.x,
        y: spawn.y,
        facing: 'right',
      };
    } catch (err) {
      log.error?.('mundo_ws_connect', { message: err.message });
      ws.close(1011, 'error');
      return;
    }

    // Una conexión por usuario: cierra la anterior (otra pestaña) sin anunciar
    // leave/join para no parpadear el avatar.
    const prev = presence.get(user.id);
    if (prev && prev.ws !== ws) {
      try { prev.ws.close(4000, 'replaced'); } catch { /* ya cerrada */ }
    }
    presence.set(user.id, { ws, player });

    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    // Fantasmas: usuarios offline, en su última posición (excluye a los online).
    const ghosts = await loadGhosts([...presence.keys()], log);
    // Al nuevo: su id, jugadores online, fantasmas, chat reciente y decoración.
    ws.send(JSON.stringify({
      type: 'welcome',
      selfId: user.id,
      players: playersSnapshot(),
      ghosts,
      messages: history,
      decor: [...decor.values()],
      assets: [...assets.values()],
    }));
    // A los demás: entró alguien.
    broadcast({ type: 'join', player }, user.id);

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      const entry = presence.get(user.id);
      if (!entry || entry.ws !== ws) return; // conexión reemplazada

      try {
        if (msg.type === 'move') {
          const x = Number(msg.x), y = Number(msg.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) return;
          entry.player.x = clamp(x, BOUNDS.minX, BOUNDS.maxX);
          entry.player.y = clamp(y, BOUNDS.minY, BOUNDS.maxY);
          entry.player.facing = msg.facing === 'left' ? 'left' : 'right';
          broadcast({ type: 'move', id: user.id, x: entry.player.x, y: entry.player.y, facing: entry.player.facing });
        } else if (msg.type === 'chat') {
          const text = String(msg.text ?? '').trim().slice(0, CHAT_MAX);
          if (!text) return;
          const chat = { id: user.id, name: entry.player.name, text, ts: Date.now() };
          history.push(chat);
          if (history.length > HISTORY) history.shift();
          broadcast({ type: 'chat', ...chat });
        } else if (msg.type === 'decorAdd') {
          if (!DECOR_KEY.test(String(msg.decorId ?? ''))) return;
          const x = Number(msg.x), y = Number(msg.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) return;
          let mine = 0;
          for (const d of decor.values()) if (d.userId === user.id) mine += 1;
          if (mine >= MAX_DECOR_PER_USER) return;
          const { rows } = await query(
            `INSERT INTO ${T.mundo_decor} (user_id, decor_id, x, y) VALUES ($1, $2, $3, $4) RETURNING *`,
            [user.id, msg.decorId, clamp(x, 0, 1), clamp(y, 0, 1)],
          );
          const item = decorItem(rows[0]);
          decor.set(item.id, item);
          broadcast({ type: 'decor', item });
        } else if (msg.type === 'decorMove') {
          const item = decor.get(String(msg.id));
          if (!item || item.userId !== user.id) return; // solo lo propio
          const x = Number(msg.x), y = Number(msg.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) return;
          item.x = clamp(x, 0, 1);
          item.y = clamp(y, 0, 1);
          item.flipped = typeof msg.flipped === 'boolean' ? msg.flipped : item.flipped;
          if (Number.isFinite(Number(msg.z))) item.z = Math.max(0, Math.min(500, Math.round(Number(msg.z))));
          await query(
            `UPDATE ${T.mundo_decor} SET x = $2, y = $3, flipped = $4, z = $5 WHERE id = $1 AND user_id = $6`,
            [item.id, item.x, item.y, item.flipped, item.z, user.id],
          );
          broadcast({ type: 'decor', item });
        } else if (msg.type === 'decorRemove') {
          const item = decor.get(String(msg.id));
          if (!item || item.userId !== user.id) return;
          decor.delete(item.id);
          await query(`DELETE FROM ${T.mundo_decor} WHERE id = $1 AND user_id = $2`, [item.id, user.id]);
          broadcast({ type: 'decorRemove', id: item.id });
        }
      } catch (err) {
        log.error?.('mundo_ws_message', { type: msg?.type, message: err.message });
      }
    });

    let gone = false;
    const onGone = async () => {
      if (gone) return;
      const entry = presence.get(user.id);
      if (!entry || entry.ws !== ws) return;
      gone = true;
      presence.delete(user.id);
      const p = entry.player;
      const lastSeen = new Date();
      // Guarda dónde y cuándo se quedó, para mostrarlo como fantasma.
      try {
        await query(
          `UPDATE ${T.mundo_avatar} SET last_x = $2, last_y = $3, last_facing = $4, last_seen = $5 WHERE user_id = $1`,
          [user.id, p.x, p.y, p.facing, lastSeen],
        );
      } catch (err) {
        log.error?.('mundo_lastpos_save', { message: err.message });
      }
      // A los demás: se desconectó → pasa a fantasma en su última posición.
      broadcast({
        type: 'ghost',
        ghost: { id: user.id, name: p.name, appearance: p.appearance, x: p.x, y: p.y, facing: p.facing, lastSeen: lastSeen.toISOString() },
      });
    };
    ws.on('close', () => { onGone(); });
    ws.on('error', () => { onGone(); });
  });

  // Heartbeat: descarta conexiones muertas.
  const beat = setInterval(() => {
    for (const { ws } of presence.values()) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* cayendo */ }
    }
  }, 30000);
  wss.on('close', () => clearInterval(beat));

  log.log?.(`  WebSocket del mundo en ${WS_PATH}`);
  return wss;
}

module.exports = { attachMundoSocket, WS_PATH, SPAWNS, BOUNDS, notifyAssetAdded, purgeAsset, issueWsTicket };
