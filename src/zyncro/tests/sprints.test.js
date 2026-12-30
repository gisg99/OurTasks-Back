const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, setupSchema, teardownSchema, startApp, loginAs } = require('./helpers');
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

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);

let keySeq = 0;
function nextKey() {
  keySeq += 1;
  let n = keySeq;
  let k = '';
  while (n > 0) {
    k = String.fromCharCode(65 + ((n - 1) % 26)) + k;
    n = Math.floor((n - 1) / 26);
  }
  return `S${k}`;
}

async function sprint(c, body = {}) {
  const res = await c.post('/sprints', { key: nextKey(), name: 'Sprint', ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.sprint;
}

async function actividad(c, sprintId, body = {}) {
  const res = await c.post(`/sprints/${sprintId}/tasks`, { title: 'Actividad', ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.task;
}

async function acciones(sprintId) {
  const { rows } = await pool.query(`SELECT action FROM ${T.sprint_bitacora} WHERE sprint_id = $1 ORDER BY id`, [
    sprintId,
  ]);
  return rows.map((r) => r.action);
}

test('crear sprint con responsable y participantes; detalle con kind y permisos', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const { user: ana } = await loginAs(app.url);
  const { user: beto } = await loginAs(app.url);
  const s = await sprint(c, {
    key: 'qa',
    name: 'Pruebas de carga',
    owner_id: ana.id,
    member_ids: [beto.id],
    start_date: '2026-11-24',
    end_date: '2026-11-28',
  });
  assert.equal(s.kind, 'sprint');
  assert.equal(s.key, 'QA');
  assert.equal(s.owner.id, ana.id);
  assert.deepEqual(s.members.map((m) => m.id), [beto.id]);
  assert.equal(s.createdBy.id, yo.id);
  assert.equal(s.endDate, '2026-11-28');
  assert.deepEqual(s.permissions, { canEdit: true, canDelete: true });
  assert.deepEqual(await acciones(s.id), ['sprint.created', 'sprint.member_added']);

  const porClave = await c.get('/sprints/qa');
  assert.equal(porClave.status, 200);
  assert.equal(porClave.body.sprint.id, s.id);

  const repetida = await c.post('/sprints', { key: 'QA', name: 'Otro' });
  assert.equal(repetida.status, 409);
  assert.ok(repetida.body.error.fields.key);

  const fechas = await c.post('/sprints', { key: nextKey(), name: 'X', start_date: '2026-11-10', end_date: '2026-11-01' });
  assert.equal(fechas.status, 400);
  assert.ok(fechas.body.error.fields.end_date);
});

test('acceso solo para participantes: los demás reciben 404 y no lo ven en el listado', async () => {
  const { client: dueno } = await loginAs(app.url);
  const { user: miembro, client: cm } = await loginAs(app.url);
  const { user: resp, client: cr } = await loginAs(app.url);
  const { client: ajeno } = await loginAs(app.url);
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const s = await sprint(dueno, { member_ids: [miembro.id], owner_id: resp.id });

  for (const c of [dueno, cm, cr, admin]) assert.equal((await c.get(`/sprints/${s.id}`)).status, 200);
  assert.equal((await ajeno.get(`/sprints/${s.id}`)).status, 404);
  assert.equal((await ajeno.get(`/sprints/${s.id}/tasks`)).status, 404);
  assert.ok(!(await ajeno.get('/sprints')).body.items.some((x) => x.id === s.id));
  assert.ok((await cm.get('/sprints')).body.items.some((x) => x.id === s.id));

  // Un miembro participa pero no edita; el responsable sí.
  assert.equal((await cm.patch(`/sprints/${s.id}`, { name: 'Nuevo' })).status, 403);
  assert.equal((await cr.patch(`/sprints/${s.id}`, { name: 'Nuevo' })).status, 200);

  const t = await actividad(cm, s.id);
  assert.equal((await ajeno.get(`/sprint-tasks/${t.id}`)).status, 404);
});

test('actividades: numeración propia, tablero, mover, asignar solo participantes', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const { user: beto } = await loginAs(app.url);
  const { user: ajeno } = await loginAs(app.url);
  const s = await sprint(c, { key: 'API', member_ids: [beto.id] });

  const a1 = await actividad(c, s.id, { title: 'Endpoint', due_date: '2026-11-26', assignee_ids: [yo.id, beto.id] });
  const a2 = await actividad(c, s.id, { title: 'Docs', priority: 'urgent' });
  assert.equal(a1.kind, 'sprint');
  assert.equal(a1.ref, 'API-1');
  assert.equal(a2.ref, 'API-2');
  assert.equal(a1.sprintKey, 'API');
  assert.deepEqual(a1.assignees.map((u) => u.id).sort(), [yo.id, beto.id].sort());

  const porRef = await c.get('/sprint-tasks/api-2');
  assert.equal(porRef.status, 200);
  assert.equal(porRef.body.task.id, a2.id);

  const noParticipa = await c.post(`/sprints/${s.id}/tasks`, { title: 'X', assignee_ids: [ajeno.id] });
  assert.equal(noParticipa.status, 400);
  assert.ok(noParticipa.body.error.fields.assignee_ids);

  const movida = await c.patch(`/sprint-tasks/${a2.id}/move`, { status: 'done' });
  assert.equal(movida.status, 200);
  assert.equal(movida.body.task.status, 'done');
  assert.ok((await c.get(`/sprint-tasks/${a2.id}`)).body.task.completedAt);

  const editada = await c.patch(`/sprint-tasks/${a1.id}`, { title: 'Endpoint v2', status: 'in_review' });
  assert.equal(editada.body.task.title, 'Endpoint v2');

  const tablero = await c.get(`/sprints/${s.id}/tasks?all=1`);
  assert.equal(tablero.body.total, 2);
  const detalle = (await c.get(`/sprints/${s.id}`)).body.sprint;
  assert.equal(detalle.stats.total, 2);
  assert.equal(detalle.stats.done, 1);
  assert.equal(detalle.stats.progress, 50);
  assert.equal(detalle.permissions.canDelete, false, 'con actividades ya no se elimina');

  const asign = await c.put(`/sprint-tasks/${a1.id}/assignees`, { user_ids: [beto.id] });
  assert.deepEqual(asign.body.task.assignees.map((u) => u.id), [beto.id]);

  // Cambiar la clave con actividades numeradas no se permite.
  assert.equal((await c.patch(`/sprints/${s.id}`, { key: 'APX' })).status, 409);

  // Quitar a un miembro lo desasigna de lo abierto.
  const sinBeto = await c.put(`/sprints/${s.id}/members`, { user_ids: [] });
  assert.equal(sinBeto.body.unassigned, 1);
  assert.deepEqual((await c.get(`/sprint-tasks/${a1.id}`)).body.task.assignees, []);
});

test('independencia: proyectos y sprints no comparten tareas', async () => {
  const { client: c } = await loginAs(app.url);
  const p = (await c.post('/projects', { key: 'IND', name: 'Proyecto', visibility: 'global' })).body.project;
  const s = await sprint(c, { key: 'IND' });
  const tp = (await c.post(`/projects/${p.id}/tasks`, { title: 'De proyecto' })).body.task;
  const ts = await actividad(c, s.id, { title: 'De sprint' });

  assert.equal(tp.ref, 'IND-1');
  assert.equal(ts.ref, 'IND-1', 'cada modelo numera por su cuenta');
  assert.deepEqual((await c.get(`/projects/${p.id}/tasks?all=1`)).body.items.map((x) => x.title), ['De proyecto']);
  assert.deepEqual((await c.get(`/sprints/${s.id}/tasks?all=1`)).body.items.map((x) => x.title), ['De sprint']);
  assert.equal((await c.get(`/tasks/${ts.id}`)).status, 404);
  assert.equal((await c.get(`/sprint-tasks/${tp.id}`)).status, 404);
  assert.equal((await c.get('/tasks/IND-1')).body.task.id, tp.id);
  assert.equal((await c.get('/sprint-tasks/IND-1')).body.task.id, ts.id);
  // Los sprints no aparecen como proyectos.
  assert.ok(!(await c.get('/projects')).body.items.some((x) => x.id === s.id));
});

test('Mis tareas mezcla tareas de proyecto y actividades de sprint con su kind', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const p = (await c.post('/projects', { key: 'MIX', name: 'Proyecto' })).body.project;
  const s = await sprint(c, { key: 'MIX' });
  await c.post(`/projects/${p.id}/tasks`, { title: 'P', due_date: '2026-11-20', assignee_ids: [yo.id] });
  await actividad(c, s.id, { title: 'S', due_date: '2026-11-10', assignee_ids: [yo.id] });
  await actividad(c, s.id, { title: 'Hecha', status: 'done', assignee_ids: [yo.id] });

  const res = await c.get('/me/tasks?today=2026-11-25');
  assert.equal(res.body.total, 2);
  const vencidas = res.body.groups.overdue;
  assert.deepEqual(vencidas.map((x) => x.title), ['S', 'P'], 'ordenadas por fecha');
  assert.equal(vencidas[0].kind, 'sprint');
  assert.equal(vencidas[1].kind, undefined);
});

test('comentarios, bitácora y adjuntos del sprint y de sus actividades', async () => {
  const { client: c } = await loginAs(app.url);
  const { client: ajeno } = await loginAs(app.url);
  const s = await sprint(c);
  const a = await actividad(c, s.id);

  const cs = await c.post(`/sprints/${s.id}/comments`, { body: 'Arrancamos' });
  assert.equal(cs.status, 201);
  assert.equal(cs.body.comment.kind, 'sprint');
  const ca = await c.post(`/sprint-tasks/${a.id}/comments`, { body: 'Listo **pronto**' });
  assert.equal(ca.status, 201);
  assert.equal((await c.get(`/sprint-tasks/${a.id}/comments`)).body.total, 1);
  assert.equal((await ajeno.get(`/sprints/${s.id}/comments`)).status, 404);
  assert.equal((await ajeno.patch(`/sprint-comments/${cs.body.comment.id}`, { body: 'x' })).status, 404);
  const editado = await c.patch(`/sprint-comments/${cs.body.comment.id}`, { body: 'Arrancamos hoy' });
  assert.ok(editado.body.comment.editedAt);
  assert.equal((await c.del(`/sprint-comments/${ca.body.comment.id}`)).status, 204);
  // Los ids de comentario de sprint no existen en /comments (proyectos).
  assert.equal((await c.patch(`/comments/${cs.body.comment.id}`, { body: 'x' })).status, 404);

  const up = await c.upload(`/sprint-tasks/${a.id}/attachments`, { name: 'captura.png', data: PNG });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const lista = await c.get(`/sprint-tasks/${a.id}/attachments`);
  assert.equal(lista.body.items.length, 1);
  const id = up.body.attachment.id;
  assert.equal((await c.raw(`/attachments/${id}/download`)).status, 302);
  assert.equal((await ajeno.raw(`/attachments/${id}/download`)).status, 404);
  assert.equal((await c.del(`/attachments/${id}`)).status, 204);

  const feed = await c.get(`/sprints/${s.id}/activity`);
  const acts = feed.body.items.map((x) => x.action);
  for (const x of ['sprint.created', 'task.created', 'comment.deleted', 'attachment.added', 'attachment.deleted']) {
    assert.ok(acts.includes(x), `falta ${x}`);
  }
  const deTarea = await c.get(`/sprint-tasks/${a.id}/activity`);
  assert.ok(deTarea.body.items.every((x) => x.task?.id === a.id));
});

test('cambio de responsable queda en la bitácora con nombres', async () => {
  const { client: c } = await loginAs(app.url);
  const { user: ana } = await loginAs(app.url, { name: 'Ana Responsable' });
  const s = await sprint(c);
  await c.patch(`/sprints/${s.id}`, { owner_id: ana.id });
  const feed = (await c.get(`/sprints/${s.id}/activity`)).body;
  const ev = feed.items.find((x) => x.action === 'sprint.owner_changed');
  assert.equal(ev.payload.to_user_id, ana.id);
  assert.equal(feed.users[ana.id].name, 'Ana Responsable');
});

test('borrar, restaurar y purgar actividades; eliminar sprint solo sin actividades', async () => {
  const { client: c } = await loginAs(app.url);
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const vacio = await sprint(c);
  assert.equal((await c.del(`/sprints/${vacio.id}`)).status, 204);

  const s = await sprint(c);
  const a = await actividad(c, s.id);
  assert.equal((await c.del(`/sprints/${s.id}`)).status, 409);
  assert.equal((await c.del(`/sprint-tasks/${a.id}`)).status, 204);
  assert.equal((await c.get(`/sprint-tasks/${a.id}`)).status, 404);
  assert.equal((await c.post(`/sprint-tasks/${a.id}/restore`)).status, 404, 'solo Admin');
  assert.equal((await admin.get(`/sprints/${s.id}/tasks/deleted`)).body.items.length, 1);
  assert.equal((await admin.post(`/sprint-tasks/${a.id}/restore`)).status, 200);

  await c.del(`/sprint-tasks/${a.id}`);
  await pool.query(`UPDATE ${T.sprint_tareas} SET deleted_at = now() - interval '31 days' WHERE id = $1`, [a.id]);
  assert.ok((await purgeDeletedTasks()) >= 1);
  const { rowCount } = await pool.query(`SELECT 1 FROM ${T.sprint_tareas} WHERE id = $1`, [a.id]);
  assert.equal(rowCount, 0);
});
