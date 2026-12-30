const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupSchema, teardownSchema, startApp, loginAs, createUser } = require('./helpers');

let app;

before(async () => {
  await setupSchema();
  app = await startApp();
});

after(async () => {
  await app.close();
  await teardownSchema();
});

const base = (memberIds, extra = {}) => ({
  title: 'Revisión semanal',
  link: 'https://meet.google.com/abc-defg-hij',
  starts_at: '2026-12-23T16:00:00.000Z',
  ends_at: '2026-12-23T17:00:00.000Z',
  member_ids: memberIds,
  ...extra,
});

async function crear(c, memberIds, extra) {
  const res = await c.post('/meetings', base(memberIds, extra));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.meeting;
}

const rango = (from, to) => `/meetings?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
const DIA = rango('2026-12-23T06:00:00Z', '2026-12-24T06:00:00Z');
const ids = (res) => res.body.items.map((m) => m.id);

test('crear reunión: motivo y proyecto opcionales; devuelve integrantes y permisos', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const { user: ana } = await loginAs(app.url);
  const m = await crear(c, [yo.id, ana.id, ana.id]);
  assert.equal(m.kind, 'meeting');
  assert.equal(m.reason, '');
  assert.equal(m.project, null);
  assert.equal(m.startsAt, '2026-12-23T16:00:00.000Z');
  assert.deepEqual(m.members.map((u) => u.id).sort(), [yo.id, ana.id].sort());
  assert.equal(m.createdBy.id, yo.id);
  assert.deepEqual(m.permissions, { canEdit: true, canDelete: true });
});

test('validación: título, liga, integrantes y horario', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const falla = async (extra, campo) => {
    const res = await c.post('/meetings', base([yo.id], extra));
    assert.equal(res.status, 400, `${campo}: ${JSON.stringify(res.body)}`);
    assert.ok(res.body.error.fields[campo], campo);
  };
  await falla({ title: '  ' }, 'title');
  await falla({ link: '' }, 'link');
  await falla({ link: 'javascript:alert(1)' }, 'link');
  await falla({ member_ids: [] }, 'member_ids');
  await falla({ member_ids: ['x'] }, 'member_ids');
  await falla({ starts_at: '2026-12-23T16:00' }, 'starts_at');
  await falla({ ends_at: '2026-12-23T16:00:00Z' }, 'ends_at');
  await falla({ ends_at: '2026-12-25T16:00:00Z' }, 'ends_at');
  const inactivo = await createUser({ active: false });
  await falla({ member_ids: [inactivo.id] }, 'member_ids');
});

test('solo participantes y Admin la ven; los demás reciben 404', async () => {
  const { client: c } = await loginAs(app.url);
  const { user: ana, client: cAna } = await loginAs(app.url);
  const { client: cOtro } = await loginAs(app.url);
  const { client: cAdmin } = await loginAs(app.url, { role: 'admin' });
  const m = await crear(c, [ana.id]);

  for (const quien of [c, cAna, cAdmin]) {
    assert.ok(ids(await quien.get(DIA)).includes(m.id));
    assert.equal((await quien.get(`/meetings/${m.id}`)).status, 200);
  }
  assert.ok(!ids(await cOtro.get(DIA)).includes(m.id));
  assert.equal((await cOtro.get(`/meetings/${m.id}`)).status, 404);
  assert.equal((await cOtro.get(`/meetings/${m.id}/comments`)).status, 404);
  assert.equal((await cOtro.del(`/meetings/${m.id}`)).status, 404);

  // Una integrante la ve, pero no la edita ni la elimina.
  assert.equal((await cAna.patch(`/meetings/${m.id}`, { title: 'X' })).status, 403);
  assert.equal((await cAna.del(`/meetings/${m.id}`)).status, 403);
});

test('el listado trae lo que toca el rango, en orden, y valida el rango', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const tarde = await crear(c, [yo.id], { starts_at: '2026-12-23T20:00:00Z', ends_at: '2026-12-23T21:00:00Z' });
  const temprano = await crear(c, [yo.id]);
  const cruza = await crear(c, [yo.id], { starts_at: '2026-12-23T05:30:00Z', ends_at: '2026-12-23T06:30:00Z' });
  // Termina justo donde empieza el rango: queda fuera.
  await crear(c, [yo.id], { starts_at: '2026-12-23T05:00:00Z', ends_at: '2026-12-23T06:00:00Z' });
  await crear(c, [yo.id], { starts_at: '2026-12-24T06:00:00Z', ends_at: '2026-12-24T07:00:00Z' });

  assert.deepEqual(ids(await c.get(DIA)), [cruza.id, temprano.id, tarde.id]);
  assert.equal((await c.get('/meetings')).status, 400);
  assert.equal((await c.get(rango('2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z'))).status, 400);
});

test('editar: campos, horario contra lo guardado e integrantes', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const { user: ana, client: cAna } = await loginAs(app.url);
  const { user: beto } = await loginAs(app.url);
  const m = await crear(c, [yo.id, ana.id], { reason: 'Avances' });

  const malo = await c.patch(`/meetings/${m.id}`, { starts_at: '2026-12-23T18:00:00Z' });
  assert.equal(malo.status, 400);

  const res = await c.patch(`/meetings/${m.id}`, {
    title: 'Otra', reason: '', ends_at: '2026-12-23T16:30:00Z', member_ids: [yo.id, beto.id],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.meeting.title, 'Otra');
  assert.equal(res.body.meeting.reason, '');
  assert.equal(res.body.meeting.endsAt, '2026-12-23T16:30:00.000Z');
  assert.deepEqual(res.body.meeting.members.map((u) => u.id).sort(), [yo.id, beto.id].sort());
  // Ana salió de la reunión: ya no la ve.
  assert.equal((await cAna.get(`/meetings/${m.id}`)).status, 404);

  assert.equal((await c.del(`/meetings/${m.id}`)).status, 204);
  assert.equal((await c.get(`/meetings/${m.id}`)).status, 404);
});

test('proyecto: exige acceso al ligarlo y no se revela a quien no puede verlo', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const { user: ana, client: cAna } = await loginAs(app.url);
  const creado = await c.post('/projects', { key: 'SEC', name: 'Secreto', visibility: 'private' });
  assert.equal(creado.status, 201, JSON.stringify(creado.body));
  const { project } = creado.body;

  const m = await crear(c, [yo.id, ana.id], { project_id: project.id });
  assert.equal(m.project.key, 'SEC');
  assert.equal((await cAna.get(`/meetings/${m.id}`)).body.meeting.project, null);

  const ajeno = await cAna.post('/meetings', base([ana.id], { project_id: project.id }));
  assert.equal(ajeno.status, 400);
  assert.ok(ajeno.body.error.fields.project_id);

  const quitado = await c.patch(`/meetings/${m.id}`, { project_id: null });
  assert.equal(quitado.body.meeting.project, null);
});

test('comentarios: integrantes comentan; solo autor o Admin editan y borran', async () => {
  const { user: yo, client: c } = await loginAs(app.url);
  const { user: ana, client: cAna } = await loginAs(app.url);
  const { client: cOtro } = await loginAs(app.url);
  const m = await crear(c, [yo.id, ana.id]);

  const res = await cAna.post(`/meetings/${m.id}/comments`, { body: 'Llego 5 min tarde' });
  assert.equal(res.status, 201);
  const { comment } = res.body;
  assert.equal(comment.kind, 'meeting');
  assert.equal(comment.author.id, ana.id);
  assert.equal((await cAna.post(`/meetings/${m.id}/comments`, { body: ' ' })).status, 400);
  assert.equal((await cOtro.post(`/meetings/${m.id}/comments`, { body: 'hola' })).status, 404);

  assert.equal((await c.patch(`/meeting-comments/${comment.id}`, { body: 'x' })).status, 403);
  assert.equal((await cOtro.patch(`/meeting-comments/${comment.id}`, { body: 'x' })).status, 404);
  const editado = await cAna.patch(`/meeting-comments/${comment.id}`, { body: 'Ya llegué' });
  assert.equal(editado.body.comment.body, 'Ya llegué');
  assert.ok(editado.body.comment.editedAt);

  assert.equal((await c.del(`/meeting-comments/${comment.id}`)).status, 403);
  assert.equal((await cAna.del(`/meeting-comments/${comment.id}`)).status, 204);
  assert.equal((await c.get(`/meetings/${m.id}/comments`)).body.total, 0);
});
