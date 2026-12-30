/**
 * Bitácora (RF-ACT). Solo inserción: actor, acción, entidad y valores
 * anterior → nuevo en `payload`. Se escribe dentro de la misma transacción
 * que el cambio, así que nunca queda un cambio sin su registro (ni al revés).
 *
 * Acciones: project.created, project.updated, project.member_added,
 * project.member_removed, project.repo_added, project.repo_removed,
 * task.created, task.updated, task.status_changed, task.group_changed,
 * task.assigned, task.unassigned, task.deleted, task.restored,
 * group.created, group.renamed, group.deleted, attachment.added,
 * attachment.deleted, comment.deleted.
 */

const { T } = require('../db');

async function logActivity(client, { projectId, taskId = null, actorId, action, payload = {} }) {
  await client.query(
    `INSERT INTO ${T.actividad} (project_id, task_id, actor_id, action, payload)
     VALUES ($1, $2, $3, $4, $5)`,
    [projectId, taskId, actorId, action, JSON.stringify(payload)],
  );
}

/**
 * Compara antes/después de los campos indicados y devuelve
 * { campo: { from, to } } solo con los que cambiaron.
 */
function diffFields(before, after, fields) {
  const changes = {};
  for (const f of fields) {
    const a = normalize(before[f]);
    const b = normalize(after[f]);
    if (a !== b) changes[f] = { from: a, to: b };
  }
  return changes;
}

function normalize(v) {
  if (v instanceof Date) return v.toISOString();
  return v === undefined ? null : v;
}

module.exports = { logActivity, diffFields };
