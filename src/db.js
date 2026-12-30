/**
 * Pool de Postgres propio de este backend (ambiente independiente).
 *
 * El módulo src/zyncro/db.js hace `require('../db')` y toma de aquí el pool.
 * Lee la conexión del entorno (.env):
 *   DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, DB_SSL
 *
 * Alternativamente, si defines DATABASE_URL (p. ej. la cadena de Supabase),
 * se usa esa y se ignoran las DB_* individuales. Supabase exige SSL, así que
 * con DATABASE_URL el SSL se activa salvo que pongas DB_SSL=false.
 */

const { Pool } = require('pg');

function buildPool() {
  if (process.env.DATABASE_URL) {
    return new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });
  }
  return new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 5432,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
}

const pool = buildPool();

pool.on('error', (err) => {
  console.error('Unexpected PG pool error', err);
});

const query = (text, params) => pool.query(text, params);

module.exports = { pool, query };
