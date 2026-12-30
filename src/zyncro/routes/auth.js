/**
 * /auth — login, logout, recuperación e invitación (RF-AUTH).
 */

const express = require('express');
const { T, query, withTransaction } = require('../db');
const { asyncHandler, AppError, tooMany, unauthorized } = require('../http/errors');
const { setSessionCookie, clearSessionCookie, readCookie, COOKIE_NAME } = require('../http/auth');
const { clientIp } = require('../http/clientIp');
const { createSession, resolveSession, destroySession, destroyUserSessions } = require('../services/sessions');
const { hashPassword, verifyPassword } = require('../services/passwords');
const { hashToken } = require('../services/tokens');
const { validate, v } = require('../services/validation');
const { rules, SELECT_COLS, serializeFull } = require('../services/users');

const router = express.Router();

// RF-AUTH-06: 5 fallos en 15 min por email+IP → 15 min de espera.
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_MS = 15 * 60 * 1000;

const INVALID_CREDENTIALS = 'Credenciales inválidas';

// Hash de relleno: con un email inexistente igual se paga un bcrypt, para que
// el tiempo de respuesta no revele qué cuentas existen.
let dummyHashPromise = null;
const dummyHash = () => {
  dummyHashPromise ||= hashPassword('zyncro-dummy-password');
  return dummyHashPromise;
};

async function isLockedOut(email, ip) {
  const { rows } = await query(
    `SELECT created_at FROM ${T.intentos_login}
      WHERE lower(email) = lower($1) AND ip = $2
        AND created_at > now() - make_interval(secs => $3)
      ORDER BY created_at DESC
      LIMIT ${MAX_FAILS}`,
    [email, ip, (FAIL_WINDOW_MS + LOCKOUT_MS) / 1000],
  );
  if (rows.length < MAX_FAILS) return false;
  const newest = new Date(rows[0].created_at).getTime();
  const oldest = new Date(rows[MAX_FAILS - 1].created_at).getTime();
  return newest - oldest <= FAIL_WINDOW_MS && Date.now() < newest + LOCKOUT_MS;
}

async function recordFailure(email, ip) {
  await query(`INSERT INTO ${T.intentos_login} (email, ip) VALUES ($1, $2)`, [email, ip]);
}

// RF-AUTH-01
router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!email || !password) throw unauthorized(INVALID_CREDENTIALS);

    const ip = clientIp(req);
    if (await isLockedOut(email, ip)) {
      req.log.warn('login_locked', { ip });
      throw tooMany('Demasiados intentos fallidos. Intenta de nuevo en 15 minutos.');
    }

    const { rows } = await query(
      `SELECT ${SELECT_COLS}, password_hash FROM ${T.usuarios} WHERE lower(email) = lower($1)`,
      [email],
    );
    const user = rows[0];
    const ok = await verifyPassword(password, user?.password_hash || (await dummyHash()));
    if (!user || !ok || !user.is_active || !user.password_hash) {
      await recordFailure(email, ip);
      req.log.warn('login_failed', { ip });
      throw unauthorized(INVALID_CREDENTIALS);
    }

    await query(
      `DELETE FROM ${T.intentos_login}
        WHERE (lower(email) = lower($1) AND ip = $2) OR created_at < now() - interval '1 day'`,
      [email, ip],
    );
    await query(`UPDATE ${T.usuarios} SET last_login_at = now() WHERE id = $1`, [user.id]);

    const session = await createSession(user.id, { ip, userAgent: req.get('user-agent') });
    setSessionCookie(res, session.token);
    req.log.info('login_ok', { userId: user.id });
    res.json({ user: serializeFull({ ...user, last_login_at: new Date() }) });
  }),
);

// RF-AUTH-02: invalida la sesión en servidor. Idempotente.
router.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const session = await resolveSession(readCookie(req, COOKIE_NAME));
    if (session) await destroySession(session.sessionId);
    clearSessionCookie(res);
    res.status(204).end();
  }),
);

// RF-AUTH-04. Sin SMTP en v1 (D5): el link lo genera un Admin con
// POST /users/:id/reset-link. Aquí solo se registra la solicitud y se responde
// igual exista o no el email.
router.post(
  '/forgot',
  asyncHandler(async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    if (email) {
      const { rows } = await query(
        `SELECT id FROM ${T.usuarios} WHERE lower(email) = lower($1) AND is_active`,
        [email],
      );
      if (rows[0]) req.log.info('password_reset_requested', { targetUserId: rows[0].id });
    }
    res.status(202).json({
      message: 'Si el correo está registrado, un administrador te enviará el link para restablecer tu contraseña.',
    });
  }),
);

/**
 * Consume un token de un solo uso y fija la contraseña. Cierra todas las
 * sesiones del usuario. El token queda marcado como usado en la misma
 * transacción, así que dos peticiones simultáneas no pueden usarlo dos veces.
 */
async function consumeTokenAndSetPassword(type, body) {
  const data = validate(body, { token: v.string({ min: 1, max: 200 }), password: rules.password });
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT t.id, t.user_id
         FROM ${T.tokens_auth} t
         JOIN ${T.usuarios} u ON u.id = t.user_id
        WHERE t.token_hash = $1 AND t.type = $2 AND t.used_at IS NULL
          AND t.expires_at > now() AND u.is_active
        FOR UPDATE OF t`,
      [hashToken(data.token), type],
    );
    if (rows.length === 0) {
      throw new AppError(400, 'invalid_token', 'El link no es válido o ya expiró');
    }
    const { id, user_id: userId } = rows[0];
    await client.query(`UPDATE ${T.tokens_auth} SET used_at = now() WHERE id = $1`, [id]);
    await client.query(`UPDATE ${T.usuarios} SET password_hash = $2 WHERE id = $1`, [
      userId,
      await hashPassword(data.password),
    ]);
    await destroyUserSessions(userId, null, client);
    return userId;
  });
}

router.post(
  '/reset',
  asyncHandler(async (req, res) => {
    const userId = await consumeTokenAndSetPassword('reset', req.body);
    req.log.info('password_reset', { targetUserId: userId });
    res.status(204).end();
  }),
);

// RF-AUTH-07 / CA-01
router.post(
  '/accept-invite',
  asyncHandler(async (req, res) => {
    const userId = await consumeTokenAndSetPassword('invite', req.body);
    req.log.info('invite_accepted', { targetUserId: userId });
    res.status(204).end();
  }),
);

/**
 * Datos mínimos de un link de invitación o reseteo, para que el front muestre
 * "Hola, <nombre>" o un error antes de pedir la contraseña. No consume el token.
 * (Ruta auxiliar fuera de la tabla de la sección 5.)
 */
router.get(
  '/token/:type/:token',
  asyncHandler(async (req, res) => {
    const { type, token } = req.params;
    if (!['invite', 'reset'].includes(type)) throw new AppError(404, 'not_found', 'No encontrado');
    const { rows } = await query(
      `SELECT u.name, u.email, t.expires_at
         FROM ${T.tokens_auth} t
         JOIN ${T.usuarios} u ON u.id = t.user_id
        WHERE t.token_hash = $1 AND t.type = $2 AND t.used_at IS NULL
          AND t.expires_at > now() AND u.is_active`,
      [hashToken(token), type],
    );
    if (rows.length === 0) throw new AppError(400, 'invalid_token', 'El link no es válido o ya expiró');
    res.json({ name: rows[0].name, email: rows[0].email, expiresAt: rows[0].expires_at });
  }),
);

module.exports = router;
