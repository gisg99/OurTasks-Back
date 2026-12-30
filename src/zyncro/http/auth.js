/**
 * Middleware de autenticación y CSRF de Zyncro.
 *
 * Cookie propia `zyncro_session` con Path=/api/zyncro (RNF-INT-05), httpOnly,
 * Secure y SameSite=Lax (RF-AUTH-03). El front y la API se sirven desde el
 * mismo origen (proxy de Vite en local, rewrite en producción).
 */

const { resolveSession, SESSION_TTL_MS } = require('../services/sessions');
const { unauthorized, forbidden, AppError } = require('./errors');

const COOKIE_NAME = 'zyncro_session';
const COOKIE_PATH = '/api/zyncro';

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function setSessionCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: COOKIE_PATH,
    maxAge: SESSION_TTL_MS,
  });
}

function clearSessionCookie(res) {
  res.clearCookie(COOKIE_NAME, { httpOnly: true, secure: true, sameSite: 'lax', path: COOKIE_PATH });
}

/**
 * RNF-SEC-02. Además de SameSite=Lax, toda petición que modifica exige la
 * cabecera X-Requested-With: zyncro. Un formulario de otro sitio no puede
 * enviarla, y un fetch cross-origin con ella dispara preflight (que no se
 * aprueba con credenciales).
 */
function csrfGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.get('x-requested-with') !== 'zyncro') {
    return next(new AppError(403, 'csrf', 'Falta la cabecera X-Requested-With'));
  }
  return next();
}

/** Carga req.user y req.sessionId desde la cookie; 401 si no hay sesión válida. */
async function requireAuth(req, res, next) {
  try {
    const session = await resolveSession(readCookie(req, COOKIE_NAME));
    if (!session) {
      clearSessionCookie(res);
      return next(unauthorized());
    }
    req.user = session.user;
    req.sessionId = session.sessionId;
    // La sesión se extiende en servidor; la cookie también, para que no venza
    // a los 7 días del login si el usuario sigue activo.
    if (session.touched) setSessionCookie(res, readCookie(req, COOKIE_NAME));
    return next();
  } catch (err) {
    return next(err);
  }
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') return next(forbidden('Solo administradores'));
  return next();
}

module.exports = {
  COOKIE_NAME,
  readCookie,
  setSessionCookie,
  clearSessionCookie,
  csrfGuard,
  requireAuth,
  requireAdmin,
};
