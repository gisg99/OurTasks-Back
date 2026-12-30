/**
 * Acceso a proyectos (sección 2). Un único punto de decisión:
 *
 *   global  → visible y editable por todos los usuarios activos (D3: sin
 *             filas en zyncro_proyecto_miembros).
 *   private → sus miembros, su creador y los Admin.
 *
 * Sin acceso se responde 404, no 403, para no revelar que el proyecto existe.
 * Todas las rutas de proyecto, tarea, comentario y adjunto pasan por
 * canAccessProject().
 */

const { T, query } = require('../db');
const { notFound } = require('../http/errors');

// Las fechas de calendario se leen como texto YYYY-MM-DD: el parser por defecto
// de `pg` las convierte a Date en hora local y se corren de día al pasar a
// UTC. No se cambia el parser global porque es compartido con otros módulos.
const PROJECT_COLS = `id, key, name, description, client_name, status, visibility,
  color, url_production, url_staging, start_date::text AS start_date,
  end_date_tentative::text AS end_date_tentative, custom_fields, task_seq, created_by,
  created_at, updated_at`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[A-Za-z]{2,6}$/;

/**
 * Predicado SQL de visibilidad para listados. `alias` es el alias de la tabla
 * de proyectos; `userParam`/`adminParam` son los placeholders ($n) del id del
 * usuario y de si es Admin.
 */
function visibleProjectSql(alias, userParam, adminParam) {
  return `(${adminParam}::boolean
    OR ${alias}.visibility = 'global'
    OR ${alias}.created_by = ${userParam}
    OR EXISTS (SELECT 1 FROM ${T.proyecto_miembros} pm
                WHERE pm.project_id = ${alias}.id AND pm.user_id = ${userParam}))`;
}

/** ¿El usuario `userId` (con su rol) tiene acceso al proyecto `project`? */
async function userHasAccess(project, { id, role }, client = { query }) {
  if (role === 'admin' || project.visibility === 'global' || project.created_by === id) return true;
  const { rowCount } = await client.query(
    `SELECT 1 FROM ${T.proyecto_miembros} WHERE project_id = $1 AND user_id = $2`,
    [project.id, id],
  );
  return rowCount > 0;
}

/**
 * Carga el proyecto por id (uuid) o clave (WEB) y verifica acceso.
 * Devuelve la fila del proyecto o lanza 404.
 */
async function canAccessProject(user, ref, client = { query }) {
  const raw = String(ref || '');
  let where;
  if (UUID_RE.test(raw)) where = 'id = $1';
  else if (KEY_RE.test(raw)) where = 'key = upper($1)';
  else throw notFound('Proyecto no encontrado');

  const { rows } = await client.query(`SELECT ${PROJECT_COLS} FROM ${T.proyectos} WHERE ${where}`, [raw]);
  const project = rows[0];
  if (!project || !(await userHasAccess(project, user, client))) throw notFound('Proyecto no encontrado');
  return project;
}

/** Editar datos, miembros, visibilidad y repos: Admin o creador (sección 2, D2). */
function canEditProject(user, project) {
  return user.role === 'admin' || project.created_by === user.id;
}

/** Archivar / eliminar: solo Admin. */
function canArchiveProject(user) {
  return user.role === 'admin';
}

module.exports = {
  PROJECT_COLS,
  UUID_RE,
  visibleProjectSql,
  userHasAccess,
  canAccessProject,
  canEditProject,
  canArchiveProject,
};
