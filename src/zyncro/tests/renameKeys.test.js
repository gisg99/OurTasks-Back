const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, setupSchema, teardownSchema, startApp, loginAs } = require('./helpers');
const { T } = require('../db');
const { renameKeys } = require('../scripts/rename-keys');

let app;

before(async () => {
  await setupSchema();
  app = await startApp();
});

after(async () => {
  await app.close();
  await teardownSchema();
});

const claves = async () => (await pool.query(`SELECT key FROM ${T.proyectos} ORDER BY key`)).rows.map((r) => r.key);

test('cambia claves de proyectos con tareas, admite intercambios y deja bitácora; todo o nada', async () => {
  const { user, client: c } = await loginAs(app.url, { role: 'admin' });
  for (const key of ['UNO', 'DOS', 'TRES']) {
    assert.equal((await c.post('/projects', { key, name: `Proyecto ${key}` })).status, 201);
  }
  const { body: { task } } = await c.post('/projects/UNO/tasks', { title: 'Con número' });
  assert.equal(task.ref, 'UNO-1');
  // Por la API sigue prohibido con tareas.
  assert.equal((await c.patch('/projects/UNO', { key: 'OTRA' })).status, 409);

  // Simulacro: valida y no toca nada.
  const plan = await renameKeys(['uno=nueva', 'DOS=TRES', 'TRES=DOS']);
  assert.deepEqual(plan.map((p) => `${p.from}>${p.to}`), ['UNO>NUEVA', 'DOS>TRES', 'TRES>DOS']);
  assert.equal(plan[0].tasks, 1);
  assert.deepEqual(await claves(), ['DOS', 'TRES', 'UNO']);

  // Errores: no cambian nada (ni lo válido del mismo lote).
  await assert.rejects(renameKeys(['UNO=DOS'], { actorId: user.id, apply: true }), /ya la usa/);
  await assert.rejects(renameKeys(['UNO=OK', 'NOPE=XX'], { actorId: user.id, apply: true }), /No existe/);
  await assert.rejects(renameKeys(['UNO=A1']), /inválida/);
  await assert.rejects(renameKeys(['UNO=AA', 'DOS=AA']), /dos veces/);
  assert.deepEqual(await claves(), ['DOS', 'TRES', 'UNO']);

  await renameKeys(['uno=nueva', 'DOS=TRES', 'TRES=DOS'], { actorId: user.id, apply: true });
  assert.deepEqual(await claves(), ['DOS', 'NUEVA', 'TRES']);
  assert.equal((await c.get('/projects/DOS')).body.project.name, 'Proyecto TRES');
  assert.equal((await c.get('/tasks/NUEVA-1')).body.task.title, 'Con número');
  assert.equal((await c.get('/tasks/UNO-1')).status, 404);
  const acts = await c.get('/projects/NUEVA/activity');
  assert.deepEqual(acts.body.items[0].payload.changes.key, { from: 'UNO', to: 'NUEVA' });
});
