/**
 * Sesiones en servidor (RF-AUTH-02, RF-AUTH-03). La cookie lleva un token
 * opaco; en BD solo su hash. Expiran tras 7 días sin actividad: cada uso
 * extiende expires_at (como mucho una escritura por minuto por sesión).
 *
 * No se usa el JWT_SECRET compartido de RJBackend, para no heredar la deuda
 * de tokens válidos entre módulos (ver src/index.js).
 */

const { T, query } = require('../db');
const { generateToken, hashToken } = require('./tokens');

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TOUCH_EVERY_MS = 60 * 1000;

async function createSession(userId, { ip, userAgent }) {
  const token = generateToken();
  const { rows } = await query(
    `INSERT INTO ${T.sesiones} (user_id, token_hash, ip, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
     RETURNING id`,
    [userId, hashToken(token), ip, (userAgent || '').slice(0, 500), SESSION_TTL_MS / 1000],
  );
  // Limpieza oportunista de las sesiones vencidas de este usuario.
  await query(`DELETE FROM ${T.sesiones} WHERE user_id = $1 AND expires_at < now()`, [userId]);
  return { id: rows[0].id, token };
}

/**
 * Devuelve { sessionId, touched, user } o null si el token no existe, venció
 * o el usuario está desactivado (RF-USR-05).
 */
async function resolveSession(token) {
  if (!token) return null;
  const { rows } = await query(
    `SELECT s.id AS session_id, s.last_seen_at,
            u.id, u.email, u.name, u.role, u.birth_date, u.github_username,
            u.is_active, u.last_login_at, u.created_at, u.updated_at
       FROM ${T.sesiones} s
       JOIN ${T.usuarios} u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now() AND u.is_active`,
    [hashToken(token)],
  );
  if (rows.length === 0) return null;
  const { session_id: sessionId, last_seen_at: lastSeenAt, ...user } = rows[0];

  let touched = false;
  if (Date.now() - new Date(lastSeenAt).getTime() > TOUCH_EVERY_MS) {
    await query(
      `UPDATE ${T.sesiones}
          SET last_seen_at = now(), expires_at = now() + make_interval(secs => $2)
        WHERE id = $1`,
      [sessionId, SESSION_TTL_MS / 1000],
    );
    touched = true;
  }
  return { sessionId, touched, user };
}

function destroySession(sessionId) {
  return query(`DELETE FROM ${T.sesiones} WHERE id = $1`, [sessionId]);
}

/** Cierra todas las sesiones del usuario salvo `exceptSessionId` (RF-AUTH-05). */
function destroyUserSessions(userId, exceptSessionId = null, client = { query }) {
  return client.query(
    `DELETE FROM ${T.sesiones} WHERE user_id = $1 AND ($2::uuid IS NULL OR id <> $2)`,
    [userId, exceptSessionId],
  );
}

module.exports = {
  SESSION_TTL_MS,
  createSession,
  resolveSession,
  destroySession,
  destroyUserSessions,
};
