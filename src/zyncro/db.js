/**
 * Acceso a BD de Zyncro sobre el pool compartido de RJBackend (src/db.js).
 *
 * Todas las consultas califican el esquema de forma explícita con `T.<tabla>`
 * (no dependemos del search_path). El esquema es `zyncro`; solo los tests lo
 * cambian con ZYNCRO_DB_SCHEMA para trabajar en un esquema desechable, porque
 * este proyecto no tiene BD de desarrollo.
 */

const { pool } = require('../db');

const SCHEMA = process.env.ZYNCRO_DB_SCHEMA || 'zyncro';
if (!/^[a-z_][a-z0-9_]*$/.test(SCHEMA)) {
  throw new Error(`ZYNCRO_DB_SCHEMA inválido: ${SCHEMA}`);
}

const TABLAS = [
  'usuarios',
  'sesiones',
  'tokens_auth',
  'intentos_login',
  'proyectos',
  'proyecto_miembros',
  'proyecto_repositorios',
  'tareas',
  'tarea_grupos',
  'tarea_asignados',
  'comentarios',
  'adjuntos',
  'notas',
  'nota_destinatarios',
  'actividad',
  'sprints',
  'sprint_miembros',
  'sprint_tareas',
  'sprint_tarea_asignados',
  'sprint_comentarios',
  'sprint_bitacora',
  'reuniones',
  'reunion_integrantes',
  'reunion_comentarios',
  'mundo_avatar',
  'mundo_cubiculos',
  'mundo_decor',
  'mundo_asset',
  'mundo_wallet',
  'mundo_ledger',
  'mundo_apuestas',
  'mundo_chat',
  'migraciones',
];

/** T.usuarios → "zyncro.zyncro_usuarios" */
const T = Object.freeze(
  Object.fromEntries(TABLAS.map((t) => [t, `${SCHEMA}.zyncro_${t}`])),
);

/**
 * Los .sql de migración se escriben con el esquema literal `zyncro`; esto lo
 * reemplaza por SCHEMA. Solo toca `zyncro` como palabra suelta (no
 * `zyncro_usuarios`), así que los nombres de objetos quedan intactos.
 */
function withSchema(sql) {
  return sql.replace(/\bzyncro\b(?!_)/g, SCHEMA);
}

const query = (text, params) => pool.query(text, params);

/** Ejecuta fn(client) dentro de BEGIN/COMMIT; ROLLBACK si lanza. */
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { SCHEMA, T, pool, query, withTransaction, withSchema };
