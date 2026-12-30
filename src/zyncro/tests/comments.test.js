const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupSchema, teardownSchema, startApp, createUser, loginAs } = require('./helpers');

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
  return `C${k}`;
}

async function proyecto(c, body = {}) {
  const res = await c.post('/projects', { key: nextKey(), name: 'Proyecto', ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.project;
}

test('RF-CMT-01: comentarios en proyecto y en tarea, en orden cronológico', async () => {
  const { user, client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  const { body: { task } } = await c.post(`/projects/${p.id}/tasks`, { title: 'T' });

  for (const txt of ['Primero', 'Segundo', 'Tercero']) {
    assert.equal((await c.post(`/projects/${p.id}/comments`, { body: txt })).status, 201);
  }
  const enTarea = await c.post(`/tasks/${task.ref}/comments`, { body: '**Hola** desde la tarea' });
  assert.equal(enTarea.status, 201);
  assert.equal(enTarea.body.comment.taskId, task.id);
  assert.equal(enTarea.body.comment.projectId, null);
  assert.equal(enTarea.body.comment.author.id, user.id);
  assert.deepEqual(enTarea.body.comment.permissions, { canEdit: true, canDelete: true });

  const lista = await c.get(`/projects/${p.key}/comments`);
  assert.deepEqual(lista.body.items.map((x) => x.body), ['Primero', 'Segundo', 'Tercero']);
  assert.equal(lista.body.total, 3, 'los de la tarea no se mezclan con los del proyecto');
  assert.equal((await c.get(`/tasks/${task.id}/comments`)).body.total, 1);

  const vacio = await c.post(`/projects/${p.id}/comments`, { body: '   ' });
  assert.equal(vacio.status, 400);
  assert.ok(vacio.body.error.fields.body);
  assert.equal((await c.post(`/projects/${p.id}/comments`, { body: 'x'.repeat(10001) })).status, 400);
  assert.equal((await c.post(`/projects/${p.id}/comments`, { body: 'x'.repeat(10000) })).status, 201);
});

test('CA-11: un comentario con <script> se guarda tal cual como texto (el front lo muestra sin ejecutarlo)', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  const evil = '<script>alert("xss")</script> [link](javascript:alert(1))';
  const res = await c.post(`/projects/${p.id}/comments`, { body: evil });
  assert.equal(res.status, 201);
  assert.equal(res.body.comment.body, evil);
  assert.match(res.headers.get('content-type'), /application\/json/, 'la API nunca devuelve HTML');
});

test('RF-CMT-02: solo el autor o un Admin editan/borran; editar marca "editado"; borrar es lógico y queda en bitácora', async () => {
  const { client: autor } = await loginAs(app.url);
  const { client: otro } = await loginAs(app.url);
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const p = await proyecto(autor, { visibility: 'global' });
  const { body: { comment } } = await autor.post(`/projects/${p.id}/comments`, { body: 'Original' });

  const visto = (await otro.get(`/projects/${p.id}/comments`)).body.items[0];
  assert.deepEqual(visto.permissions, { canEdit: false, canDelete: false });
  assert.equal((await otro.patch(`/comments/${comment.id}`, { body: 'Hackeo' })).status, 403);
  assert.equal((await otro.del(`/comments/${comment.id}`)).status, 403);

  const editado = await autor.patch(`/comments/${comment.id}`, { body: 'Corregido' });
  assert.equal(editado.status, 200);
  assert.equal(editado.body.comment.body, 'Corregido');
  assert.ok(editado.body.comment.editedAt);

  assert.equal((await admin.patch(`/comments/${comment.id}`, { body: 'Moderado' })).status, 200);
  assert.equal((await admin.del(`/comments/${comment.id}`)).status, 204);
  assert.equal((await autor.get(`/projects/${p.id}/comments`)).body.total, 0);
  assert.equal((await autor.patch(`/comments/${comment.id}`, { body: 'x' })).status, 404);

  const act = await autor.get(`/projects/${p.id}/activity`);
  assert.equal(act.body.items[0].action, 'comment.deleted');
});

test('CA-04: sin acceso al proyecto privado, comentarios y bitácora responden 404', async () => {
  const { client: duena } = await loginAs(app.url);
  const { client: ajena } = await loginAs(app.url);
  const p = await proyecto(duena);
  const { body: { task } } = await duena.post(`/projects/${p.id}/tasks`, { title: 'T' });
  const { body: { comment } } = await duena.post(`/tasks/${task.id}/comments`, { body: 'Privado' });

  for (const [m, path, body] of [
    ['get', `/projects/${p.id}/comments`],
    ['post', `/projects/${p.id}/comments`, { body: 'x' }],
    ['get', `/tasks/${task.id}/comments`],
    ['post', `/tasks/${task.id}/comments`, { body: 'x' }],
    ['patch', `/comments/${comment.id}`, { body: 'x' }],
    ['del', `/comments/${comment.id}`],
    ['get', `/projects/${p.id}/activity`],
    ['get', `/tasks/${task.id}/activity`],
  ]) {
    assert.equal((await ajena[m](path, body)).status, 404, `${m} ${path}`);
  }
});

test('RF-ACT: bitácora del proyecto (incluye tareas) y de la tarea, con nombres resueltos', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const ana = await createUser({ name: 'Ana Bitácora' });
  const p = await proyecto(c, { member_ids: [ana.id] });
  const { body: { task } } = await c.post(`/projects/${p.id}/tasks`, { title: 'Con historia', assignee_ids: [ana.id] });
  await c.patch(`/tasks/${task.id}/move`, { status: 'done' });

  const deTarea = await c.get(`/tasks/${task.id}/activity`);
  assert.deepEqual(deTarea.body.items.map((a) => a.action), ['task.status_changed', 'task.assigned', 'task.created']);
  assert.deepEqual(
    { from: deTarea.body.items[0].payload.from, to: deTarea.body.items[0].payload.to },
    { from: 'todo', to: 'done' },
  );
  assert.equal(deTarea.body.items[0].actor.id, yo.id);
  assert.equal(deTarea.body.items[0].task.ref, task.ref);
  assert.equal(deTarea.body.users[ana.id].name, 'Ana Bitácora');

  const deProyecto = await c.get(`/projects/${p.id}/activity?pageSize=2`);
  assert.equal(deProyecto.body.items.length, 2);
  assert.ok(deProyecto.body.total >= 5, 'incluye project.created, member_added y los de la tarea');
  const todo = await c.get(`/projects/${p.id}/activity?pageSize=100`);
  assert.equal(todo.body.items.at(-1).action, 'project.created');
});
