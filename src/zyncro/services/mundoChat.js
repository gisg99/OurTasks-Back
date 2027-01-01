/**
 * Historial del chat de la Oficina Virtual: un solo hilo para todas las salas.
 *
 * mensaje = { msgId, id, name, text, ts } — `id` es el del AUTOR (así lo
 * usa el protocolo del mundo); `msgId` es el del mensaje y da el orden.
 */

const { T, query } = require('../db');

const PAGE_SIZE = 25;

const serialize = (r) => ({
  msgId: Number(r.id),
  id: r.user_id,
  name: r.user_name || 'Alguien',
  text: r.text,
  ts: new Date(r.created_at).getTime(),
});

/** Guarda un mensaje y lo devuelve listo para repartir. */
async function addMessage(user, text) {
  const { rows } = await query(
    `INSERT INTO ${T.mundo_chat} (user_id, text) VALUES ($1, $2) RETURNING *`,
    [user.id, text],
  );
  return serialize({ ...rows[0], user_name: user.name });
}

/**
 * Los PAGE_SIZE mensajes más recientes, o los anteriores a `before`
 * (un msgId). Van del más viejo al más nuevo; `hasMore` dice si quedan atrás.
 */
async function listMessages(before = null) {
  const { rows } = await query(
    `SELECT c.*, u.name AS user_name
       FROM ${T.mundo_chat} c JOIN ${T.usuarios} u ON u.id = c.user_id
      WHERE $1::bigint IS NULL OR c.id < $1
      ORDER BY c.id DESC
      LIMIT ${PAGE_SIZE + 1}`,
    [before],
  );
  return {
    messages: rows.slice(0, PAGE_SIZE).reverse().map(serialize),
    hasMore: rows.length > PAGE_SIZE,
  };
}

module.exports = { PAGE_SIZE, addMessage, listMessages };
