/**
 * Grupos de tareas ("checklists") — ampliación de RF-TSK. Dos routers:
 *   projectTaskGroups → /projects/:id/task-groups…  (listar, crear)
 *   taskGroups        → /task-groups/:id…           (renombrar, reordenar, borrar)
 *
 * Todo pasa por canAccessProject: sin acceso al proyecto, 404.
 * Crear y reordenar: cualquiera con acceso (igual que crear tareas).
 * Renombrar y eliminar: Admin o quien creó el grupo.
 * Eliminar un grupo NO borra sus tareas: las deja en "Sin grupo".
 */

const express = require('express');
const { T, query, withTransaction } = require('../db');
const { asyncHandler, forbidden, notFound, conflict } = require('../http/errors');
const { validate, v } = require('../services/validation');
const { canAccessProject, UUID_RE } = require('../services/access');
const { logActivity } = require('../services/activity');
const G = require('../services/taskGroups');

const projectTaskGroups = express.Router({ mergeParams: true });
const taskGroups = express.Router();

projectTaskGroups.get(
  '/',
  asyncHandler(async (req, res) => {
    const project = await canAccessProject(req.user, req.params.id);
    res.json({ items: await G.listGroups({ query }, project.id) });
  }),
);

projectTaskGroups.post(
  '/',
  asyncHandler(async (req, res) => {
    const data = validate(req.body, { name: G.rules.name });
    const group = await withTransaction(async (client) => {
      const project = await canAccessProject(req.user, req.params.id, client);
      const { rows: cuantos } = await client.query(
        `SELECT count(*)::int AS n FROM ${T.tarea_grupos} WHERE project_id = $1`,
        [project.id],
      );
      if (cuantos[0].n >= G.MAX_GROUPS) throw conflict(`Máximo ${G.MAX_GROUPS} grupos por proyecto`);
      const position = await G.endOfList(client, project.id);
      const { rows } = await client.query(
        `INSERT INTO ${T.tarea_grupos} (project_id, name, position, created_by)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [project.id, data.name, position, req.user.id],
      );
      await logActivity(client, {
        projectId: project.id,
        actorId: req.user.id,
        action: 'group.created',
        payload: { group_id: rows[0].id, name: data.name },
      });
      return G.reload(client, rows[0].id);
    });
    res.status(201).json({ group });
  }),
);

/** Carga el grupo y verifica acceso a su proyecto; 404 si no hay acceso. */
async function canAccessGroup(client, user, id, opts) {
  const group = await G.findGroup(client, id, opts);
  if (!group) throw notFound('Grupo no encontrado');
  // canAccessProject aplica la regla de visibilidad; su 404 se reescribe para
  // no revelar si lo que no existe es el proyecto o el grupo.
  let project = null;
  try {
    project = await canAccessProject(user, group.project_id, client);
  } catch (err) {
    if (err.status !== 404) throw err;
  }
  if (!project) throw notFound('Grupo no encontrado');
  return { group, project };
}

// Renombrar (nombre) y/o reordenar (beforeId / afterId).
taskGroups.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const opt = (raw) => (raw === null || raw === undefined ? null : v.string({ pattern: UUID_RE })(raw));
    const data = validate(
      req.body,
      { name: G.rules.name, beforeId: opt, afterId: opt },
      { partial: true },
    );

    const group = await withTransaction(async (client) => {
      const { group: actual } = await canAccessGroup(client, req.user, req.params.id, { forUpdate: true });
      if ('name' in data && !G.canEditGroup(req.user, actual)) {
        throw forbidden('Solo quien creó el grupo o un Admin pueden renombrarlo');
      }

      const sets = [];
      const params = [actual.id];
      if ('name' in data && data.name !== actual.name) {
        params.push(data.name);
        sets.push(`name = $${params.length}`);
      }
      if ('beforeId' in data || 'afterId' in data) {
        params.push(await G.positionBetween(client, actual, data.beforeId, data.afterId));
        sets.push(`position = $${params.length}`);
      }
      if (sets.length === 0) return G.reload(client, actual.id);

      await client.query(`UPDATE ${T.tarea_grupos} SET ${sets.join(', ')} WHERE id = $1`, params);
      if ('name' in data && data.name !== actual.name) {
        await logActivity(client, {
          projectId: actual.project_id,
          actorId: req.user.id,
          action: 'group.renamed',
          payload: { group_id: actual.id, from: actual.name, to: data.name },
        });
      }
      return G.reload(client, actual.id);
    });
    res.json({ group });
  }),
);

// Borra el grupo y desagrupa sus tareas (nunca las elimina).
taskGroups.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const result = await withTransaction(async (client) => {
      const { group } = await canAccessGroup(client, req.user, req.params.id, { forUpdate: true });
      if (!G.canEditGroup(req.user, group)) {
        throw forbidden('Solo quien creó el grupo o un Admin pueden eliminarlo');
      }
      // La FK (project_id, group_id) es NO ACTION: hay que desagrupar antes.
      const { rowCount } = await client.query(
        `UPDATE ${T.tareas} SET group_id = NULL WHERE group_id = $1`,
        [group.id],
      );
      await client.query(`DELETE FROM ${T.tarea_grupos} WHERE id = $1`, [group.id]);
      await logActivity(client, {
        projectId: group.project_id,
        actorId: req.user.id,
        action: 'group.deleted',
        payload: { group_id: group.id, name: group.name, tasks: rowCount },
      });
      return { ungrouped: rowCount };
    });
    res.json(result);
  }),
);

module.exports = { projectTaskGroups, taskGroups };
