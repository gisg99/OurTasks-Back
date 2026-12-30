/**
 * Reglas y serialización de usuarios (RF-USR).
 */

const { T, query } = require('../db');
const { v, optional, fail } = require('./validation');
const { MIN_LENGTH } = require('./passwords');
const { generateToken, hashToken } = require('./tokens');
const { conflict } = require('../http/errors');

const ROLES = ['admin', 'member'];

// RF-USR-02
const GITHUB_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/** RF-USR-01: pasada y con edad >= 16. */
function birthDate() {
  const base = v.date();
  return (raw) => {
    const s = base(raw);
    const today = new Date().toISOString().slice(0, 10);
    if (s >= today) fail('Debe ser una fecha pasada');
    const [y, m, d] = today.split('-').map(Number);
    const limite = `${String(y - 16).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (s > limite) fail('La edad mínima es 16 años');
    return s;
  };
}

function password() {
  // bcrypt solo usa los primeros 72 bytes; el tope evita contraseñas que
  // difieran después de ese punto y se acepten como iguales.
  return v.string({ min: MIN_LENGTH, max: 72, trim: false });
}

const rules = {
  name: v.string({ min: 2, max: 100 }),
  email: v.email(),
  role: v.enumOf(ROLES),
  is_active: v.boolean(),
  birth_date: optional(birthDate()),
  github_username: optional(
    v.string({ max: 39, pattern: GITHUB_RE, patternMessage: 'Usuario de GitHub inválido' }),
  ),
  password: password(),
};

const SELECT_COLS = `id, email, name, role, birth_date, github_username,
  is_active, (password_hash IS NULL) AS pending_invite, last_login_at, created_at, updated_at`;

function toDateString(d) {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  // pg convierte `date` a Date en hora local; se rearma sin pasar por UTC.
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function githubUrl(u) {
  return u.github_username ? `https://github.com/${u.github_username}` : null;
}

/**
 * La foto de perfil ya no vive aquí: es la CARA del personaje de la Oficina
 * Virtual (tabla mundo_avatar), que el front dibuja. La apariencia se sirve
 * aparte (GET /mundo/appearances) y el componente Avatar la busca por id.
 */

/** Vista completa: el propio usuario y los Admin (fecha de nacimiento incluida). */
function serializeFull(u) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    birthDate: toDateString(u.birth_date),
    githubUsername: u.github_username,
    githubUrl: githubUrl(u),
    isActive: u.is_active,
    pendingInvite: Boolean(u.pending_invite),
    lastLoginAt: u.last_login_at,
    createdAt: u.created_at,
    updatedAt: u.updated_at,
  };
}

/** Vista básica para cualquier usuario (para asignar): sin email ni nacimiento. */
function serializeBasic(u) {
  return {
    id: u.id,
    name: u.name,
    role: u.role,
    githubUsername: u.github_username,
    githubUrl: githubUrl(u),
  };
}

/** Traduce violaciones de unicidad de usuarios a errores por campo. */
function mapUniqueViolation(err) {
  if (err.code !== '23505') return err;
  if (err.constraint === 'zyncro_usuarios_email_uq') {
    return conflict('El email ya está registrado', { email: 'Ya está registrado' });
  }
  if (err.constraint === 'zyncro_usuarios_github_uq') {
    return conflict('El usuario de GitHub ya está registrado', { github_username: 'Ya está registrado' });
  }
  return err;
}

const TOKEN_TTL_MS = {
  invite: 72 * 60 * 60 * 1000, // RF-AUTH-07
  reset: 60 * 60 * 1000, // RF-AUTH-04
};

/**
 * Crea un token de invitación o reseteo. Invalida los anteriores sin usar
 * del mismo tipo, para que solo el último link funcione.
 */
async function issueAuthToken(userId, type, client = { query }) {
  await client.query(
    `UPDATE ${T.tokens_auth} SET used_at = now()
      WHERE user_id = $1 AND type = $2 AND used_at IS NULL`,
    [userId, type],
  );
  const token = generateToken();
  const { rows } = await client.query(
    `INSERT INTO ${T.tokens_auth} (user_id, type, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))
     RETURNING expires_at`,
    [userId, type, hashToken(token), TOKEN_TTL_MS[type] / 1000],
  );
  return { token, expiresAt: rows[0].expires_at };
}

function appLink(type, token) {
  const base = (process.env.ZYNCRO_APP_URL || 'http://localhost:5173').replace(/\/+$/, '');
  return `${base}/${type === 'invite' ? 'invite' : 'reset'}/${token}`;
}

module.exports = {
  ROLES,
  GITHUB_RE,
  rules,
  SELECT_COLS,
  serializeFull,
  serializeBasic,
  mapUniqueViolation,
  issueAuthToken,
  appLink,
};
