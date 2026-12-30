const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, setupSchema, teardownSchema, startApp, client, createUser, loginAs } = require('./helpers');
const { T } = require('../db');

let app;

before(async () => {
  await setupSchema();
  app = await startApp();
});

after(async () => {
  await app.close();
  await teardownSchema();
});

const isoHaceAnios = (anios, dias = 0) => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - anios);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
};

test('RF-USR-01: perfil propio con validaciones de nombre y fecha de nacimiento', async () => {
  const { client: c } = await loginAs(app.url);

  const ok = await c.patch('/me', { name: '  Ana López  ', birth_date: '1990-05-17' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.name, 'Ana López');
  assert.equal(ok.body.user.birthDate, '1990-05-17');

  const malos = await c.patch('/me', { name: 'A', birth_date: isoHaceAnios(0, 2) });
  assert.equal(malos.status, 400);
  assert.ok(malos.body.error.fields.name);
  assert.ok(malos.body.error.fields.birth_date);

  const menor = await c.patch('/me', { birth_date: isoHaceAnios(16, 1) });
  assert.equal(menor.status, 400);
  assert.match(menor.body.error.fields.birth_date, /16/);
  assert.equal((await c.patch('/me', { birth_date: isoHaceAnios(16) })).status, 200, 'justo 16 años sí');

  assert.equal((await c.patch('/me', { birth_date: '2001-02-30' })).status, 400);
  assert.equal((await c.patch('/me', { birth_date: null })).body.user.birthDate, null, 'es opcional');

  const sinEmail = await c.patch('/me', { email: 'otro@zyncro.test' });
  assert.equal(sinEmail.status, 200);
  assert.notEqual(sinEmail.body.user.email, 'otro@zyncro.test', 'el email no se edita desde /me');
});

test('CA-03: usuario de GitHub con formato inválido o duplicado se rechaza con error por campo', async () => {
  const { client: a } = await loginAs(app.url);
  const { client: b } = await loginAs(app.url);

  for (const malo of ['-juan', 'juan--perez', 'juan-', 'x'.repeat(40), 'juan perez']) {
    const res = await a.patch('/me', { github_username: malo });
    assert.equal(res.status, 400, malo);
    assert.ok(res.body.error.fields.github_username, malo);
  }

  const ok = await a.patch('/me', { github_username: 'Juan-Perez' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.githubUrl, 'https://github.com/Juan-Perez');

  const dup = await b.patch('/me', { github_username: 'juan-perez' });
  assert.equal(dup.status, 409);
  assert.ok(dup.body.error.fields.github_username);
});

test('RF-USR-04: Admin busca y filtra; un Miembro solo ve la lista básica de activos', async () => {
  const { client: admin } = await loginAs(app.url, { role: 'admin', name: 'Admin Lista' });
  await createUser({ name: 'Zacarías Buscable', email: 'zacarias@zyncro.test' });
  await createUser({ name: 'Inactivo Buscable', active: false });
  await createUser({ name: 'Pendiente Buscable', password: null });

  const porNombre = await admin.get('/users?q=buscable');
  assert.equal(porNombre.status, 200);
  assert.equal(porNombre.body.total, 3);
  assert.ok('email' in porNombre.body.items[0]);

  const porEmail = await admin.get('/users?q=zacarias@');
  assert.equal(porEmail.body.total, 1);

  assert.equal((await admin.get('/users?q=buscable&status=inactive')).body.total, 1);
  assert.equal((await admin.get('/users?q=buscable&status=pending')).body.total, 1);
  assert.equal((await admin.get('/users?role=admin')).body.items.every((u) => u.role === 'admin'), true);
  assert.equal((await admin.get('/users?q=%25')).body.total, 0, 'los comodines se escapan');

  const pag = await admin.get('/users?pageSize=1&page=2');
  assert.equal(pag.body.items.length, 1);
  assert.equal(pag.body.page, 2);

  const { client: miembro } = await loginAs(app.url);
  const basica = await miembro.get('/users?q=buscable');
  assert.equal(basica.status, 200);
  assert.equal(basica.body.total, 1, 'solo usuarios activos');
  assert.equal(basica.body.items[0].email, undefined);
  assert.equal(basica.body.items[0].birthDate, undefined);
});

test('Solo Admin invita, genera links y edita usuarios', async () => {
  const { user, client: miembro } = await loginAs(app.url);
  assert.equal((await miembro.post('/users/invite', { email: 'x@zyncro.test', name: 'Equis' })).status, 403);
  assert.equal((await miembro.post(`/users/${user.id}/reset-link`)).status, 403);
  assert.equal((await miembro.patch(`/users/${user.id}`, { role: 'admin' })).status, 403);
});

test('RF-AUTH-07: invitar valida datos y no duplica emails', async () => {
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const malo = await admin.post('/users/invite', { email: 'no-es-email', name: 'X', role: 'jefe' });
  assert.equal(malo.status, 400);
  assert.deepEqual(Object.keys(malo.body.error.fields).sort(), ['email', 'name', 'role']);

  assert.equal((await admin.post('/users/invite', { email: 'Dup@zyncro.test', name: 'Dup' })).status, 201);
  const dup = await admin.post('/users/invite', { email: 'dup@ZYNCRO.test', name: 'Dup 2' });
  assert.equal(dup.status, 409);
  assert.ok(dup.body.error.fields.email);

  const adm = await admin.post('/users/invite', { email: 'otroadmin@zyncro.test', name: 'Otro', role: 'admin' });
  assert.equal(adm.body.user.role, 'admin');
});

test('RF-USR-05: desactivar corta sus sesiones, impide entrar y conserva sus datos', async () => {
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const { user, client: victima } = await loginAs(app.url);

  const res = await admin.patch(`/users/${user.id}`, { is_active: false });
  assert.equal(res.status, 200);
  assert.equal(res.body.user.isActive, false);
  assert.equal((await victima.get('/me')).status, 401);
  assert.equal((await client(app.url).post('/auth/login', { email: user.email, password: user.password })).status, 401);
  assert.equal((await admin.post(`/users/${user.id}/reset-link`)).status, 409);

  const { rowCount } = await pool.query(`SELECT 1 FROM ${T.usuarios} WHERE id = $1`, [user.id]);
  assert.equal(rowCount, 1, 'soft delete');

  await admin.patch(`/users/${user.id}`, { is_active: true });
  assert.equal((await client(app.url).post('/auth/login', { email: user.email, password: user.password })).status, 200);
});

test('RF-USR-06: no se puede quitar ni desactivar al último Admin', async () => {
  await pool.query(`UPDATE ${T.usuarios} SET is_active = false WHERE role = 'admin'`);
  const { user: admin, client: c } = await loginAs(app.url, { role: 'admin' });

  const degradar = await c.patch(`/users/${admin.id}`, { role: 'member' });
  assert.equal(degradar.status, 409);
  assert.ok(degradar.body.error.fields.role);
  const desactivar = await c.patch(`/users/${admin.id}`, { is_active: false });
  assert.equal(desactivar.status, 409);
  assert.ok(desactivar.body.error.fields.is_active);

  const otro = await createUser();
  assert.equal((await c.patch(`/users/${otro.id}`, { role: 'admin' })).status, 200);
  assert.equal((await c.patch(`/users/${admin.id}`, { role: 'member' })).status, 200, 'con otro Admin sí');
});

test('PATCH /users/:id: 404 para ids inexistentes o mal formados; email único', async () => {
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  assert.equal((await admin.patch('/users/no-es-uuid', { name: 'Xx' })).status, 404);
  assert.equal((await admin.patch('/users/00000000-0000-0000-0000-000000000000', { name: 'Xx' })).status, 404);

  const a = await createUser();
  const b = await createUser();
  const dup = await admin.patch(`/users/${b.id}`, { email: a.email.toUpperCase() });
  assert.equal(dup.status, 409);
  assert.ok(dup.body.error.fields.email);
});

test('ruta inexistente con sesión responde 404', async () => {
  const { client: c } = await loginAs(app.url);
  const res = await c.get('/no-existe');
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: { code: 'not_found', message: 'Ruta no encontrada' } });
});

// La foto de perfil ahora es la cara del personaje de la Oficina Virtual
// (tabla mundo_avatar), que el front dibuja; ya no hay avatar_url/avatar_config.
