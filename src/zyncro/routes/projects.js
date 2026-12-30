/**
 * /projects — proyectos, miembros y repositorios (RF-PRJ). Requiere sesión.
 * Toda ruta con :id pasa por canAccessProject (acepta id o clave, 404 sin acceso).
 */

const express = require('express');
const { T, query, withTransaction } = require('../db');
const { asyncHandler, forbidden, conflict, notFound } = require('../http/errors');
const { validate, pagination, likeEscape } = require('../services/validation');
const {
  PROJECT_COLS,
  UUID_RE,
  visibleProjectSql,
  canAccessProject,
  canEditProject,
  canArchiveProject,
} = require('../services/access');
const { logActivity, diffFields } = require('../services/activity');
const P = require('../services/projects');
const { serializeBasic } = require('../services/users');

const router = express.Router();

const EDITABLE = [
  'key',
  'name',
  'description',
  'client_name',
  'status',
  'visibility',
  'color',
  'url_production',
  'url_staging',
  'start_date',
  'end_date_tentative',
  'custom_fields',
];

/** Valor para el parámetro SQL: jsonb viaja como texto (pg convertiría la lista a array de Postgres). */
const sqlValue = (col, value) => (col === 'custom_fields' ? JSON.stringify(value) : value);

async function detailResponse(client, project, user) {
  return { project: P.serializeDetail(project, await P.loadDetailParts(client, project), user) };
}

// RF-PRJ-11
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { page, pageSize, offset } = pagination({ pageSize: 50, ...req.query });
    const params = [req.user.id, req.user.role === 'admin'];
    const where = [visibleProjectSql('p', '$1', '$2')];

    const status = P.STATUSES.includes(req.query.status) ? req.query.status : null;
    if (status) {
      params.push(status);
      where.push(`p.status = $${params.length}`);
    } else if (req.query.includeArchived !== '1') {
      where.push(`p.status <> 'archived'`);
    }
    if (typeof req.query.client === 'string' && req.query.client.trim()) {
      params.push(`%${likeEscape(req.query.client.trim())}%`);
      where.push(`p.client_name ILIKE $${params.length}`);
    }
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      params.push(`%${likeEscape(req.query.q.trim())}%`);
      where.push(`(p.name ILIKE $${params.length} OR p.key ILIKE $${params.length})`);
    }
    // "Mis proyectos": los que creé, en los que soy miembro o tengo tareas asignadas.
    if (req.query.mine === '1') {
      where.push(`(p.created_by = $1
        OR EXISTS (SELECT 1 FROM ${T.proyecto_miembros} pm WHERE pm.project_id = p.id AND pm.user_id = $1)
        OR EXISTS (SELECT 1 FROM ${T.tarea_asignados} ta JOIN ${T.tareas} t ON t.id = ta.task_id
                    WHERE t.project_id = p.id AND t.deleted_at IS NULL AND ta.user_id = $1))`);
    }

    // Conteos y avatares en la misma consulta (RNF-PERF-02, sin N+1).
    const { rows } = await query(
      `SELECT p.id, p.key, p.name, p.client_name, p.status, p.visibility, p.color,
              p.start_date::text AS start_date, p.end_date_tentative::text AS end_date_tentative,
              p.created_by, p.updated_at,
              s.task_total, s.task_done, m.member_count, m.members,
              count(*) OVER () AS total_rows
         FROM ${T.proyectos} p
         LEFT JOIN LATERAL (
           SELECT count(*) AS task_total, count(*) FILTER (WHERE t.status = 'done') AS task_done
             FROM ${T.tareas} t WHERE t.project_id = p.id AND t.deleted_at IS NULL
         ) s ON true
         LEFT JOIN LATERAL (
           SELECT count(*) AS member_count,
                  (SELECT json_agg(x) FROM (
                     SELECT u.id, u.name, u.role, u.github_username
                       FROM ${T.proyecto_miembros} pm2 JOIN ${T.usuarios} u ON u.id = pm2.user_id
                      WHERE pm2.project_id = p.id ORDER BY lower(u.name) LIMIT 5) x) AS members
             FROM ${T.proyecto_miembros} pm1 WHERE pm1.project_id = p.id
         ) m ON true
        WHERE ${where.join(' AND ')}
        ORDER BY (p.status = 'archived'), lower(p.name)
        LIMIT ${pageSize} OFFSET ${offset}`,
      params,
    );
    res.json({
      items: rows.map((r) => P.serializeListItem(r, req.user)),
      total: rows[0] ? Number(rows[0].total_rows) : 0,
      page,
      pageSize,
    });
  }),
);

// Autocompletado de cliente (RF-PRJ-05): nombres distintos ya usados en
// proyectos que el usuario puede ver. Va antes de /:id.
router.get(
  '/client-names',
  asyncHandler(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const params = [req.user.id, req.user.role === 'admin', `%${likeEscape(q)}%`];
    const { rows } = await query(
      `SELECT DISTINCT ON (lower(p.client_name)) p.client_name
         FROM ${T.proyectos} p
        WHERE p.client_name IS NOT NULL AND p.client_name ILIKE $3
          AND ${visibleProjectSql('p', '$1', '$2')}
        ORDER BY lower(p.client_name)
        LIMIT 20`,
      params,
    );
    res.json({ items: rows.map((r) => r.client_name) });
  }),
);

// RF-PRJ-01..09. D2: cualquier usuario puede crear y queda como creador.
router.post(
  '/',
  asyncHandler(async (req, res) => {
    const data = validate(
      { status: 'active', visibility: 'private', ...req.body },
      Object.fromEntries(['repositories', 'member_ids', ...EDITABLE].map((k) => [k, P.rules[k]])),
    );
    if (data.status === 'archived') data.status = 'active';
    P.checkDates(data.start_date, data.end_date_tentative);

    try {
      const result = await withTransaction(async (client) => {
        const cols = EDITABLE;
        const { rows } = await client.query(
          `INSERT INTO ${T.proyectos} (${cols.join(', ')}, created_by)
           VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}, $${cols.length + 1})
           RETURNING ${PROJECT_COLS}`,
          [...cols.map((c) => sqlValue(c, data[c])), req.user.id],
        );
        const project = rows[0];
        await logActivity(client, {
          projectId: project.id,
          actorId: req.user.id,
          action: 'project.created',
          payload: { key: project.key, name: project.name, visibility: project.visibility },
        });
        await P.insertRepositories(client, project, data.repositories, req.user.id);
        // D3: los proyectos globales no llevan filas de miembros.
        if (project.visibility === 'private' && data.member_ids.length > 0) {
          await P.replaceMembers(client, project, data.member_ids, req.user.id);
        }
        return detailResponse(client, project, req.user);
      });
      res.status(201).json(result);
    } catch (err) {
      throw P.mapProjectUniqueViolation(err);
    }
  }),
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const project = await canAccessProject(req.user, req.params.id);
    res.json(await detailResponse({ query }, project, req.user));
  }),
);

router.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, Object.fromEntries(EDITABLE.map((k) => [k, P.rules[k]])), { partial: true });

    try {
      const result = await withTransaction(async (client) => {
        const project = await canAccessProject(req.user, req.params.id, client);
        if (!canEditProject(req.user, project)) throw forbidden('Solo el creador o un Admin pueden editarlo');

        // Archivar o des-archivar es solo de Admin.
        const tocaArchivado =
          'status' in data && data.status !== project.status && (data.status === 'archived' || project.status === 'archived');
        if (tocaArchivado && !canArchiveProject(req.user)) throw forbidden('Solo un Admin puede archivar proyectos');

        // La clave numera las tareas (WEB-12): solo se cambia si aún no hay tareas.
        if ('key' in data && data.key !== project.key && project.task_seq > 0) {
          throw conflict('No se puede cambiar la clave de un proyecto con tareas', {
            key: 'El proyecto ya tiene tareas numeradas con esta clave',
          });
        }

        P.checkDates(
          'start_date' in data ? data.start_date : project.start_date,
          'end_date_tentative' in data ? data.end_date_tentative : project.end_date_tentative,
        );

        const keys = Object.keys(data);
        if (keys.length === 0) return detailResponse(client, project, req.user);
        const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
        const { rows } = await client.query(
          `UPDATE ${T.proyectos} SET ${sets} WHERE id = $1 RETURNING ${PROJECT_COLS}`,
          [project.id, ...keys.map((k) => sqlValue(k, data[k]))],
        );
        const updated = rows[0];

        // Descripción y campos personalizados solo se anotan como "cambió", sin valores.
        const changes = diffFields(
          project,
          updated,
          keys.filter((k) => k !== 'description' && k !== 'custom_fields'),
        );
        if ('description' in data && data.description !== project.description) changes.description = { changed: true };
        if (
          'custom_fields' in data &&
          JSON.stringify(updated.custom_fields) !== JSON.stringify(project.custom_fields)
        ) {
          changes.custom_fields = { changed: true };
        }
        if (Object.keys(changes).length > 0) {
          await logActivity(client, {
            projectId: project.id,
            actorId: req.user.id,
            action: 'project.updated',
            payload: { changes },
          });
        }
        // Pasar a privado puede dejar sin acceso a asignados que no son miembros.
        if (changes.visibility) await P.unassignUsersWithoutAccess(client, project.id, req.user.id);

        return detailResponse(client, updated, req.user);
      });
      res.json(result);
    } catch (err) {
      throw P.mapProjectUniqueViolation(err);
    }
  }),
);

// Solo Admin y solo sin tareas; con tareas se archiva (PATCH status=archived).
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const project = await canAccessProject(req.user, req.params.id);
    if (!canArchiveProject(req.user)) throw forbidden('Solo un Admin puede eliminar proyectos');
    if (project.task_seq > 0) {
      throw conflict('El proyecto tiene tareas; archívalo en lugar de eliminarlo');
    }
    // Sin tareas, solo quedan adjuntos del proyecto y de sus notas (que se
    // van en cascada con él): se borran de S3 antes.
    const { removeObjects } = require('../jobs');
    const suyos = `(a.project_id = $1 OR a.note_id IN (SELECT id FROM ${T.notas} WHERE project_id = $1))`;
    if ((await removeObjects(suyos, [project.id])) > 0) {
      throw conflict('No se pudieron borrar los archivos del proyecto; intenta de nuevo');
    }
    await query(`DELETE FROM ${T.proyectos} WHERE id = $1`, [project.id]);
    req.log.info('project_deleted', { projectId: project.id, key: project.key });
    res.status(204).end();
  }),
);

/**
 * Personas asignables (RF-TSK-05): usuarios activos con acceso al proyecto.
 * Global → todos; privado → miembros, creador y Admin. (Ruta auxiliar fuera
 * de la tabla de la sección 5, para el selector de asignados.)
 */
router.get(
  '/:id/people',
  asyncHandler(async (req, res) => {
    const project = await canAccessProject(req.user, req.params.id);
    const { rows } = await query(
      `SELECT u.id, u.name, u.role, u.github_username
         FROM ${T.usuarios} u
        WHERE u.is_active AND u.password_hash IS NOT NULL
          AND ($2 = 'global' OR u.role = 'admin' OR u.id = $3
               OR EXISTS (SELECT 1 FROM ${T.proyecto_miembros} pm WHERE pm.project_id = $1 AND pm.user_id = u.id))
        ORDER BY lower(u.name)`,
      [project.id, project.visibility, project.created_by],
    );
    res.json({ items: rows.map(serializeBasic) });
  }),
);

// RF-PRJ-08
router.put(
  '/:id/members',
  asyncHandler(async (req, res) => {
    const { user_ids: userIds } = validate(req.body, { user_ids: P.rules.member_ids });
    const result = await withTransaction(async (client) => {
      const project = await canAccessProject(req.user, req.params.id, client);
      if (!canEditProject(req.user, project)) throw forbidden('Solo el creador o un Admin pueden editar miembros');
      const change = await P.replaceMembers(client, project, userIds, req.user.id);
      return { ...(await detailResponse(client, project, req.user)), unassigned: change.unassigned.length };
    });
    res.json(result);
  }),
);

// RF-PRJ-03
router.post(
  '/:id/repositories',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, P.repoRules);
    try {
      const result = await withTransaction(async (client) => {
        const project = await canAccessProject(req.user, req.params.id, client);
        if (!canEditProject(req.user, project)) throw forbidden('Solo el creador o un Admin pueden editar repositorios');
        const { rowCount } = await client.query(
          `SELECT 1 FROM ${T.proyecto_repositorios} WHERE project_id = $1`,
          [project.id],
        );
        if (rowCount >= 20) throw conflict('Máximo 20 repositorios por proyecto');
        await P.insertRepositories(client, project, [data], req.user.id);
        return detailResponse(client, project, req.user);
      });
      res.status(201).json(result);
    } catch (err) {
      throw P.mapProjectUniqueViolation(err);
    }
  }),
);

router.delete(
  '/:id/repositories/:repoId',
  asyncHandler(async (req, res) => {
    const result = await withTransaction(async (client) => {
      const project = await canAccessProject(req.user, req.params.id, client);
      if (!canEditProject(req.user, project)) throw forbidden('Solo el creador o un Admin pueden editar repositorios');
      if (!UUID_RE.test(req.params.repoId)) throw notFound('Repositorio no encontrado');
      const { rows } = await client.query(
        `DELETE FROM ${T.proyecto_repositorios} WHERE id = $1 AND project_id = $2
         RETURNING id, label, url, provider`,
        [req.params.repoId, project.id],
      );
      if (rows.length === 0) throw notFound('Repositorio no encontrado');
      await logActivity(client, {
        projectId: project.id,
        actorId: req.user.id,
        action: 'project.repo_removed',
        payload: { repo: rows[0] },
      });
      return detailResponse(client, project, req.user);
    });
    res.json(result);
  }),
);

module.exports = router;