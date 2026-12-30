const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupSchema, teardownSchema, startApp, loginAs } = require('./helpers');

let app;

before(async () => {
  await setupSchema();
  app = await startApp();
});
after(async () => {
  await app.close();
  await teardownSchema();
});

/** Admin + proyecto global listo para usar. */
async function adminConProyecto(key) {
  const { user, client } = await loginAs(app.url, { role: 'admin' });
  const res = await client.post('/projects', { key, name: `Proyecto ${key}`, visibility: 'global' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { user, client, project: res.body.project };
}

const crearTarea = (client, projectId, body) => client.post(`/projects/${projectId}/tasks`, body);

test('crea grupos, los lista en orden y cuenta su progreso', async () => {
  const { client, project } = await adminConProyecto('GRA');

  const vacio = await client.get(`/projects/${project.id}/task-groups`);
  assert.equal(vacio.status, 200);
  assert.deepEqual(vacio.body.items, []);

  const uno = await client.post(`/projects/${project.id}/task-groups`, { name: 'Autenticación' });
  assert.equal(uno.status, 201, JSON.stringify(uno.body));
  assert.equal(uno.body.group.name, 'Autenticación');
  assert.deepEqual([uno.body.group.total, uno.body.group.done, uno.body.group.progress], [0, 0, 0]);

  const dos = await client.post(`/projects/${project.id}/task-groups`, { name: 'Checkout' });
  assert.equal(dos.status, 201);

  // Tres tareas en el primer grupo, una de ellas hecha.
  const g1 = uno.body.group.id;
  const t1 = await crearTarea(client, project.id, { title: 'Login', group_id: g1 });
  assert.equal(t1.status, 201, JSON.stringify(t1.body));
  assert.equal(t1.body.task.groupId, g1);
  assert.equal(t1.body.task.groupName, 'Autenticación');
  await crearTarea(client, project.id, { title: 'Recuperar contraseña', group_id: g1 });
  await crearTarea(client, project.id, { title: '2FA', group_id: g1, status: 'done' });
  // Y una sin grupo.
  const suelta = await crearTarea(client, project.id, { title: 'Ajustar footer' });
  assert.equal(suelta.body.task.groupId, null);

  const lista = await client.get(`/projects/${project.id}/task-groups`);
  assert.equal(lista.status, 200);
  assert.deepEqual(
    lista.body.items.map((g) => [g.name, g.total, g.done, g.progress]),
    [
      ['Autenticación', 3, 1, 33],
      ['Checkout', 0, 0, 0],
    ],
  );
});

test('el nombre es obligatorio y máximo 120 caracteres', async () => {
  const { client, project } = await adminConProyecto('GRB');
  for (const name of ['', '   ', 'x'.repeat(121)]) {
    const res = await client.post(`/projects/${project.id}/task-groups`, { name });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.ok(res.body.error.fields.name);
  }
  assert.equal((await client.post(`/projects/${project.id}/task-groups`, { name: 'x'.repeat(120) })).status, 201);
});

test('marcar la casilla (status done) mueve el progreso del grupo', async () => {
  const { client, project } = await adminConProyecto('GRC');
  const { body: { group } } = await client.post(`/projects/${project.id}/task-groups`, { name: 'Sprint 1' });
  const a = (await crearTarea(client, project.id, { title: 'A', group_id: group.id })).body.task;
  await crearTarea(client, project.id, { title: 'B', group_id: group.id });

  const hecha = await client.patch(`/tasks/${a.id}`, { status: 'done' });
  assert.equal(hecha.status, 200, JSON.stringify(hecha.body));
  assert.equal(hecha.body.task.status, 'done');
  assert.ok(hecha.body.task.completedAt);
  assert.equal(hecha.body.task.groupId, group.id);

  let lista = await client.get(`/projects/${project.id}/task-groups`);
  assert.deepEqual([lista.body.items[0].done, lista.body.items[0].progress], [1, 50]);

  // Desmarcar la devuelve a "Por hacer" y limpia completed_at.
  const vuelta = await client.patch(`/tasks/${a.id}`, { status: 'todo' });
  assert.equal(vuelta.body.task.status, 'todo');
  assert.equal(vuelta.body.task.completedAt, null);
  lista = await client.get(`/projects/${project.id}/task-groups`);
  assert.deepEqual([lista.body.items[0].done, lista.body.items[0].progress], [0, 0]);
});

test('mover una tarea de grupo, quitarla y rechazar un grupo de otro proyecto', async () => {
  const { client, project } = await adminConProyecto('GRD');
  const otro = await client.post('/projects', { key: 'GRE', name: 'Otro', visibility: 'global' });
  const ajeno = await client.post(`/projects/${otro.body.project.id}/task-groups`, { name: 'Ajeno' });

  const { body: { group: a } } = await client.post(`/projects/${project.id}/task-groups`, { name: 'A' });
  const { body: { group: b } } = await client.post(`/projects/${project.id}/task-groups`, { name: 'B' });
  const tarea = (await crearTarea(client, project.id, { title: 'T', group_id: a.id })).body.task;

  const movida = await client.patch(`/tasks/${tarea.id}`, { group_id: b.id });
  assert.equal(movida.status, 200, JSON.stringify(movida.body));
  assert.equal(movida.body.task.groupName, 'B');

  const fuera = await client.patch(`/tasks/${tarea.id}`, { group_id: null });
  assert.equal(fuera.body.task.groupId, null);

  const malo = await client.patch(`/tasks/${tarea.id}`, { group_id: ajeno.body.group.id });
  assert.equal(malo.status, 400, JSON.stringify(malo.body));
  assert.ok(malo.body.error.fields.group_id);

  const alCrear = await crearTarea(client, project.id, { title: 'X', group_id: ajeno.body.group.id });
  assert.equal(alCrear.status, 400);

  // La bitácora del cambio de grupo usa nombres, no uuids (más reciente primero).
  const act = await client.get(`/tasks/${tarea.id}/activity`);
  const cambios = act.body.items.filter((i) => i.action === 'task.group_changed');
  assert.deepEqual(
    cambios.map((i) => [i.payload.from, i.payload.to]),
    [
      ['B', null],
      ['A', 'B'],
    ],
  );
});

test('filtra el listado de tareas por grupo y por sin grupo', async () => {
  const { client, project } = await adminConProyecto('GRF');
  const { body: { group } } = await client.post(`/projects/${project.id}/task-groups`, { name: 'G' });
  await crearTarea(client, project.id, { title: 'Dentro', group_id: group.id });
  await crearTarea(client, project.id, { title: 'Fuera' });

  const dentro = await client.get(`/projects/${project.id}/tasks?group=${group.id}`);
  assert.deepEqual(dentro.body.items.map((t) => t.title), ['Dentro']);
  const fuera = await client.get(`/projects/${project.id}/tasks?group=none`);
  assert.deepEqual(fuera.body.items.map((t) => t.title), ['Fuera']);
  const todas = await client.get(`/projects/${project.id}/tasks?all=1`);
  assert.equal(todas.body.items.length, 2);
});

test('renombrar y reordenar grupos', async () => {
  const { client, project } = await adminConProyecto('GRG');
  const names = ['Uno', 'Dos', 'Tres'];
  const ids = [];
  for (const name of names) {
    ids.push((await client.post(`/projects/${project.id}/task-groups`, { name })).body.group.id);
  }

  const renombrado = await client.patch(`/task-groups/${ids[0]}`, { name: 'Uno editado' });
  assert.equal(renombrado.status, 200, JSON.stringify(renombrado.body));
  assert.equal(renombrado.body.group.name, 'Uno editado');

  // Tres entre Uno y Dos.
  const movido = await client.patch(`/task-groups/${ids[2]}`, { beforeId: ids[0], afterId: ids[1] });
  assert.equal(movido.status, 200, JSON.stringify(movido.body));
  const lista = await client.get(`/projects/${project.id}/task-groups`);
  assert.deepEqual(lista.body.items.map((g) => g.name), ['Uno editado', 'Tres', 'Dos']);

  // Un vecino de otro proyecto (o inexistente) es 400.
  const otro = await client.post('/projects', { key: 'GRH', name: 'Otro', visibility: 'global' });
  const ajeno = await client.post(`/projects/${otro.body.project.id}/task-groups`, { name: 'Ajeno' });
  const malo = await client.patch(`/task-groups/${ids[0]}`, { beforeId: ajeno.body.group.id });
  assert.equal(malo.status, 400);
  assert.ok(malo.body.error.fields.beforeId);
});

test('eliminar un grupo desagrupa sus tareas y no las borra', async () => {
  const { client, project } = await adminConProyecto('GRI');
  const { body: { group } } = await client.post(`/projects/${project.id}/task-groups`, { name: 'Temporal' });
  const t = (await crearTarea(client, project.id, { title: 'Sobrevive', group_id: group.id })).body.task;

  const res = await client.del(`/task-groups/${group.id}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ungrouped, 1);

  assert.deepEqual((await client.get(`/projects/${project.id}/task-groups`)).body.items, []);
  const sigue = await client.get(`/tasks/${t.id}`);
  assert.equal(sigue.status, 200);
  assert.equal(sigue.body.task.groupId, null);
  assert.equal(sigue.body.task.title, 'Sobrevive');

  assert.equal((await client.del(`/task-groups/${group.id}`)).status, 404);
  assert.equal((await client.get(`/task-groups/no-es-uuid`)).status, 404);
});

test('solo quien lo creó o un Admin pueden renombrar y eliminar; cualquier miembro puede crear', async () => {
  const { client: admin, project } = await adminConProyecto('GRJ');
  const { client: miembro } = await loginAs(app.url, { role: 'member' });

  // El proyecto es global: el miembro tiene acceso y puede crear grupos.
  const suyo = await miembro.post(`/projects/${project.id}/task-groups`, { name: 'Del miembro' });
  assert.equal(suyo.status, 201, JSON.stringify(suyo.body));

  const delAdmin = (await admin.post(`/projects/${project.id}/task-groups`, { name: 'Del admin' })).body.group;
  const prohibido = await miembro.patch(`/task-groups/${delAdmin.id}`, { name: 'Pisado' });
  assert.equal(prohibido.status, 403, JSON.stringify(prohibido.body));
  assert.equal((await miembro.del(`/task-groups/${delAdmin.id}`)).status, 403);

  // Reordenar sí lo puede hacer cualquiera con acceso.
  const reordena = await miembro.patch(`/task-groups/${delAdmin.id}`, { afterId: suyo.body.group.id });
  assert.equal(reordena.status, 200, JSON.stringify(reordena.body));

  // El Admin puede con los ajenos; el dueño con los suyos.
  assert.equal((await admin.patch(`/task-groups/${suyo.body.group.id}`, { name: 'Renombrado' })).status, 200);
  assert.equal((await miembro.del(`/task-groups/${suyo.body.group.id}`)).status, 200);
});

test('sin acceso al proyecto, los grupos responden 404', async () => {
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const privado = (
    await admin.post('/projects', { key: 'GRK', name: 'Privado', visibility: 'private' })
  ).body.project;
  const { body: { group } } = await admin.post(`/projects/${privado.id}/task-groups`, { name: 'Secreto' });

  const { client: ajeno } = await loginAs(app.url, { role: 'member' });
  assert.equal((await ajeno.get(`/projects/${privado.id}/task-groups`)).status, 404);
  assert.equal((await ajeno.post(`/projects/${privado.id}/task-groups`, { name: 'X' })).status, 404);
  assert.equal((await ajeno.patch(`/task-groups/${group.id}`, { name: 'X' })).status, 404);
  assert.equal((await ajeno.del(`/task-groups/${group.id}`)).status, 404);
});

test('al eliminar el proyecto en cascada se van también sus grupos', async () => {
  const { client, project } = await adminConProyecto('GRL');
  await client.post(`/projects/${project.id}/task-groups`, { name: 'Se va' });
  // Un proyecto solo se elimina sin tareas; el grupo no lo impide.
  const res = await client.del(`/projects/${project.id}`);
  assert.equal(res.status, 204, JSON.stringify(res.body));
  assert.equal((await client.get(`/projects/${project.id}/task-groups`)).status, 404);
});
