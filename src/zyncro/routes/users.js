/**
 * /users — gestión de usuarios (RF-USR-04..06, RF-AUTH-07). Requiere sesión.
 * GET devuelve la lista completa a Admin y una lista básica de usuarios activos
 * al resto (para asignar). Lo demás es solo Admin.
 */

const express = require('express');
const { T, query, withTransaction } = require('../db');
const { asyncHandler, conflict, notFound } = require('../http/errors');
const { requireAdmin } = require('../http/auth');
const { destroyUserSessions } = require('../services/sessions');
const { validate, pagination, likeEscape, v } = require('../services/validation');
const {
  ROLES,
  rules,
  SELECT_COLS,
  serializeFull,
  serializeBasic,
  mapUniqueViolation,
  issueAuthToken,
  appLink,
} = require('../services/users');

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATUS_FILTERS = {
  active: 'is_active AND password_hash IS NOT NULL',
  pending: 'is_active AND password_hash IS NULL',
  inactive: 'NOT is_active',
};

// RF-USR-04
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const isAdmin = req.user.role === 'admin';
    const { page, pageSize, offset } = pagination(req.query);
    const where = [];
    const params = [];

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q) {
      params.push(`%${likeEscape(q)}%`);
      where.push(isAdmin ? `(name ILIKE $${params.length} OR email ILIKE $${params.length})` : `name ILIKE $${params.length}`);
    }
    if (isAdmin) {
      if (ROLES.includes(req.query.role)) {
        params.push(req.query.role);
        where.push(`role = $${params.length}`);
      }
      if (STATUS_FILTERS[req.query.status]) where.push(STATUS_FILTERS[req.query.status]);
    } else {
      where.push(STATUS_FILTERS.active);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const { rows } = await query(
      `SELECT ${SELECT_COLS}, count(*) OVER () AS total
         FROM ${T.usuarios} ${whereSql}
        ORDER BY lower(name), id
        LIMIT ${pageSize} OFFSET ${offset}`,
      params,
    );
    res.json({
      items: rows.map(isAdmin ? serializeFull : serializeBasic),
      total: rows[0] ? Number(rows[0].total) : 0,
      page,
      pageSize,
    });
  }),
);

router.use(requireAdmin);

// RF-AUTH-07: alta solo por invitación. Sin SMTP (D5), el link se devuelve
// al Admin para que lo comparta.
router.post(
  '/invite',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, {
      email: rules.email,
      name: rules.name,
      role: (raw) => (raw === undefined ? 'member' : rules.role(raw)),
    });
    try {
      const result = await withTransaction(async (client) => {
        const { rows } = await client.query(
          `INSERT INTO ${T.usuarios} (email, name, role) VALUES ($1, $2, $3) RETURNING ${SELECT_COLS}`,
          [data.email, data.name, data.role],
        );
        const invite = await issueAuthToken(rows[0].id, 'invite', client);
        return { user: rows[0], invite };
      });
      req.log.info('user_invited', { targetUserId: result.user.id });
      res.status(201).json({
        user: serializeFull(result.user),
        link: appLink('invite', result.invite.token),
        expiresAt: result.invite.expiresAt,
      });
    } catch (err) {
      throw mapUniqueViolation(err);
    }
  }),
);

async function findUser(id, client = { query }) {
  if (!UUID_RE.test(id)) throw notFound('Usuario no encontrado');
  const { rows } = await client.query(`SELECT ${SELECT_COLS} FROM ${T.usuarios} WHERE id = $1`, [id]);
  if (rows.length === 0) throw notFound('Usuario no encontrado');
  return rows[0];
}

/**
 * RF-AUTH-04 sin SMTP: el Admin genera el link. Si el usuario aún no aceptó
 * su invitación, se genera una invitación nueva (72 h); si no, un reseteo (60 min).
 * (Ruta fuera de la tabla de la sección 5, prevista en "sin SMTP".)
 */
router.post(
  '/:id/reset-link',
  asyncHandler(async (req, res) => {
    const user = await findUser(req.params.id);
    if (!user.is_active) throw conflict('El usuario está desactivado');
    const type = user.pending_invite ? 'invite' : 'reset';
    const { token, expiresAt } = await issueAuthToken(user.id, type);
    req.log.info('auth_link_issued', { targetUserId: user.id, type });
    res.status(201).json({ type, link: appLink(type, token), expiresAt });
  }),
);

// RF-USR-05, RF-USR-06
router.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const data = validate(
      req.body,
      {
        name: rules.name,
        email: rules.email,
        role: rules.role,
        is_active: v.boolean(),
        birth_date: rules.birth_date,
        github_username: rules.github_username,
      },
      { partial: true },
    );

    try {
      const updated = await withTransaction(async (client) => {
        // Bloquea a los Admin activos para que dos cambios simultáneos no dejen
        // el sistema sin ninguno.
        const { rows: admins } = await client.query(
          `SELECT id FROM ${T.usuarios} WHERE role = 'admin' AND is_active ORDER BY id FOR UPDATE`,
        );
        const user = await findUser(req.params.id, client);

        const quedaComoAdmin = (data.role ?? user.role) === 'admin' && (data.is_active ?? user.is_active);
        const eraAdminActivo = user.role === 'admin' && user.is_active;
        if (eraAdminActivo && !quedaComoAdmin && admins.length <= 1) {
          throw conflict('No se puede quitar ni desactivar al último Admin', {
            [data.is_active === false ? 'is_active' : 'role']: 'Debe quedar al menos un Admin activo',
          });
        }

        const keys = Object.keys(data);
        if (keys.length === 0) return user;
        const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
        const { rows } = await client.query(
          `UPDATE ${T.usuarios} SET ${sets} WHERE id = $1 RETURNING ${SELECT_COLS}`,
          [user.id, ...keys.map((k) => data[k])],
        );
        // Desactivado: no puede seguir dentro con una sesión abierta.
        if (data.is_active === false) await destroyUserSessions(user.id, null, client);
        return rows[0];
      });
      req.log.info('user_updated', { targetUserId: updated.id, fields: Object.keys(data) });
      res.json({ user: serializeFull(updated) });
    } catch (err) {
      throw mapUniqueViolation(err);
    }
  }),
);

module.exports = router;
