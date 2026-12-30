/**
 * Tareas programadas de Zyncro (mismo patrón que siie/asistenciaJob.js):
 * opt-in con ZYNCRO_JOBS=true, para no correr en local ni en tests.
 *
 *   purgeDeletedTasks — RF-TSK-09: las tareas (y actividades de sprint)
 *   borradas son recuperables 30 días; después se eliminan con sus comentarios, adjuntos y bitácora
 *   (borrado en cascada). Antes se borran sus archivos en S3.
 *
 *   retryStorageDeletes — RF-ATT-06: reintenta los DeleteObject que fallaron.
 *
 * Ejecución manual: node src/zyncro/jobs.js
 */

const { T, query } = require('./db');
const { log } = require('./http/requestLogger');
const { storage } = require('./services/storage');

const RESTORE_DAYS = 30;

/** Borra en S3 los objetos de los adjuntos que cumplan `where`; devuelve cuántos fallaron. */
async function removeObjects(where, params) {
  const { rows } = await query(
    `SELECT a.id, a.storage_key FROM ${T.adjuntos} a WHERE a.storage_deleted_at IS NULL AND ${where}`,
    params,
  );
  let failed = 0;
  for (const r of rows) {
    try {
      await storage().remove(r.storage_key);
      await query(`UPDATE ${T.adjuntos} SET storage_deleted_at = now() WHERE id = $1`, [r.id]);
    } catch (err) {
      failed += 1;
      log.error('storage_delete_failed', { attachmentId: r.id, message: err.message });
    }
  }
  return failed;
}

async function retryStorageDeletes() {
  return removeObjects('a.deleted_at IS NOT NULL', []);
}

/**
 * Purga las tareas de proyecto y las actividades de sprint borradas hace más
 * de RESTORE_DAYS. Si algún archivo no se pudo borrar de S3, esa tabla espera
 * a la próxima corrida.
 */
async function purgeDeletedTasks() {
  const old = `deleted_at IS NOT NULL AND deleted_at < now() - make_interval(days => $1)`;
  let purged = 0;
  for (const [tabla, columna] of [
    [T.tareas, 'task_id'],
    [T.sprint_tareas, 'sprint_task_id'],
  ]) {
    const failed = await removeObjects(`a.${columna} IN (SELECT id FROM ${tabla} WHERE ${old})`, [RESTORE_DAYS]);
    if (failed > 0) continue;
    const { rowCount } = await query(`DELETE FROM ${tabla} WHERE ${old}`, [RESTORE_DAYS]);
    purged += rowCount;
  }
  return purged;
}

function scheduleJobs() {
  if (process.env.ZYNCRO_JOBS !== 'true') return;
  const cron = require('node-cron');
  const expr = process.env.ZYNCRO_PURGE_CRON || '30 3 * * *';
  let corriendo = false;
  cron.schedule(
    expr,
    async () => {
      if (corriendo) return;
      corriendo = true;
      try {
        const n = await purgeDeletedTasks();
        const pendientes = await retryStorageDeletes();
        log.info('purge_deleted_tasks', { purged: n, storageDeletesFailed: pendientes });
      } catch (err) {
        log.error('purge_deleted_tasks_failed', { message: err.message });
      } finally {
        corriendo = false;
      }
    },
    { timezone: 'America/Mexico_City' },
  );
  log.info('jobs_scheduled', { purge: expr });
}

module.exports = { purgeDeletedTasks, retryStorageDeletes, removeObjects, scheduleJobs, RESTORE_DAYS };

if (require.main === module) {
  require('dotenv').config();
  Promise.all([purgeDeletedTasks(), retryStorageDeletes()])
    .then(([n, f]) => {
      console.log(`[zyncro] tareas purgadas: ${n}; borrados en S3 pendientes: ${f}`);
      return require('./db').pool.end();
    })
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
