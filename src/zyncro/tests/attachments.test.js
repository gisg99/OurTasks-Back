const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, setupSchema, teardownSchema, startApp, client, loginAs } = require('./helpers');
const { T } = require('../db');
const { storage } = require('../services/storage');
const { retryStorageDeletes, purgeDeletedTasks } = require('../jobs');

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
const PDF = (size) => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(size - 9, 0x20)]);
const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(100, 2)]);

let keySeq = 0;
async function proyecto(c, body = {}) {
  keySeq += 1;
  const key = `AT${String.fromCharCode(65 + Math.floor(keySeq / 26))}${String.fromCharCode(65 + (keySeq % 26))}`;
  const res = await c.post('/projects', { key, name: 'Proyecto', ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.project;
}

async function filas() {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${T.adjuntos}`);
  return rows[0].n;
}

test('RF-ATT-01/03/05: sube a proyecto y tarea, guarda metadatos y llave aleatoria sin el nombre original', async () => {
  const { user, client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  const res = await c.upload(`/projects/${p.id}/attachments`, { name: 'Diseño final.png', data: PNG });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const a = res.body.attachment;
  assert.equal(a.name, 'Diseño final.png');
  assert.equal(a.mimeType, 'image/png');
  assert.equal(a.size, PNG.length);
  assert.equal(a.previewable, true);
  assert.equal(a.uploadedBy.id, user.id);

  const { rows } = await pool.query(`SELECT storage_key FROM ${T.adjuntos} WHERE id = $1`, [a.id]);
  assert.match(rows[0].storage_key, new RegExp(`^zyncro/projects/${p.id}/[0-9a-f-]{36}$`));
  assert.ok(storage().objects.get(rows[0].storage_key).data.equals(PNG), 'el contenido llega íntegro');

  const { body: { task } } = await c.post(`/projects/${p.id}/tasks`, { title: 'Con archivo' });
  const enTarea = await c.upload(`/tasks/${task.ref}/attachments`, { name: 'notas.csv', data: Buffer.from('a,b\n1,2\n') });
  assert.equal(enTarea.status, 201);
  assert.equal(enTarea.body.attachment.mimeType, 'text/csv');
  const { rows: r2 } = await pool.query(`SELECT storage_key FROM ${T.adjuntos} WHERE id = $1`, [enTarea.body.attachment.id]);
  assert.match(r2[0].storage_key, new RegExp(`^zyncro/projects/${p.id}/tasks/${task.id}/`));

  // El proyecto lista también los de sus tareas, con la tarea indicada.
  const delProyecto = (await c.get(`/projects/${p.id}/attachments`)).body.items;
  assert.deepEqual(delProyecto.map((x) => [x.name, x.task?.ref ?? null]), [
    ['notas.csv', task.ref],
    ['Diseño final.png', null],
  ]);
  const deTarea = (await c.get(`/tasks/${task.id}/attachments`)).body.items;
  assert.deepEqual(deTarea.map((x) => x.name), ['notas.csv'], 'la tarea solo lista los suyos');

  const acts = await c.get(`/tasks/${task.id}/activity`);
  assert.equal(acts.body.items[0].action, 'attachment.added');

  await c.del(`/tasks/${task.id}`);
  const trasBorrar = (await c.get(`/projects/${p.id}/attachments`)).body.items;
  assert.deepEqual(trasBorrar.map((x) => x.name), ['Diseño final.png'], 'los de tareas eliminadas no salen');
});

test('CA-10: se rechaza un archivo de 26 MB o con tipo fuera de la lista blanca (validado por contenido)', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  const antes = await filas();
  const objetos = storage().objects.size;

  const grande = await c.upload(`/projects/${p.id}/attachments`, { name: 'enorme.pdf', data: PDF(26 * 1024 * 1024) });
  assert.equal(grande.status, 413);
  assert.equal(grande.body.error.code, 'file_too_large');

  for (const [name, data] of [
    ['falsa.png', Buffer.from('esto no es una imagen, es texto')], // la extensión miente
    ['virus.exe', Buffer.from([0x4d, 0x5a, 0x90, 0x00])],
    ['dibujo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['pagina.html', Buffer.from('<html><script>alert(1)</script></html>')],
    ['binario.txt', Buffer.from([0x00, 0x01, 0x02, 0x03])],
    ['sin-extension', PNG],
    ['vacio.txt', Buffer.alloc(0)],
  ]) {
    const res = await c.upload(`/projects/${p.id}/attachments`, { name, data });
    assert.equal(res.status, 400, name);
    assert.ok(res.body.error.fields.file, name);
  }
  assert.equal((await c.upload(`/projects/${p.id}/attachments`, null)).status, 400, 'sin archivo');

  // Justo en el límite sí pasa.
  const limite = await c.upload(`/projects/${p.id}/attachments`, { name: 'limite.pdf', data: PDF(25 * 1024 * 1024) });
  assert.equal(limite.status, 201);

  assert.equal(await filas(), antes + 1, 'los rechazados no crean filas');
  assert.equal(storage().objects.size, objetos + 1, 'ni dejan objetos huérfanos');
});

test('CA-10 / RF-ATT-04: la descarga exige sesión y acceso; URL prefirmada con disposición correcta', async () => {
  const { client: c } = await loginAs(app.url);
  const { client: ajena } = await loginAs(app.url);
  const p = await proyecto(c);
  const img = (await c.upload(`/projects/${p.id}/attachments`, { name: 'foto.png', data: PNG })).body.attachment;
  const doc = (await c.upload(`/projects/${p.id}/attachments`, { name: 'Contrato ñ.docx', data: DOCX })).body.attachment;

  const anon = await client(app.url).raw(`/attachments/${img.id}/download`);
  assert.equal(anon.status, 401);
  assert.equal((await ajena.raw(`/attachments/${img.id}/download`)).status, 404);
  assert.equal((await ajena.get(`/projects/${p.id}/attachments`)).status, 404);
  assert.equal((await ajena.upload(`/projects/${p.id}/attachments`, { name: 'x.png', data: PNG })).status, 404);

  const r1 = await c.raw(`/attachments/${img.id}/download`);
  assert.equal(r1.status, 302);
  assert.match(decodeURIComponent(r1.headers.get('location')), /disposition=inline; filename="foto.png"/);
  const r2 = await c.raw(`/attachments/${doc.id}/download?json=1`);
  const { url } = await r2.json();
  assert.match(decodeURIComponent(url), /attachment; filename="Contrato _.docx"; filename\*=UTF-8''Contrato%20%C3%B1.docx/);
});

test('RF-ATT-06: borra autor o Admin; si S3 falla, queda pendiente y el job lo reintenta', async () => {
  const { client: autor } = await loginAs(app.url);
  const { client: otro } = await loginAs(app.url);
  const p = await proyecto(autor, { visibility: 'global' });
  const a = (await autor.upload(`/projects/${p.id}/attachments`, { name: 'x.png', data: PNG })).body.attachment;
  const { rows } = await pool.query(`SELECT storage_key FROM ${T.adjuntos} WHERE id = $1`, [a.id]);
  const key = rows[0].storage_key;

  assert.equal((await otro.get(`/projects/${p.id}/attachments`)).body.items[0].permissions.canDelete, false);
  assert.equal((await otro.del(`/attachments/${a.id}`)).status, 403);

  storage().failNextRemove = true;
  assert.equal((await autor.del(`/attachments/${a.id}`)).status, 204, 'no se bloquea al usuario');
  await new Promise((r) => setTimeout(r, 150));
  let { rows: st } = await pool.query(`SELECT deleted_at, storage_deleted_at FROM ${T.adjuntos} WHERE id = $1`, [a.id]);
  assert.ok(st[0].deleted_at);
  assert.equal(st[0].storage_deleted_at, null);
  assert.ok(storage().objects.has(key));
  assert.equal((await autor.raw(`/attachments/${a.id}/download`)).status, 404);

  assert.equal(await retryStorageDeletes(), 0);
  ({ rows: st } = await pool.query(`SELECT storage_deleted_at FROM ${T.adjuntos} WHERE id = $1`, [a.id]));
  assert.ok(st[0].storage_deleted_at);
  assert.ok(!storage().objects.has(key));

  const acts = await autor.get(`/projects/${p.id}/activity`);
  assert.equal(acts.body.items[0].action, 'attachment.deleted');
});

test('La purga de tareas borradas también elimina sus archivos de S3', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  const { body: { task } } = await c.post(`/projects/${p.id}/tasks`, { title: 'Vieja' });
  const a = (await c.upload(`/tasks/${task.id}/attachments`, { name: 'x.png', data: PNG })).body.attachment;
  const { rows } = await pool.query(`SELECT storage_key FROM ${T.adjuntos} WHERE id = $1`, [a.id]);
  await c.del(`/tasks/${task.id}`);
  await pool.query(`UPDATE ${T.tareas} SET deleted_at = now() - interval '31 days' WHERE id = $1`, [task.id]);
  assert.ok((await purgeDeletedTasks()) >= 1);
  assert.ok(!storage().objects.has(rows[0].storage_key));
});

/**
 * Un error antes de leer el archivo (sesión vencida, sin acceso, ruta mala) se
 * responde con su status real aunque el cuerpo siga en vuelo. Si en vez de eso
 * se cerrara el socket a medias, el proxy de enfrente (nginx, Vite) lo
 * traduciría a un 502 y el usuario no vería nunca el error verdadero.
 */
test('un error temprano en una subida grande responde su status real, no un corte de conexión', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  const grande = { name: 'grande.png', data: Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024, 1)]) };

  const anonimo = client(app.url);
  const sinSesion = await anonimo.upload(`/projects/${p.id}/attachments`, grande);
  assert.equal(sinSesion.status, 401, JSON.stringify(sinSesion.body));
  assert.equal(sinSesion.body.error.code, 'unauthorized');

  const ajeno = await c.upload('/projects/00000000-0000-4000-8000-000000000000/attachments', grande);
  assert.equal(ajeno.status, 404, JSON.stringify(ajeno.body));

  const rutaMala = await c.upload('/no-existe', grande);
  assert.equal(rutaMala.status, 404, JSON.stringify(rutaMala.body));

  // Y el servidor sigue atendiendo con normalidad.
  const ok = await c.upload(`/projects/${p.id}/attachments`, { name: 'ok.png', data: PNG });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
});

/**
 * Si el stream de subida falla (el SDK destruye el cuerpo al abortar), antes
 * salía un 'error' sin escuchar → uncaughtException → el proceso se caía y el
 * proxy devolvía 502. Ahora es un 503 y el servidor sigue vivo.
 */
test('un fallo del stream de subida da 503 y no tumba el proceso', async () => {
  const { client: c } = await loginAs(app.url);
  const p = await proyecto(c);
  const antes = await filas();

  const real = storage().upload;
  storage().upload = ({ body }) =>
    new Promise((_resolve, reject) => {
      setTimeout(() => {
        body.destroy(new Error('fallo simulado del stream'));
        setTimeout(() => reject(new Error('fallo simulado del stream')), 20);
      }, 20);
    });
  try {
    const roto = await c.upload(`/projects/${p.id}/attachments`, {
      name: 'roto.png',
      data: Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024, 1)]),
    });
    assert.equal(roto.status, 503, JSON.stringify(roto.body));
    assert.equal(roto.body.error.code, 'storage_error');
  } finally {
    storage().upload = real;
  }

  // Sin fila en BD y el servidor sigue aceptando subidas.
  assert.equal(await filas(), antes);
  const ok = await c.upload(`/projects/${p.id}/attachments`, { name: 'despues.png', data: PNG });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
});
