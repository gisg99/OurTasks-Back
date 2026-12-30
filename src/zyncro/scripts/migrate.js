/**
 * Migraciones de Zyncro (RNF-DATA-01, RNF-INT-07).
 *
 *   node src/zyncro/scripts/migrate.js up       aplica las pendientes
 *   node src/zyncro/scripts/migrate.js down     revierte la última
 *   node src/zyncro/scripts/migrate.js status   lista aplicadas / pendientes
 *
 * Cada archivo NNN_nombre.up.sql tiene su NNN_nombre.down.sql. Cada migración
 * corre en su propia transacción y se registra en zyncro.zyncro_migraciones.
 * Solo toca el esquema de Zyncro.
 */

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { SCHEMA, T, pool, withTransaction, withSchema } = require('../db');

const SQL_DIR = path.join(__dirname, '..', 'sql');

function listarMigraciones() {
  return fs
    .readdirSync(SQL_DIR)
    .filter((f) => /^\d{3}_.+\.up\.sql$/.test(f))
    .sort()
    .map((f) => {
      const nombre = f.replace(/\.up\.sql$/, '');
      return {
        nombre,
        up: path.join(SQL_DIR, f),
        down: path.join(SQL_DIR, `${nombre}.down.sql`),
      };
    });
}

async function asegurarTablaControl() {
  // CREATE SCHEMA IF NOT EXISTS exige permiso CREATE en la BD aunque el esquema
  // exista, y el usuario de la app no lo tiene: solo se intenta si falta.
  const { rowCount } = await pool.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [SCHEMA]);
  if (rowCount === 0) await pool.query(`CREATE SCHEMA ${SCHEMA}`);
  // Igual con la tabla de control: así `status` funciona con el usuario de la app.
  const { rows } = await pool.query('SELECT to_regclass($1) IS NOT NULL AS existe', [T.migraciones]);
  if (rows[0].existe) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${T.migraciones} (
      nombre      text PRIMARY KEY,
      aplicada_en timestamptz NOT NULL DEFAULT now()
    )`);
}

async function aplicadas() {
  const { rows } = await pool.query(`SELECT nombre FROM ${T.migraciones} ORDER BY nombre`);
  return rows.map((r) => r.nombre);
}

async function up({ log = console.log } = {}) {
  await asegurarTablaControl();
  const hechas = new Set(await aplicadas());
  const pendientes = listarMigraciones().filter((m) => !hechas.has(m.nombre));
  for (const m of pendientes) {
    const sql = withSchema(fs.readFileSync(m.up, 'utf8'));
    await withTransaction(async (client) => {
      await client.query(sql);
      await client.query(`INSERT INTO ${T.migraciones} (nombre) VALUES ($1)`, [m.nombre]);
    });
    log(`[zyncro] aplicada ${m.nombre} en ${SCHEMA}`);
  }
  if (pendientes.length === 0) log(`[zyncro] ${SCHEMA} al día`);
}

async function down({ log = console.log } = {}) {
  await asegurarTablaControl();
  const ultima = (await aplicadas()).pop();
  if (!ultima) {
    log('[zyncro] no hay migraciones aplicadas');
    return;
  }
  const m = listarMigraciones().find((x) => x.nombre === ultima);
  if (!m || !fs.existsSync(m.down)) throw new Error(`Falta ${ultima}.down.sql`);
  const sql = withSchema(fs.readFileSync(m.down, 'utf8'));
  await withTransaction(async (client) => {
    await client.query(sql);
    await client.query(`DELETE FROM ${T.migraciones} WHERE nombre = $1`, [ultima]);
  });
  log(`[zyncro] revertida ${ultima} en ${SCHEMA}`);
}

async function status() {
  await asegurarTablaControl();
  const hechas = new Set(await aplicadas());
  for (const m of listarMigraciones()) {
    console.log(`${hechas.has(m.nombre) ? '✔' : '·'} ${m.nombre}`);
  }
}

module.exports = { up, down };

if (require.main === module) {
  const cmd = process.argv[2] || 'status';
  const fn = { up, down, status }[cmd];
  if (!fn) {
    console.error('Uso: migrate.js up|down|status');
    process.exit(1);
  }
  fn()
    .then(() => pool.end())
    .catch((err) => {
      console.error(`[zyncro] error en ${cmd}:`, err.message);
      pool.end().finally(() => process.exit(1));
    });
}
