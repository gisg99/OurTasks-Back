/**
 * /sprints — Sprints (independientes de los proyectos). Requiere sesión.
 * Toda ruta con :id pasa por canAccessSprint (id o clave; 404 sin acceso).
 */

const express = require('express');
const { T, query, withTransaction } = require('../db');
const { asyncHandler, forbidden, conflict } = require('../http/errors');
const { validate, pagination, likeEscape } = require('../services/validation');
const { diffFields } = require('../services/activity');
const { serializeBasic } = require('../services/users');
const S = require('../services/sprints');

const router = express.Router();

const EDITABLE = ['key', 'name', 'description', 'status', 'owner_id', 'start_date', 'end_date'];

const USER_JSON = (a) => `json_build_object('id', ${a}.id, 'name', ${a}.name, 'role', ${a}.role,
  'github_username', ${a}.github_username)`;

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { page, pageSize, offset } = pagination({ pageSize: 50, ...req.query });
    const params = [req.user.id, req.user.role === 'admin'];
    const where = [S.visibleSprintSql('s', '$1', '$2')];

    const status = S.STATUSES.includes(req.query.status) ? req.query.status : null;
    if (status) {
      params.push(status);
      where.push(`s.status = $${params.length}`);
    } else if (req.query.includeArchived !== '1') {
      where.push(`s.status <> 'archived'`);
    }
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      params.push(`%${likeEscape(req.query.q.trim())}%`);
      where.push(`(s.name ILIKE $${params.length} OR s.key ILIKE $${params.length})`);
    }
    // "Mis sprints": responsable, creador, miembro o con actividades asignadas.
    if (req.query.mine === '1') {
      where.push(`(s.created_by = $1 OR s.owner_id = $1
        OR EXISTS (SELECT 1 FROM ${T.sprint_miembros} sm WHERE sm.sprint_id = s.id AND sm.user_id = $1)
        OR EXISTS (SELECT 1 FROM ${T.sprint_tarea_asignados} ta JOIN ${T.sprint_tareas} t ON t.id = ta.task_id
                    WHERE t.sprint_id = s.id AND t.deleted_at IS NULL AND ta.user_id = $1))`);
    }
    if (typeof req.query.owner === 'string' && S.UUID_RE.test(req.query.owner)) {
      params.push(req.query.owner);
      where.push(`s.owner_id = $${params.length}`);
    }

    const { rows } = await query(
      `SELECT s.id, s.key, s.name, s.status, s.start_date::text AS start_date, s.end_date::text AS end_date,
              s.created_by, s.updated_at,
              (SELECT ${USER_JSON('o')} FROM ${T.usuarios} o WHERE o.id = s.owner_id) AS owner,
              st.task_total, st.task_done, m.member_count, m.members,
              count(*) OVER () AS total_rows
         FROM ${T.sprints} s
         LEFT JOIN LATERAL (
           SELECT count(*) AS task_total, count(*) FILTER (WHERE t.status = 'done') AS task_done
             FROM ${T.sprint_tareas} t WHERE t.sprint_id = s.id AND t.deleted_at IS NULL
         ) st ON true
         LEFT JOIN LATERAL (
           SELECT count(*) AS member_count,
                  (SELECT json_agg(x) FROM (
                     SELECT u.id, u.name, u.role, u.github_username
                       FROM ${T.sprint_miembros} sm2 JOIN ${T.usuarios} u ON u.id = sm2.user_id
                      WHERE sm2.sprint_id = s.id ORDER BY lower(u.name) LIMIT 5) x) AS members
             FROM ${T.sprint_miembros} sm1 WHERE sm1.sprint_id = s.id
         ) m ON true
        WHERE ${where.join(' AND ')}
        ORDER BY (s.status = 'archived'), s.end_date ASC NULLS LAST, lower(s.name)
        LIMIT ${pageSize} OFFSET ${offset}`,
      params,
    );
    res.json({
      items: rows.map((r) => S.serializeListItem(r, req.user)),
      total: rows[0] ? Number(rows[0].total_rows) : 0,
      page,
      pageSize,
    });
  }),
);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const data = validate(
      { status: 'active', owner_id: null, ...req.body },
      Object.fromEntries(['member_ids', ...EDITABLE].map((k) => [k, S.rules[k]])),
    );
    if (data.status === 'archived') data.status = 'active';
    S.checkDates(data.start_date, data.end_date);

    try {
      const result = await withTransaction(async (client) => {
        if (data.owner_id) await S.assertActiveUsers(client, [data.owner_id], 'owner_id');
        const { rows } = await client.query(
          `INSERT INTO ${T.sprints} (${EDITABLE.join(', ')}, created_by)
           VALUES (${EDITABLE.map((_, i) => `$${i + 1}`).join(', ')}, $${EDITABLE.length + 1})
           RETURNING ${S.SPRINT_COLS}`,
          [...EDITABLE.map((c) => data[c]), req.user.id],
        );
        const sprint = rows[0];
        await S.logSprint(client, {
          sprintId: sprint.id,
          actorId: req.user.id,
          action: 'sprint.created',
          payload: { key: sprint.key, name: sprint.name },
        });
        if (data.member_ids.length > 0) await S.replaceMembers(client, sprint, data.member_ids, req.user.id);
        return S.detailResponse(client, sprint, req.user);
      });
      res.status(201).json(result);
    } catch (err) {
      throw S.mapUniqueViolation(err);
    }
  }),
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const sprint = await S.canAccessSprint(req.user, req.params.id);
    res.json(await S.detailResponse({ query }, sprint, req.user));
  }),
);

router.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, Object.fromEntries(EDITABLE.map((k) => [k, S.rules[k]])), { partial: true });
    try {
      const result = await withTransaction(async (client) => {
        const sprint = await S.canAccessSprint(req.user, req.params.id, client);
        if (!S.canEditSprint(req.user, sprint)) {
          throw forbidden('Solo el creador, el responsable o un Admin pueden editarlo');
        }
        // La clave numera las actividades (QA-3): solo se cambia si aún no hay.
        if ('key' in data && data.key !== sprint.key && sprint.task_seq > 0) {
          throw conflict('No se puede cambiar la clave de un sprint con actividades', {
            key: 'El sprint ya tiene actividades numeradas con esta clave',
          });
        }
        if (data.owner_id && data.owner_id !== sprint.owner_id) {
          await S.assertActiveUsers(client, [data.owner_id], 'owner_id');
        }
        S.checkDates(
          'start_date' in data ? data.start_date : sprint.start_date,
          'end_date' in data ? data.end_date : sprint.end_date,
        );

        const keys = Object.keys(data);
        if (keys.length === 0) return S.detailResponse(client, sprint, req.user);
        const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
        const { rows } = await client.query(
          `UPDATE ${T.sprints} SET ${sets} WHERE id = $1 RETURNING ${S.SPRINT_COLS}`,
          [sprint.id, ...keys.map((k) => data[k])],
        );
        const updated = rows[0];
        // Responsable aparte, con ids que la bitácora resuelve a nombres.
        const changes = diffFields(sprint, updated, keys.filter((k) => k !== 'description' && k !== 'owner_id'));
        if ('description' in data && data.description !== sprint.description) changes.description = { changed: true };
        const cambiaOwner = (updated.owner_id || null) !== (sprint.owner_id || null);
        if (cambiaOwner) {
          await S.logSprint(client, {
            sprintId: sprint.id,
            actorId: req.user.id,
            action: 'sprint.owner_changed',
            payload: { from_user_id: sprint.owner_id, to_user_id: updated.owner_id },
          });
        }
        if (Object.keys(changes).length > 0) {
          await S.logSprint(client, {
            sprintId: sprint.id,
            actorId: req.user.id,
            action: 'sprint.updated',
            payload: { changes },
          });
        }
        // El responsable anterior pudo quedarse sin acceso.
        if (cambiaOwner) await S.unassignUsersWithoutAccess(client, sprint.id, req.user.id);
        return S.detailResponse(client, updated, req.user);
      });
      res.json(result);
    } catch (err) {
      throw S.mapUniqueViolation(err);
    }
  }),
);

// Solo sin actividades (con actividades se archiva). Admin o creador.
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const sprint = await S.canAccessSprint(req.user, req.params.id);
    if (!S.canDeleteSprint(req.user, sprint)) throw forbidden('Solo el creador o un Admin pueden eliminarlo');
    if (sprint.task_seq > 0) throw conflict('El sprint tiene actividades; archívalo en lugar de eliminarlo');
    const { removeObjects } = require('../jobs');
    if ((await removeObjects('a.sprint_id = $1', [sprint.id])) > 0) {
      throw conflict('No se pudieron borrar los archivos del sprint; intenta de nuevo');
    }
    await query(`DELETE FROM ${T.sprints} WHERE id = $1`, [sprint.id]);
    req.log.info('sprint_deleted', { sprintId: sprint.id, key: sprint.key });
    res.status(204).end();
  }),
);

/** Personas asignables: participantes activos (creador, responsable, miembros) y Admin. */
router.get(
  '/:id/people',
  asyncHandler(async (req, res) => {
    const sprint = await S.canAccessSprint(req.user, req.params.id);
    const { rows } = await query(
      `SELECT u.id, u.name, u.role, u.github_username
         FROM ${T.usuarios} u
        WHERE u.is_active AND u.password_hash IS NOT NULL
          AND (u.role = 'admin' OR u.id = $2 OR u.id = $3
               OR EXISTS (SELECT 1 FROM ${T.sprint_miembros} sm WHERE sm.sprint_id = $1 AND sm.user_id = u.id))
        ORDER BY lower(u.name)`,
      [sprint.id, sprint.created_by, sprint.owner_id],
    );
    res.json({ items: rows.map(serializeBasic) });
  }),
);

router.put(
  '/:id/members',
  asyncHandler(async (req, res) => {
    const { user_ids: userIds } = validate(req.body, { user_ids: S.rules.member_ids });
    const result = await withTransaction(async (client) => {
      const sprint = await S.canAccessSprint(req.user, req.params.id, client);
      if (!S.canEditSprint(req.user, sprint)) {
        throw forbidden('Solo el creador, el responsable o un Admin pueden editar participantes');
      }
      const change = await S.replaceMembers(client, sprint, userIds, req.user.id);
      return { ...(await S.detailResponse(client, sprint, req.user)), unassigned: change.unassigned.length };
    });
    res.json(result);
  }),
);

module.exports = router;
