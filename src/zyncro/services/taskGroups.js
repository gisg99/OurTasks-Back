/**
 * Grupos de tareas ("checklists") de un proyecto — ampliación de RF-TSK.
 *
 * Un grupo junta N tareas del proyecto bajo un título y muestra su progreso
 * (hechas / total). Una tarea pertenece a 0 o 1 grupo; sin grupo cae en
 * "Sin grupo", que no es una fila: es la ausencia de group_id.
 *
 * La BD garantiza que grupo y tarea comparten proyecto (FK compuesta, ver
 * sql/004_tarea_grupos.up.sql); aquí se valida igual para devolver un 400 con
 * mensaje por campo en vez de un error de integridad.
 */

const { T } = require('../db');
const { v } = require('./validation');
const { badRequest } = require('../http/errors');
const { UUID_RE } = require('./access');

const POSITION_STEP = 1024;
const MAX_GROUPS = 50;

const rules = {
  name: v.string({ min: 1, max: 120 }),
  group_id: (raw) => {
    if (raw === null || raw === undefined || raw === '') return null;
    return v.string({ pattern: UUID_RE, patternMessage: 'Grupo inválido' })(raw);
  },
};

/**
 * Grupo + conteo de sus tareas vivas (RNF-PERF-02: un solo SELECT, sin N+1).
 * Requiere `g` (grupos) en el FROM.
 */
const GROUP_SELECT = `
  g.id, g.project_id, g.name, g.position::text AS position, g.created_by,
  g.created_at, g.updated_at,
  coalesce(c.total, 0) AS total,
  coalesce(c.done, 0) AS done`;

const GROUP_COUNTS_JOIN = `
  LEFT JOIN LATERAL (
    SELECT count(*) AS total, count(*) FILTER (WHERE t.status = 'done') AS done
      FROM ${T.tareas} t
     WHERE t.group_id = g.id AND t.deleted_at IS NULL
  ) c ON true`;

function serializeGroup(row) {
  const total = Number(row.total || 0);
  const done = Number(row.done || 0);
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    // Como texto: numeric puede tener más precisión que un double.
    position: String(row.position),
    total,
    done,
    progress: total === 0 ? 0 : Math.round((done / total) * 100),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Grupos del proyecto en su orden, con progreso. */
async function listGroups(client, projectId) {
  const { rows } = await client.query(
    `SELECT ${GROUP_SELECT} FROM ${T.tarea_grupos} g ${GROUP_COUNTS_JOIN}
      WHERE g.project_id = $1
      ORDER BY g.position, g.created_at`,
    [projectId],
  );
  return rows.map(serializeGroup);
}

/** Carga un grupo por uuid; 404 si no existe. No verifica acceso al proyecto. */
async function findGroup(client, id, { forUpdate = false } = {}) {
  if (!UUID_RE.test(String(id || ''))) return null;
  const { rows } = await client.query(
    `SELECT g.id, g.project_id, g.name, g.position::text AS position, g.created_by
       FROM ${T.tarea_grupos} g WHERE g.id = $1 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [id],
  );
  return rows[0] || null;
}

/** Relee un grupo con su progreso (tras crear o editar). */
async function reload(client, id) {
  const { rows } = await client.query(
    `SELECT ${GROUP_SELECT} FROM ${T.tarea_grupos} g ${GROUP_COUNTS_JOIN} WHERE g.id = $1`,
    [id],
  );
  return rows[0] ? serializeGroup(rows[0]) : null;
}

/** Eliminar o renombrar un grupo: Admin o quien lo creó (misma regla que una tarea). */
function canEditGroup(user, group) {
  return user.role === 'admin' || group.created_by === user.id;
}

/** Posición al final de la lista de grupos del proyecto. */
async function endOfList(client, projectId) {
  const { rows } = await client.query(
    `SELECT (coalesce(max(position), 0) + $2)::text AS pos FROM ${T.tarea_grupos} WHERE project_id = $1`,
    [projectId, POSITION_STEP],
  );
  return rows[0].pos;
}

/**
 * Posición fraccional entre dos grupos del mismo proyecto (igual que las
 * tareas, RF-TSK-07): `beforeId` queda arriba y `afterId` abajo.
 */
async function positionBetween(client, group, beforeId, afterId) {
  const ids = [beforeId, afterId].filter(Boolean);
  const vecinos = {};
  if (ids.length > 0) {
    const { rows } = await client.query(
      `SELECT id, position::text AS position FROM ${T.tarea_grupos}
        WHERE id = ANY($1::uuid[]) AND project_id = $2 AND id <> $3`,
      [ids, group.project_id, group.id],
    );
    for (const r of rows) vecinos[r.id] = r.position;
    for (const id of ids) {
      if (!vecinos[id]) {
        throw badRequest('Datos inválidos', {
          [id === beforeId ? 'beforeId' : 'afterId']: 'No es un grupo de este proyecto',
        });
      }
    }
  }
  const a = beforeId ? vecinos[beforeId] : null;
  const b = afterId ? vecinos[afterId] : null;
  if (!a && !b) return endOfList(client, group.project_id);
  const { rows } = await client.query(
    `SELECT (CASE
               WHEN $1::numeric IS NOT NULL AND $2::numeric IS NOT NULL THEN ($1::numeric + $2::numeric) / 2
               WHEN $1::numeric IS NOT NULL THEN $1::numeric + $3
               ELSE $2::numeric - $3
             END)::text AS pos`,
    [a, b, POSITION_STEP],
  );
  return rows[0].pos;
}

/**
 * Verifica que `groupId` (si viene) sea un grupo del proyecto y devuelve su
 * nombre, para la bitácora. `null` = quitar del grupo.
 */
async function assertInProject(client, projectId, groupId) {
  if (!groupId) return null;
  const { rows } = await client.query(
    `SELECT name FROM ${T.tarea_grupos} WHERE id = $1 AND project_id = $2`,
    [groupId, projectId],
  );
  if (rows.length === 0) {
    throw badRequest('Datos inválidos', { group_id: 'No es un grupo de este proyecto' });
  }
  return rows[0].name;
}

module.exports = {
  MAX_GROUPS,
  rules,
  GROUP_SELECT,
  GROUP_COUNTS_JOIN,
  serializeGroup,
  listGroups,
  findGroup,
  reload,
  canEditGroup,
  endOfList,
  positionBetween,
  assertInProject,
};
