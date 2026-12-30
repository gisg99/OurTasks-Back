/**
 * Seed idempotente del primer Admin de Zyncro (RNF-DATA-01).
 *
 *   ZYNCRO_SEED_ADMIN_EMAIL=... ZYNCRO_SEED_ADMIN_NAME=... \
 *   ZYNCRO_SEED_ADMIN_PASSWORD=... node src/zyncro/scripts/seed-admin.js
 *
 * Si el email ya existe, solo garantiza que sea Admin y esté activo; nunca
 * pisa su contraseña. Las credenciales llegan por entorno, no van en el código.
 */

require('dotenv').config();

const { T, pool } = require('../db');
const { hashPassword, MIN_LENGTH } = require('../services/passwords');

async function seedAdmin({ email, name, password }) {
  const existente = await pool.query(
    `UPDATE ${T.usuarios} SET role = 'admin', is_active = true
      WHERE lower(email) = lower($1)
      RETURNING id, email, name, role`,
    [email],
  );
  if (existente.rowCount > 0) return { creado: false, usuario: existente.rows[0] };

  if (!password || password.length < MIN_LENGTH) {
    throw new Error(`ZYNCRO_SEED_ADMIN_PASSWORD debe tener al menos ${MIN_LENGTH} caracteres`);
  }
  const { rows } = await pool.query(
    `INSERT INTO ${T.usuarios} (email, password_hash, name, role)
     VALUES ($1, $2, $3, 'admin')
     RETURNING id, email, name, role`,
    [email.trim(), await hashPassword(password), name.trim()],
  );
  return { creado: true, usuario: rows[0] };
}

module.exports = { seedAdmin };

if (require.main === module) {
  const email = process.env.ZYNCRO_SEED_ADMIN_EMAIL;
  const name = process.env.ZYNCRO_SEED_ADMIN_NAME;
  const password = process.env.ZYNCRO_SEED_ADMIN_PASSWORD;
  if (!email || !name) {
    console.error('Faltan ZYNCRO_SEED_ADMIN_EMAIL y/o ZYNCRO_SEED_ADMIN_NAME');
    process.exit(1);
  }
  seedAdmin({ email, name, password })
    .then(({ creado, usuario }) => {
      console.log(`[zyncro] admin ${creado ? 'creado' : 'ya existía'}: ${usuario.email} (${usuario.id})`);
      return pool.end();
    })
    .catch((err) => {
      console.error('[zyncro] seed falló:', err.message);
      pool.end().finally(() => process.exit(1));
    });
}
