const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, setupSchema, teardownSchema, startApp, loginAs } = require('./helpers');
const { T } = require('../db');
const { storage } = require('../services/storage');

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
async function proyecto(c, body = {}) {
  keySeq += 1;
  const key = `NT${String.fromCharCode(65 + Math.floor(keySeq / 26))}${String.fromCharCode(65 + (keySeq % 26))}`;
  const res = await c.post('/projects', { key, name: 'Proyecto', ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.project;
}

async function nota(c, body) {
  const res = await c.post('/notes', body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.note;
}

const ids = async (c) => (await c.get('/notes')).body.items.map((n) => n.id);

test('alcance: global la ven todos, dirigida solo autor y destinatarios, privada solo el autor (ni Admin)', async () => {
  const { user: ana, client: a } = await loginAs(app.url);
  const { user: beto, client: b } = await loginAs(app.url);
  const { client: c } = await loginAs(app.url);
  const { client: admin } = await loginAs(app.url, { role: 'admin' });

  const global = await nota(a, { body: 'Hay pastel en la cocina' });
  assert.equal(global.visibility, 'global');
  assert.equal(global.color, 'yellow');
  assert.equal(global.author.id, ana.id);
  assert.equal(global.project, null);
  assert.deepEqual(global.permissions, { canEdit: true, canDelete: true });

  const dirigida = await nota(a, { body: 'Solo para Beto', visibility: 'selected', recipientIds: [beto.id, ana.id], color: 'coral' });
  assert.deepEqual(dirigida.recipients.map((r) => r.id), [beto.id], 'el autor no se guarda como destinatario');
  const privada = await nota(a, { body: 'Mi recordatorio', visibility: 'private', recipientIds: [beto.id] });
  assert.deepEqual(privada.recipients, [], 'una nota privada no guarda destinatarios');

  const deAna = await ids(a);
  for (const n of [global, dirigida, privada]) assert.ok(deAna.includes(n.id));

  const deBeto = await ids(b);
  assert.ok(deBeto.includes(global.id) && deBeto.includes(dirigida.id));
  assert.ok(!deBeto.includes(privada.id));
  const vistaBeto = (await b.get('/notes')).body.items.find((n) => n.id === dirigida.id);
  assert.deepEqual(vistaBeto.permissions, { canEdit: false, canDelete: false });

  const deOtro = await ids(c);
  assert.ok(deOtro.includes(global.id));
  assert.ok(!deOtro.includes(dirigida.id) && !deOtro.includes(privada.id));

  const deAdmin = await ids(admin);
  assert.ok(deAdmin.includes(global.id));
  assert.ok(!deAdmin.includes(dirigida.id) && !deAdmin.includes(privada.id), 'el Admin no ve notas ajenas no globales');

  // Sin verla, editarla o borrarla responde 404 (no revela que existe).
  assert.equal((await c.patch(`/notes/${privada.id}`, { body: 'x' })).status, 404);
  assert.equal((await admin.del(`/notes/${privada.id}`)).status, 404);
});

test('validación: texto obligatorio y acotado, color y alcance de la lista, dirigida exige personas activas', async () => {
  const { client: a } = await loginAs(app.url);
  const { user: inactivo } = await loginAs(app.url, { active: true });
  await pool.query(`UPDATE ${T.usuarios} SET is_active = false WHERE id = $1`, [inactivo.id]);

  for (const [body, campo] of [
    [{ body: '   ' }, 'body'],
    [{ body: 'x'.repeat(2001) }, 'body'],
    [{ body: 'ok', color: 'negro' }, 'color'],
    [{ body: 'ok', visibility: 'publica' }, 'visibility'],
    [{ body: 'ok', visibility: 'selected' }, 'recipientIds'],
    [{ body: 'ok', visibility: 'selected', recipientIds: ['no-es-uuid'] }, 'recipientIds'],
    [{ body: 'ok', visibility: 'selected', recipientIds: [inactivo.id] }, 'recipientIds'],
    [{ body: 'ok', projectId: '11111111-1111-4111-8111-111111111111' }, 'projectId'],
  ]) {
    const res = await a.post('/notes', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.ok(res.body.error.fields[campo], `falta error en ${campo}: ${JSON.stringify(res.body)}`);
  }
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${T.notas}`);
  const antes = rows[0].n;
  assert.equal((await a.post('/notes', { body: 'ok', visibility: 'selected' })).status, 400);
  const { rows: r2 } = await pool.query(`SELECT count(*)::int AS n FROM ${T.notas}`);
  assert.equal(r2[0].n, antes, 'una nota rechazada no deja fila');
});

test('nota de proyecto: solo la ve quien tiene acceso al proyecto y no se puede ligar a uno ajeno', async () => {
  const { client: a } = await loginAs(app.url);
  const { client: b } = await loginAs(app.url);
  const privado = await proyecto(a, { visibility: 'private' });
  const abierto = await proyecto(a, { visibility: 'global' });

  const enPrivado = await nota(a, { body: 'Ojo con el deploy', projectId: privado.id });
  assert.equal(enPrivado.project.key, privado.key);
  const enAbierto = await nota(a, { body: 'Recordar demo', projectId: abierto.id });

  const deB = await ids(b);
  assert.ok(deB.includes(enAbierto.id));
  assert.ok(!deB.includes(enPrivado.id), 'global + proyecto privado no se filtra a quien no es miembro');

  const ajeno = await b.post('/notes', { body: 'colado', projectId: privado.id });
  assert.equal(ajeno.status, 400);
  assert.ok(ajeno.body.error.fields.projectId);

  // Pasarla a "general" la vuelve visible para todos.
  const general = await a.patch(`/notes/${enPrivado.id}`, { projectId: null });
  assert.equal(general.status, 200);
  assert.equal(general.body.note.project, null);
  assert.ok((await ids(b)).includes(enPrivado.id));
});

test('editar: solo el autor; cambiar el alcance ajusta destinatarios', async () => {
  const { client: a } = await loginAs(app.url);
  const { user: beto, client: b } = await loginAs(app.url);
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const n = await nota(a, { body: 'Original' });

  assert.equal((await b.patch(`/notes/${n.id}`, { body: 'hackeada' })).status, 403);
  assert.equal((await admin.patch(`/notes/${n.id}`, { body: 'hackeada' })).status, 403);

  const sinPersonas = await a.patch(`/notes/${n.id}`, { visibility: 'selected' });
  assert.equal(sinPersonas.status, 400);
  assert.ok(sinPersonas.body.error.fields.recipientIds);

  const dirigida = await a.patch(`/notes/${n.id}`, { body: 'Editada', color: 'green', visibility: 'selected', recipientIds: [beto.id] });
  assert.equal(dirigida.status, 200, JSON.stringify(dirigida.body));
  assert.equal(dirigida.body.note.body, 'Editada');
  assert.equal(dirigida.body.note.color, 'green');
  assert.deepEqual(dirigida.body.note.recipients.map((r) => r.id), [beto.id]);
  assert.ok(!(await ids(admin)).includes(n.id));

  // Solo el texto: conserva alcance y destinatarios.
  const soloTexto = await a.patch(`/notes/${n.id}`, { body: 'Otra vez' });
  assert.equal(soloTexto.body.note.visibility, 'selected');
  assert.equal(soloTexto.body.note.recipients.length, 1);

  const privada = await a.patch(`/notes/${n.id}`, { visibility: 'private' });
  assert.deepEqual(privada.body.note.recipients, []);
  assert.ok(!(await ids(b)).includes(n.id));
});

test('adjuntos: solo el autor sube; descarga quien ve la nota; al borrar la nota se limpian de S3', async () => {
  const { client: a } = await loginAs(app.url);
  const { user: beto, client: b } = await loginAs(app.url);
  const { client: c } = await loginAs(app.url);
  const n = await nota(a, { body: 'Con archivo', visibility: 'selected', recipientIds: [beto.id] });

  assert.equal((await b.upload(`/notes/${n.id}/attachments`, { name: 'x.png', data: PNG })).status, 403);
  assert.equal((await c.upload(`/notes/${n.id}/attachments`, { name: 'x.png', data: PNG })).status, 404);
  const malo = await a.upload(`/notes/${n.id}/attachments`, { name: 'virus.exe', data: Buffer.from([0x4d, 0x5a, 0x90, 0x00]) });
  assert.equal(malo.status, 400);

  const res = await a.upload(`/notes/${n.id}/attachments`, { name: 'Captura.png', data: PNG });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const adj = res.body.attachment;
  assert.equal(adj.name, 'Captura.png');
  assert.equal(adj.previewable, true);
  const { rows } = await pool.query(`SELECT storage_key, note_id, project_id, task_id FROM ${T.adjuntos} WHERE id = $1`, [adj.id]);
  assert.match(rows[0].storage_key, new RegExp(`^zyncro/notes/${n.id}/[0-9a-f-]{36}$`));
  assert.equal(rows[0].note_id, n.id);
  assert.ok(storage().objects.has(rows[0].storage_key));

  const lista = (await b.get('/notes')).body.items.find((x) => x.id === n.id);
  assert.equal(lista.attachments.length, 1);
  assert.equal(lista.attachments[0].id, adj.id);

  assert.equal((await b.raw(`/attachments/${adj.id}/download`)).status, 302, 'el destinatario descarga');
  assert.equal((await c.raw(`/attachments/${adj.id}/download`)).status, 404, 'quien no ve la nota, no');
  assert.equal((await b.del(`/attachments/${adj.id}`)).status, 403, 'solo quien lo subió (o Admin) lo borra');

  // Un segundo adjunto se borra suelto; el primero se va con la nota.
  const otro = (await a.upload(`/notes/${n.id}/attachments`, { name: 'notas.txt', data: Buffer.from('hola') })).body.attachment;
  assert.equal((await a.del(`/attachments/${otro.id}`)).status, 204);
  assert.equal((await a.get('/notes')).body.items.find((x) => x.id === n.id).attachments.length, 1);

  assert.equal((await b.del(`/notes/${n.id}`)).status, 403);
  assert.equal((await a.del(`/notes/${n.id}`)).status, 204);
  assert.ok(!(await ids(a)).includes(n.id));
  assert.equal((await a.raw(`/attachments/${adj.id}/download`)).status, 404);
  await new Promise((r) => setTimeout(r, 300)); // el borrado en S3 no bloquea la respuesta
  assert.ok(!storage().objects.has(rows[0].storage_key), 'el objeto se borró del almacenamiento');
});

test('un Admin puede retirar una nota global ajena; eliminar el proyecto se lleva sus notas y archivos', async () => {
  const { client: a } = await loginAs(app.url);
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const g = await nota(a, { body: 'Fuera de lugar' });
  assert.equal((await admin.del(`/notes/${g.id}`)).status, 204);

  const p = await proyecto(a);
  const n = await nota(a, { body: 'Del proyecto', projectId: p.id });
  const adj = (await a.upload(`/notes/${n.id}/attachments`, { name: 'a.png', data: PNG })).body.attachment;
  const { rows } = await pool.query(`SELECT storage_key FROM ${T.adjuntos} WHERE id = $1`, [adj.id]);
  assert.equal((await admin.del(`/projects/${p.id}`)).status, 204);
  assert.ok(!storage().objects.has(rows[0].storage_key));
  const { rows: quedan } = await pool.query(`SELECT 1 FROM ${T.notas} WHERE id = $1`, [n.id]);
  assert.equal(quedan.length, 0);
});
