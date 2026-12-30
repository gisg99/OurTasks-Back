const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, setupSchema, teardownSchema, startApp, createUser, loginAs } = require('./helpers');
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

let keySeq = 0;
/** Clave única de 2–6 letras para cada proyecto de prueba. */
function nextKey() {
  keySeq += 1;
  let n = keySeq;
  let k = '';
  while (n > 0) {
    k = String.fromCharCode(65 + ((n - 1) % 26)) + k;
    n = Math.floor((n - 1) / 26);
  }
  return `P${k}`.padEnd(2, 'X');
}

async function crearProyecto(c, body = {}) {
  const res = await c.post('/projects', { key: nextKey(), name: 'Proyecto', ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.project;
}

/** Inserta una tarea directo en BD (las rutas de tareas llegan en el paso 4). */
async function insertarTarea(projectId, createdBy, { status = 'todo', assignees = [] } = {}) {
  const { rows } = await pool.query(
    `WITH seq AS (UPDATE ${T.proyectos} SET task_seq = task_seq + 1 WHERE id = $1 RETURNING task_seq)
     INSERT INTO ${T.tareas} (project_id, number, title, status, position, created_by, completed_at)
     SELECT $1, seq.task_seq, 'Tarea', $2::${T.proyectos.split('.')[0]}.zyncro_tarea_status, seq.task_seq, $3,
            CASE WHEN $2 = 'done' THEN now() END
       FROM seq RETURNING id`,
    [projectId, status, createdBy],
  );
  for (const u of assignees) {
    await pool.query(
      `INSERT INTO ${T.tarea_asignados} (task_id, user_id, assigned_by) VALUES ($1, $2, $3)`,
      [rows[0].id, u, createdBy],
    );
  }
  return rows[0].id;
}

async function asignados(taskId) {
  const { rows } = await pool.query(`SELECT user_id FROM ${T.tarea_asignados} WHERE task_id = $1`, [taskId]);
  return rows.map((r) => r.user_id);
}

test('D2/RF-PRJ-01: un Miembro crea proyectos, queda como creador y la clave se normaliza', async () => {
  const { user, client: c } = await loginAs(app.url);
  const res = await c.post('/projects', {
    key: 'web',
    name: '  Sitio web  ',
    client_name: '  ACME  ',
    url_production: 'https://acme.mx',
    start_date: '2026-11-01',
    end_date_tentative: '2026-12-15',
    repositories: [
      { label: 'frontend', url: 'https://github.com/acme/web' },
      { label: 'api', url: 'https://gitlab.com/acme/api' },
    ],
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const p = res.body.project;
  assert.equal(p.key, 'WEB');
  assert.equal(p.name, 'Sitio web');
  assert.equal(p.clientName, 'ACME');
  assert.equal(p.status, 'active');
  assert.equal(p.visibility, 'private', 'privado por defecto');
  assert.equal(p.startDate, '2026-11-01');
  assert.equal(p.createdBy.id, user.id);
  assert.deepEqual(p.permissions, { canEdit: true, canArchive: false, canDelete: false });
  assert.deepEqual(
    p.repositories.map((r) => [r.label, r.provider]),
    [['api', 'gitlab'], ['frontend', 'github']],
  );

  const { rows } = await pool.query(`SELECT action FROM ${T.actividad} WHERE project_id = $1 ORDER BY id`, [p.id]);
  assert.deepEqual(rows.map((r) => r.action), ['project.created', 'project.repo_added', 'project.repo_added']);

  const dup = await c.post('/projects', { key: 'Web', name: 'Otro' });
  assert.equal(dup.status, 409);
  assert.ok(dup.body.error.fields.key);
});

test('RF-PRJ-01..05: validaciones por campo', async () => {
  const { client: c } = await loginAs(app.url);
  const res = await c.post('/projects', {
    key: 'W1',
    name: '',
    url_staging: 'http://inseguro.mx',
    client_name: 'x'.repeat(151),
    repositories: [{ label: 'a', url: 'ftp://x' }],
    visibility: 'publico',
  });
  assert.equal(res.status, 400);
  assert.deepEqual(
    Object.keys(res.body.error.fields).sort(),
    ['client_name', 'key', 'name', 'repositories', 'url_staging', 'visibility'],
  );

  const fechas = await c.post('/projects', {
    key: nextKey(),
    name: 'Fechas',
    start_date: '2026-05-10',
    end_date_tentative: '2026-05-01',
  });
  assert.equal(fechas.status, 400);
  assert.ok(fechas.body.error.fields.end_date_tentative);
});

test('CA-04: sin acceso a un proyecto privado responde 404 y no aparece en listados ni autocompletado', async () => {
  const { client: duena } = await loginAs(app.url);
  const { client: ajena } = await loginAs(app.url);
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const p = await crearProyecto(duena, { client_name: 'Cliente Secreto' });

  for (const ref of [p.id, p.key, p.key.toLowerCase()]) {
    const r = await ajena.get(`/projects/${ref}`);
    assert.equal(r.status, 404, ref);
    assert.equal(r.body.error.code, 'not_found');
  }
  assert.equal((await ajena.patch(`/projects/${p.id}`, { name: 'Hackeado' })).status, 404);
  assert.equal((await ajena.put(`/projects/${p.id}/members`, { user_ids: [] })).status, 404);
  assert.equal((await ajena.post(`/projects/${p.id}/repositories`, { label: 'x', url: 'https://x.mx' })).status, 404);
  assert.equal((await ajena.del(`/projects/${p.id}`)).status, 404);

  const lista = await ajena.get('/projects?includeArchived=1');
  assert.ok(!lista.body.items.some((x) => x.id === p.id));
  const clientes = await ajena.get('/projects/client-names?q=secreto');
  assert.deepEqual(clientes.body.items, []);

  assert.equal((await admin.get(`/projects/${p.key}`)).status, 200, 'Admin ve todo');
  assert.deepEqual((await admin.get('/projects/client-names?q=secreto')).body.items, ['Cliente Secreto']);
});

test('CA-05: un proyecto global aparece para todos los usuarios activos; editar es del creador o Admin', async () => {
  const { client: duena } = await loginAs(app.url);
  const { client: otro } = await loginAs(app.url);
  const p = await crearProyecto(duena, { visibility: 'global' });

  assert.ok((await otro.get('/projects')).body.items.some((x) => x.id === p.id));
  const det = await otro.get(`/projects/${p.id}`);
  assert.equal(det.status, 200);
  assert.equal(det.body.project.permissions.canEdit, false);
  assert.equal((await otro.patch(`/projects/${p.id}`, { name: 'Cambio' })).status, 403);
  assert.equal((await otro.put(`/projects/${p.id}/members`, { user_ids: [] })).status, 403);
});

test('RF-PRJ-08 / CA-06: quitar a un miembro lo desasigna de sus tareas abiertas y queda en la bitácora', async () => {
  const { user: duena, client: c } = await loginAs(app.url);
  const b = await createUser();
  const inactivo = await createUser({ active: false });
  const p = await crearProyecto(c);

  assert.equal((await c.put(`/projects/${p.id}/members`, { user_ids: [inactivo.id] })).status, 400);

  const conB = await c.put(`/projects/${p.id}/members`, { user_ids: [b.id] });
  assert.equal(conB.status, 200);
  assert.deepEqual(conB.body.project.members.map((m) => m.id), [b.id]);

  const abierta = await insertarTarea(p.id, duena.id, { status: 'in_progress', assignees: [b.id, duena.id] });
  const hecha = await insertarTarea(p.id, duena.id, { status: 'done', assignees: [b.id] });

  const sinB = await c.put(`/projects/${p.id}/members`, { user_ids: [] });
  assert.equal(sinB.status, 200);
  assert.equal(sinB.body.unassigned, 1);
  assert.deepEqual(await asignados(abierta), [duena.id], 'el creador conserva acceso y asignación');
  assert.deepEqual(await asignados(hecha), [b.id], 'las tareas hechas no se tocan');

  const { rows } = await pool.query(
    `SELECT action, task_id, payload FROM ${T.actividad} WHERE project_id = $1 AND action LIKE '%removed' OR action = 'task.unassigned' AND project_id = $1 ORDER BY id`,
    [p.id],
  );
  assert.deepEqual(rows.map((r) => r.action), ['project.member_removed', 'task.unassigned']);
  assert.equal(rows[1].task_id, abierta);
  assert.equal(rows[1].payload.user_id, b.id);
});

test('Pasar un proyecto global a privado desasigna a quienes pierden el acceso', async () => {
  const { user: duena, client: c } = await loginAs(app.url);
  const ext = await createUser();
  const admin = await createUser({ role: 'admin' });
  const p = await crearProyecto(c, { visibility: 'global' });
  const t = await insertarTarea(p.id, duena.id, { assignees: [ext.id, admin.id] });

  const res = await c.patch(`/projects/${p.id}`, { visibility: 'private' });
  assert.equal(res.status, 200);
  assert.deepEqual(await asignados(t), [admin.id], 'el Admin sigue teniendo acceso');
});

test('Archivar es solo de Admin; los archivados se ocultan por defecto', async () => {
  const { client: duena } = await loginAs(app.url);
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const p = await crearProyecto(duena, { name: 'Para archivar' });

  assert.equal((await duena.patch(`/projects/${p.id}`, { status: 'archived' })).status, 403);
  assert.equal((await duena.patch(`/projects/${p.id}`, { status: 'paused' })).status, 200, 'pausar sí');
  assert.equal((await admin.patch(`/projects/${p.id}`, { status: 'archived' })).status, 200);

  assert.ok(!(await duena.get('/projects')).body.items.some((x) => x.id === p.id));
  assert.ok((await duena.get('/projects?includeArchived=1')).body.items.some((x) => x.id === p.id));
  assert.ok((await duena.get('/projects?status=archived')).body.items.some((x) => x.id === p.id));
  assert.equal((await duena.patch(`/projects/${p.id}`, { status: 'active' })).status, 403, 'des-archivar tampoco');
});

test('PATCH registra antes → después en la bitácora y valida fechas combinadas', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await crearProyecto(c, { start_date: '2026-03-01' });
  assert.equal((await c.patch(`/projects/${p.id}`, { end_date_tentative: '2026-02-01' })).status, 400);

  const res = await c.patch(`/projects/${p.id}`, { name: 'Renombrado', end_date_tentative: '2026-04-30', description: '# Hola' });
  assert.equal(res.status, 200);
  const { rows } = await pool.query(
    `SELECT payload FROM ${T.actividad} WHERE project_id = $1 AND action = 'project.updated'`,
    [p.id],
  );
  assert.deepEqual(rows[0].payload.changes, {
    name: { from: 'Proyecto', to: 'Renombrado' },
    end_date_tentative: { from: null, to: '2026-04-30' },
    description: { changed: true },
  });
});

test('La clave solo cambia mientras no haya tareas; eliminar solo Admin y solo sin tareas', async () => {
  const { user: duena, client: c } = await loginAs(app.url);
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const p = await crearProyecto(c);
  const nueva = nextKey();
  assert.equal((await c.patch(`/projects/${p.id}`, { key: nueva })).status, 200);

  await insertarTarea(p.id, duena.id);
  const bloqueada = await c.patch(`/projects/${p.id}`, { key: nextKey() });
  assert.equal(bloqueada.status, 409);
  assert.ok(bloqueada.body.error.fields.key);

  assert.equal((await c.del(`/projects/${p.id}`)).status, 403);
  assert.equal((await admin.del(`/projects/${p.id}`)).status, 409);

  const vacio = await crearProyecto(c);
  assert.equal((await admin.del(`/projects/${vacio.id}`)).status, 204);
  assert.equal((await admin.get(`/projects/${vacio.id}`)).status, 404);
});

test('RF-PRJ-03: agregar y quitar repositorios', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await crearProyecto(c);
  const add = await c.post(`/projects/${p.id}/repositories`, { label: 'web', url: 'https://bitbucket.org/acme/web' });
  assert.equal(add.status, 201);
  const repo = add.body.project.repositories[0];
  assert.equal(repo.provider, 'bitbucket');

  const dup = await c.post(`/projects/${p.id}/repositories`, { label: 'otra', url: 'https://bitbucket.org/acme/web' });
  assert.equal(dup.status, 409);
  assert.ok(dup.body.error.fields.url);

  assert.equal((await c.del(`/projects/${p.id}/repositories/00000000-0000-0000-0000-000000000000`)).status, 404);
  const del = await c.del(`/projects/${p.id}/repositories/${repo.id}`);
  assert.equal(del.status, 200);
  assert.deepEqual(del.body.project.repositories, []);
});

test('RF-PRJ-11: filtros por cliente (sin mayúsculas), "mis proyectos" y avance', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const { client: otra } = await loginAs(app.url);
  const mio = await crearProyecto(c, { client_name: 'Tacos El Güero' });
  const global = await crearProyecto(otra, { client_name: 'TACOS el güero', visibility: 'global' });
  const ajenoConTarea = await crearProyecto(otra, { visibility: 'global' });
  await insertarTarea(ajenoConTarea.id, yo.id, { assignees: [yo.id] });

  await insertarTarea(mio.id, yo.id, { status: 'done' });
  await insertarTarea(mio.id, yo.id, { status: 'todo' });
  await insertarTarea(mio.id, yo.id, { status: 'done' });

  const porCliente = await c.get('/projects?client=tacos%20EL');
  assert.deepEqual(porCliente.body.items.map((x) => x.id).sort(), [mio.id, global.id].sort());

  const item = porCliente.body.items.find((x) => x.id === mio.id);
  assert.deepEqual(item.stats, { total: 3, done: 2, progress: 67 });

  const mine = await c.get('/projects?mine=1');
  const ids = mine.body.items.map((x) => x.id);
  assert.ok(ids.includes(mio.id));
  assert.ok(ids.includes(ajenoConTarea.id), 'incluye proyectos donde tengo tareas asignadas');
  assert.ok(!ids.includes(global.id));

  const nombres = await c.get('/projects/client-names?q=tacos');
  assert.equal(nombres.body.items.length, 1, 'distintos sin importar mayúsculas');
});

test('Color del proyecto: se normaliza, se valida, se edita y se puede quitar', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await crearProyecto(c, { color: '#C9A5F7' });
  assert.equal(p.color, '#c9a5f7');

  const corto = await c.patch(`/projects/${p.id}`, { color: 'f80' });
  assert.equal(corto.status, 200, JSON.stringify(corto.body));
  assert.equal(corto.body.project.color, '#ff8800');

  const malo = await c.patch(`/projects/${p.id}`, { color: 'rojo' });
  assert.equal(malo.status, 400);
  assert.ok(malo.body.error.fields.color);

  const lista = await c.get('/projects');
  assert.equal(lista.body.items.find((x) => x.id === p.id).color, '#ff8800');

  const quitar = await c.patch(`/projects/${p.id}`, { color: null });
  assert.equal(quitar.body.project.color, null);

  const sinColor = await crearProyecto(c);
  assert.equal(sinColor.color, null);
});
