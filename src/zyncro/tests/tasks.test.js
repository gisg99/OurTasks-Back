const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, setupSchema, teardownSchema, startApp, createUser, loginAs } = require('./helpers');
const { T } = require('../db');
const { purgeDeletedTasks } = require('../jobs');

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
function nextKey() {
  keySeq += 1;
  let n = keySeq;
  let k = '';
  while (n > 0) {
    k = String.fromCharCode(65 + ((n - 1) % 26)) + k;
    n = Math.floor((n - 1) / 26);
  }
  return `T${k}`;
}

async function proyecto(c, body = {}) {
  const res = await c.post('/projects', { key: nextKey(), name: 'Proyecto', ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.project;
}

async function tarea(c, projectId, body = {}) {
  const res = await c.post(`/projects/${projectId}/tasks`, { title: 'Tarea', ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.task;
}

async function columna(c, projectId, status) {
  const res = await c.get(`/projects/${projectId}/tasks?all=1&status=${status}`);
  return res.body.items.map((x) => x.title);
}

async function acciones(taskId) {
  const { rows } = await pool.query(`SELECT action, payload FROM ${T.actividad} WHERE task_id = $1 ORDER BY id`, [taskId]);
  return rows;
}

test('RF-TSK-01..06: crear con número secuencial, defaults y búsqueda por referencia', async () => {
  const { user, client: c } = await loginAs(app.url);
  const p = await proyecto(c, { key: 'WEB' });
  const t1 = await tarea(c, p.id, { title: 'Primera', due_date: '2026-12-01', start_date: '2026-11-20' });
  const t2 = await tarea(c, p.id, { title: 'Segunda', priority: 'urgent', assignee_ids: [user.id] });

  assert.equal(t1.ref, 'WEB-1');
  assert.equal(t2.ref, 'WEB-2');
  assert.equal(t1.status, 'todo');
  assert.equal(t1.priority, 'medium');
  assert.equal(t1.dueDate, '2026-12-01');
  assert.equal(t1.createdBy, user.id);
  assert.ok(Number(t2.position) > Number(t1.position), 'se agrega al final de la columna');
  assert.deepEqual(t2.assignees.map((a) => a.id), [user.id]);

  const porRef = await c.get('/tasks/web-2');
  assert.equal(porRef.status, 200);
  assert.equal(porRef.body.task.id, t2.id);
  assert.equal(porRef.body.task.createdBy.id, user.id);
  assert.deepEqual(porRef.body.task.permissions, { canDelete: true });

  assert.deepEqual((await acciones(t2.id)).map((a) => a.action), ['task.created', 'task.assigned']);

  const malo = await c.post(`/projects/${p.id}/tasks`, {
    title: '  ',
    priority: 'altisima',
    start_date: '2026-05-10',
    due_date: '2026-05-01',
  });
  assert.equal(malo.status, 400);
  assert.deepEqual(Object.keys(malo.body.error.fields).sort(), ['priority', 'title']);
  const fechas = await c.post(`/projects/${p.id}/tasks`, { title: 'X', start_date: '2026-05-10', due_date: '2026-05-01' });
  assert.equal(fechas.status, 400);
  assert.ok(fechas.body.error.fields.due_date);
});

test('CA-07: tareas creadas en paralelo reciben números distintos y consecutivos', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, i) => c.post(`/projects/${p.id}/tasks`, { title: `Paralela ${i}` })),
  );
  assert.ok(results.every((r) => r.status === 201));
  const numeros = results.map((r) => r.body.task.number).sort((a, b) => a - b);
  assert.deepEqual(numeros, Array.from({ length: 12 }, (_, i) => i + 1));
});

test('RF-TSK-01: el número nunca se reutiliza aunque se borre la tarea', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  const t1 = await tarea(c, p.id);
  assert.equal((await c.del(`/tasks/${t1.id}`)).status, 204);
  const t2 = await tarea(c, p.id);
  assert.equal(t2.number, 2);
});

test('CA-09 / RF-TSK-08: pasar a Hecho guarda completed_at y registra estatus anterior y nuevo', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  const t = await tarea(c, p.id, { status: 'in_progress' });

  const hecha = await c.patch(`/tasks/${t.id}`, { status: 'done' });
  assert.equal(hecha.status, 200);
  assert.ok(hecha.body.task.completedAt);
  const log = (await acciones(t.id)).find((a) => a.action === 'task.status_changed');
  assert.deepEqual(
    { from: log.payload.from, to: log.payload.to },
    { from: 'in_progress', to: 'done' },
  );

  const reabierta = await c.patch(`/tasks/${t.id}`, { status: 'todo' });
  assert.equal(reabierta.body.task.completedAt, null);

  const cambio = await c.patch(`/tasks/${t.id}`, { due_date: '2026-12-24', title: 'Renombrada' });
  assert.equal(cambio.status, 200);
  const upd = (await acciones(t.id)).filter((a) => a.action === 'task.updated').pop();
  assert.deepEqual(upd.payload.changes, {
    title: { from: 'Tarea', to: 'Renombrada' },
    due_date: { from: null, to: '2026-12-24' },
  });
});

test('CA-08 / RF-TSK-07: mover entre vecinos persiste estatus y orden', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  const a = await tarea(c, p.id, { title: 'A' });
  const b = await tarea(c, p.id, { title: 'B' });
  const cc = await tarea(c, p.id, { title: 'C' });
  const d = await tarea(c, p.id, { title: 'D', status: 'in_progress' });

  // C entre A y B
  let res = await c.patch(`/tasks/${cc.id}/move`, { status: 'todo', beforeId: a.id, afterId: b.id });
  assert.equal(res.status, 200);
  assert.deepEqual(await columna(c, p.id, 'todo'), ['A', 'C', 'B']);

  // Varias veces en el mismo hueco: la posición fraccional no colisiona.
  for (let i = 0; i < 30; i += 1) {
    const x = await tarea(c, p.id, { title: `X${i}` });
    res = await c.patch(`/tasks/${x.id}/move`, { status: 'todo', beforeId: a.id, afterId: cc.id });
    assert.equal(res.status, 200);
  }
  const todo = await columna(c, p.id, 'todo');
  assert.equal(todo[0], 'A');
  assert.equal(todo[todo.length - 2], 'C');
  assert.equal(todo[todo.length - 1], 'B');

  // A al inicio de "En progreso" (antes de D) y luego a Hecho al final.
  res = await c.patch(`/tasks/${a.id}/move`, { status: 'in_progress', afterId: d.id });
  assert.equal(res.body.task.status, 'in_progress');
  assert.deepEqual(await columna(c, p.id, 'in_progress'), ['A', 'D']);
  res = await c.patch(`/tasks/${b.id}/move`, { status: 'done' });
  assert.ok(res.body.task.completedAt, 'mover a Hecho también completa');

  // Un vecino de otra columna se rechaza.
  const malo = await c.patch(`/tasks/${cc.id}/move`, { status: 'todo', beforeId: d.id });
  assert.equal(malo.status, 400);
  assert.ok(malo.body.error.fields.beforeId);
});

test('CA-05/CA-06: solo se asigna a usuarios con acceso; en global, a cualquiera activo', async () => {
  const { user: duena, client: c } = await loginAs(app.url);
  const miembro = await createUser();
  const ajeno = await createUser();
  const inactivo = await createUser({ active: false });

  const priv = await proyecto(c, { member_ids: [miembro.id] });
  const t = await tarea(c, priv.id);
  const rechazo = await c.put(`/tasks/${t.id}/assignees`, { user_ids: [ajeno.id] });
  assert.equal(rechazo.status, 400);
  assert.ok(rechazo.body.error.fields.assignee_ids);
  assert.equal((await c.put(`/tasks/${t.id}/assignees`, { user_ids: [inactivo.id] })).status, 400);

  const ok = await c.put(`/tasks/${t.id}/assignees`, { user_ids: [miembro.id, duena.id] });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.task.assignees.length, 2);
  await c.put(`/tasks/${t.id}/assignees`, { user_ids: [duena.id] });
  const acts = (await acciones(t.id)).map((a) => a.action);
  assert.deepEqual(acts.slice(-3), ['task.assigned', 'task.assigned', 'task.unassigned']);

  const people = await c.get(`/projects/${priv.id}/people`);
  const ids = people.body.items.map((u) => u.id);
  assert.ok(ids.includes(miembro.id) && ids.includes(duena.id) && !ids.includes(ajeno.id));

  const glob = await proyecto(c, { visibility: 'global' });
  const tg = await tarea(c, glob.id, { assignee_ids: [ajeno.id] });
  assert.deepEqual(tg.assignees.map((a) => a.id), [ajeno.id]);
});

test('CA-04: sin acceso, todas las rutas de tareas responden 404 y la búsqueda no las muestra', async () => {
  const { client: duena } = await loginAs(app.url);
  const { client: ajena } = await loginAs(app.url);
  const p = await proyecto(duena, { name: 'Ultrasecreto' });
  const t = await tarea(duena, p.id, { title: 'Plan confidencial' });

  for (const [method, path, body] of [
    ['get', `/projects/${p.id}/tasks`],
    ['post', `/projects/${p.id}/tasks`, { title: 'x' }],
    ['get', `/tasks/${t.id}`],
    ['get', `/tasks/${t.ref}`],
    ['patch', `/tasks/${t.id}`, { title: 'x' }],
    ['patch', `/tasks/${t.id}/move`, { status: 'done' }],
    ['put', `/tasks/${t.id}/assignees`, { user_ids: [] }],
    ['del', `/tasks/${t.id}`],
    ['get', `/projects/${p.id}/people`],
  ]) {
    const res = await ajena[method](path, body);
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  const busq = await ajena.get('/search?q=confidencial');
  assert.deepEqual(busq.body.tasks, []);
  assert.deepEqual((await ajena.get(`/search?q=${t.ref}`)).body.tasks, []);
  assert.deepEqual((await ajena.get('/search?q=ultrasecreto')).body.projects, []);

  const propia = await duena.get(`/search?q=${t.ref.toLowerCase()}`);
  assert.equal(propia.body.tasks[0].id, t.id);
  assert.equal((await duena.get('/search?q=ultrasec')).body.projects[0].id, p.id);
});

test('RF-TSK-09: borrado lógico por creador o Admin; el Admin restaura dentro de 30 días', async () => {
  const { user: duena, client: c } = await loginAs(app.url);
  const { client: otro } = await loginAs(app.url);
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const p = await proyecto(c, { visibility: 'global' });
  const t = await tarea(c, p.id, { title: 'Borrable' });

  const ajena = await otro.get(`/tasks/${t.id}`);
  assert.equal(ajena.body.task.permissions.canDelete, false);
  assert.equal((await otro.del(`/tasks/${t.id}`)).status, 403);
  assert.equal((await c.del(`/tasks/${t.id}`)).status, 204);
  assert.equal((await c.get(`/tasks/${t.id}`)).status, 404);
  assert.ok(!(await columna(c, p.id, 'todo')).includes('Borrable'));

  assert.equal((await c.get(`/projects/${p.id}/tasks/deleted`)).status, 403);
  assert.equal((await c.post(`/tasks/${t.id}/restore`)).status, 404);
  const papelera = await admin.get(`/projects/${p.id}/tasks/deleted`);
  assert.deepEqual(papelera.body.items.map((x) => x.id), [t.id]);

  const restaurada = await admin.post(`/tasks/${t.id}/restore`);
  assert.equal(restaurada.status, 200);
  assert.equal(restaurada.body.task.deletedAt, null);
  assert.deepEqual((await acciones(t.id)).map((a) => a.action).slice(-2), ['task.deleted', 'task.restored']);

  // Más de 30 días: ya no se restaura y la purga la elimina.
  const vieja = await tarea(c, p.id, { title: 'Vieja' });
  await c.del(`/tasks/${vieja.id}`);
  await pool.query(`UPDATE ${T.tareas} SET deleted_at = now() - interval '31 days' WHERE id = $1`, [vieja.id]);
  assert.equal((await admin.post(`/tasks/${vieja.id}/restore`)).status, 409);
  assert.ok((await purgeDeletedTasks()) >= 1);
  const { rowCount } = await pool.query(`SELECT 1 FROM ${T.tareas} WHERE id = $1`, [vieja.id]);
  assert.equal(rowCount, 0);
  void duena;
});

test('RF-VIEW-02: lista con filtros, orden y paginación', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  await tarea(c, p.id, { title: 'Vencida mía', due_date: '2026-01-10', priority: 'low', assignee_ids: [yo.id] });
  await tarea(c, p.id, { title: 'Urgente', priority: 'urgent', status: 'in_review' });
  await tarea(c, p.id, { title: 'Hecha vieja', due_date: '2026-01-01', status: 'done' });
  await tarea(c, p.id, { title: 'Futura', due_date: '2027-01-01', priority: 'high', status: 'blocked' });

  const today = '2026-06-01';
  const vencidas = await c.get(`/projects/${p.id}/tasks?overdue=1&today=${today}`);
  assert.deepEqual(vencidas.body.items.map((x) => x.title), ['Vencida mía'], 'las hechas no cuentan como vencidas');
  assert.equal(vencidas.body.items[0].overdue, true);

  assert.deepEqual((await c.get(`/projects/${p.id}/tasks?assignee=me`)).body.items.map((x) => x.title), ['Vencida mía']);
  assert.equal((await c.get(`/projects/${p.id}/tasks?assignee=none`)).body.total, 3);
  assert.equal((await c.get(`/projects/${p.id}/tasks?status=in_review,blocked`)).body.total, 2);
  assert.equal((await c.get(`/projects/${p.id}/tasks?priority=urgent,high`)).body.total, 2);
  assert.deepEqual(
    (await c.get(`/projects/${p.id}/tasks?sort=priority`)).body.items.map((x) => x.priority),
    ['urgent', 'high', 'medium', 'low'],
  );
  assert.deepEqual(
    (await c.get(`/projects/${p.id}/tasks?sort=due_date&dir=asc`)).body.items.map((x) => x.title),
    ['Hecha vieja', 'Vencida mía', 'Futura', 'Urgente'],
    'sin fecha al final',
  );
  const pag = await c.get(`/projects/${p.id}/tasks?pageSize=3&page=2&sort=number`);
  assert.equal(pag.body.items.length, 1);
  assert.equal(pag.body.total, 4);
  assert.equal(pag.body.items[0].description, undefined, 'la lista no trae descripciones');
});

test('CA-12: "Mis tareas" agrupa por vencidas/hoy/próximas/sin fecha y excluye proyectos sin acceso', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const { client: otra } = await loginAs(app.url);
  const p = await proyecto(c);
  const today = '2026-06-15';
  await tarea(c, p.id, { title: 'Ayer', due_date: '2026-06-14', assignee_ids: [yo.id] });
  await tarea(c, p.id, { title: 'Hoy', due_date: today, assignee_ids: [yo.id] });
  await tarea(c, p.id, { title: 'Mañana', due_date: '2026-06-16', assignee_ids: [yo.id] });
  await tarea(c, p.id, { title: 'Sin fecha', assignee_ids: [yo.id] });
  await tarea(c, p.id, { title: 'Hecha', status: 'done', assignee_ids: [yo.id] });
  await tarea(c, p.id, { title: 'De nadie' });

  // Asignación "huérfana" en un proyecto privado ajeno (p. ej. perdió acceso).
  const ajeno = await proyecto(otra);
  const tAjena = await tarea(otra, ajeno.id, { title: 'Sin acceso' });
  await pool.query(`INSERT INTO ${T.tarea_asignados} (task_id, user_id, assigned_by) VALUES ($1, $2, $2)`, [tAjena.id, yo.id]);

  const res = await c.get(`/me/tasks?today=${today}`);
  assert.equal(res.status, 200);
  const titulos = (g) => res.body.groups[g].map((x) => x.title);
  assert.deepEqual(titulos('overdue'), ['Ayer']);
  assert.deepEqual(titulos('today'), ['Hoy']);
  assert.deepEqual(titulos('upcoming'), ['Mañana']);
  assert.deepEqual(titulos('no_date'), ['Sin fecha']);
  assert.equal(res.body.total, 4);
});
