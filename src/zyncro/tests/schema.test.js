const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { SCHEMA, pool, setupSchema, teardownSchema } = require('./helpers');
const { T } = require('../db');
const migrate = require('../scripts/migrate');
const { seedAdmin } = require('../scripts/seed-admin');

before(setupSchema);
after(teardownSchema);

async function crearUsuario(overrides = {}) {
  const { rows } = await pool.query(
    `INSERT INTO ${T.usuarios} (email, name, github_username)
     VALUES ($1, $2, $3) RETURNING id`,
    [overrides.email || `u${Math.random()}@x.mx`, overrides.name || 'Usuario', overrides.github ?? null],
  );
  return rows[0].id;
}

async function crearProyecto(userId, key) {
  const { rows } = await pool.query(
    `INSERT INTO ${T.proyectos} (key, name, created_by) VALUES ($1, 'Proyecto', $2) RETURNING id`,
    [key, userId],
  );
  return rows[0].id;
}

test('crea las 11 tablas de la sección 4 dentro del esquema de prueba', async () => {
  const { rows } = await pool.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = $1 AND table_name LIKE 'zyncro\\_%' ORDER BY 1`,
    [SCHEMA],
  );
  const tablas = rows.map((r) => r.table_name);
  for (const t of [
    'zyncro_usuarios', 'zyncro_sesiones', 'zyncro_tokens_auth', 'zyncro_proyectos',
    'zyncro_proyecto_miembros', 'zyncro_proyecto_repositorios', 'zyncro_tareas',
    'zyncro_tarea_asignados', 'zyncro_comentarios', 'zyncro_adjuntos', 'zyncro_actividad',
  ]) {
    assert.ok(tablas.includes(t), `falta ${t}`);
  }
});

test('email y github_username son únicos sin distinguir mayúsculas', async () => {
  await crearUsuario({ email: 'Ana@Empresa.mx', github: 'ana-dev' });
  await assert.rejects(crearUsuario({ email: 'ana@empresa.MX' }), /zyncro_usuarios_email_uq/);
  await assert.rejects(crearUsuario({ github: 'ANA-DEV' }), /zyncro_usuarios_github_uq/);
});

test('CA-03: rechaza usuarios de GitHub con formato inválido', async () => {
  for (const malo of ['-juan', 'juan-', 'juan--perez', 'a'.repeat(40), 'juan_perez']) {
    await assert.rejects(crearUsuario({ github: malo }), /zyncro_usuarios_github_fmt/, malo);
  }
  await crearUsuario({ github: 'juan-perez-2' });
  await crearUsuario({ github: 'b'.repeat(39) });
});

test('proyecto: clave 2–6 mayúsculas, URLs https y fin >= inicio', async () => {
  const u = await crearUsuario();
  await assert.rejects(crearProyecto(u, 'web'), /zyncro_proyectos_key_fmt/);
  await assert.rejects(crearProyecto(u, 'ABCDEFG'), /zyncro_proyectos_key_fmt/);
  const p = await crearProyecto(u, 'WEB');
  await assert.rejects(crearProyecto(u, 'WEB'), /zyncro_proyectos_key_uq/);
  await assert.rejects(
    pool.query(`UPDATE ${T.proyectos} SET url_production = 'http://x.mx' WHERE id = $1`, [p]),
    /url_prod_https/,
  );
  await assert.rejects(
    pool.query(
      `UPDATE ${T.proyectos} SET start_date = '2026-05-01', end_date_tentative = '2026-04-01' WHERE id = $1`,
      [p],
    ),
    /zyncro_proyectos_fechas/,
  );
  await assert.rejects(
    pool.query(`UPDATE ${T.proyectos} SET client_name = ' ACME' WHERE id = $1`, [p]),
    /zyncro_proyectos_client_fmt/,
  );
});

test('tarea: completed_at existe si y solo si el estatus es done', async () => {
  const u = await crearUsuario();
  const p = await crearProyecto(u, 'TSK');
  const insertar = (status, completedAt) =>
    pool.query(
      `INSERT INTO ${T.tareas} (project_id, number, title, status, position, created_by, completed_at)
       VALUES ($1, (SELECT coalesce(max(number), 0) + 1 FROM ${T.tareas} WHERE project_id = $1),
               'T', $2, 1, $3, $4)`,
      [p, status, u, completedAt],
    );
  await assert.rejects(insertar('done', null), /zyncro_tareas_completed/);
  await assert.rejects(insertar('todo', new Date()), /zyncro_tareas_completed/);
  await insertar('done', new Date());
});

test('comentarios y adjuntos exigen exactamente uno de project_id / task_id', async () => {
  const u = await crearUsuario();
  const p = await crearProyecto(u, 'CMT');
  const { rows } = await pool.query(
    `INSERT INTO ${T.tareas} (project_id, number, title, position, created_by)
     VALUES ($1, 1, 'T', 1, $2) RETURNING id`,
    [p, u],
  );
  const t = rows[0].id;
  const comentar = (projectId, taskId) =>
    pool.query(
      `INSERT INTO ${T.comentarios} (project_id, task_id, author_id, body) VALUES ($1, $2, $3, 'hola')`,
      [projectId, taskId, u],
    );
  await assert.rejects(comentar(null, null), /zyncro_comentarios_destino/);
  await assert.rejects(comentar(p, t), /zyncro_comentarios_destino/);
  await comentar(p, null);
  await comentar(null, t);

  await assert.rejects(
    pool.query(
      `INSERT INTO ${T.adjuntos} (project_id, task_id, uploaded_by, original_name, storage_key, mime_type, size_bytes)
       VALUES ($1, $2, $3, 'a.pdf', 'k1', 'application/pdf', 10)`,
      [p, t, u],
    ),
    /zyncro_adjuntos_destino/,
  );
});

test('la bitácora no admite UPDATE', async () => {
  const u = await crearUsuario();
  const p = await crearProyecto(u, 'ACT');
  const { rows } = await pool.query(
    `INSERT INTO ${T.actividad} (project_id, actor_id, action) VALUES ($1, $2, 'project.created') RETURNING id`,
    [p, u],
  );
  await assert.rejects(
    pool.query(`UPDATE ${T.actividad} SET action = 'x' WHERE id = $1`, [rows[0].id]),
    /solo inserción/,
  );
});

test('seed de admin es idempotente y no pisa la contraseña', async () => {
  const datos = { email: 'Admin@Zyncro.mx', name: 'Admin', password: 'unaClaveLarga123' };
  const primero = await seedAdmin(datos);
  assert.equal(primero.creado, true);
  const { rows: [antes] } = await pool.query(
    `SELECT password_hash FROM ${T.usuarios} WHERE id = $1`, [primero.usuario.id],
  );

  await pool.query(`UPDATE ${T.usuarios} SET role = 'member', is_active = false WHERE id = $1`, [primero.usuario.id]);
  const segundo = await seedAdmin({ ...datos, email: 'admin@zyncro.mx', password: 'otraClaveDistinta' });
  assert.equal(segundo.creado, false);
  const { rows: [despues] } = await pool.query(
    `SELECT role, is_active, password_hash FROM ${T.usuarios} WHERE id = $1`, [primero.usuario.id],
  );
  assert.equal(despues.role, 'admin');
  assert.equal(despues.is_active, true);
  assert.equal(despues.password_hash, antes.password_hash);

  await assert.rejects(seedAdmin({ email: 'nuevo@zyncro.mx', name: 'Nuevo', password: 'corta' }), /al menos 10/);
});

test('RNF-DATA-01: las migraciones son reversibles (down + up)', async () => {
  const { rows: aplicadas } = await pool.query(`SELECT count(*)::int AS n FROM ${T.migraciones}`);
  for (let i = 0; i < aplicadas[0].n; i += 1) await migrate.down({ log: () => {} });
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM information_schema.tables
      WHERE table_schema = $1 AND table_name <> 'zyncro_migraciones'`,
    [SCHEMA],
  );
  assert.equal(rows[0].n, 0);
  await migrate.up({ log: () => {} });
  const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM ${T.usuarios}`);
  assert.equal(n, 0);
});
