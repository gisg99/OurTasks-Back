const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupSchema, teardownSchema, startApp, loginAs, createUser } = require('./helpers');
const { T, pool, withTransaction } = require('../db');
const I = require('../scripts/import-trello');

let app;

before(async () => {
  await setupSchema();
  app = await startApp();
});
after(async () => {
  await app.close();
  await teardownSchema();
});

// ── Funciones puras ───────────────────────────────────────────────────

test('clave: primeras 6 letras sin acentos, saltando "Proyecto", y sin chocar', () => {
  assert.equal(I.claveBase('Monitoreo de Actores Políticos'), 'MONITO');
  assert.equal(I.claveBase('Proyecto SIIE Gubernamental'), 'SIIEGU');
  assert.equal(I.claveBase('Diseño SIIE Comercial ( DOT Media)'), 'DISENO');
  assert.equal(I.claveBase('Proyecto IA'), 'IA');
  assert.equal(I.claveBase('Proyecto'), 'PROYEC');
  assert.equal(I.claveBase('123'), 'PROY');

  const usadas = new Set(['MAQUET']);
  assert.equal(I.claveUnica('MAQUET', usadas), 'MAQUEA');
  usadas.add('MAQUEA');
  assert.equal(I.claveUnica('MAQUET', usadas), 'MAQUEB');
  assert.equal(I.claveUnica('IA', new Set(['IA'])), 'IAA');
  assert.equal(I.claveUnica('LIBRE', usadas), 'LIBRE');
});

test('fechas: el instante de Trello se convierte a día de calendario en México', () => {
  assert.equal(I.fechaMx('2026-09-29T00:00:00.000Z'), '2026-09-28', 'medianoche UTC es el día anterior');
  assert.equal(I.fechaMx('2026-09-01T14:00:00.000Z'), '2026-09-01');
  assert.equal(I.fechaMx(null), null);
});

test('título: una sola línea, sin invisibles; si pasa de 500 se corta y el texto va a la descripción', () => {
  assert.deepEqual(I.tituloTarea('10.⁠ ⁠⁠El orden es: \nUno /\nDos'), {
    title: '10. El orden es: Uno / Dos',
    description: '',
  });
  const largo = `Inicio ${'x'.repeat(600)}`;
  const r = I.tituloTarea(largo);
  assert.equal(r.title.length, 500);
  assert.ok(r.title.endsWith('…'));
  assert.equal(r.description, largo);
});

test('markdown: quita los títulos de enlace de relleno de Trello', () => {
  const md = '**link**\n\n[https://a.mx/](https://a.mx/ "‌")\n\n‌\n\n[b](https://b.mx/ "smartCard-inline")';
  assert.equal(I.limpiarMarkdown(md), '**link**\n\n[https://a.mx/](https://a.mx/)\n\n[b](https://b.mx/)');
});

test('URLs: toma las rotuladas como productivo / test; las que no son https se reportan', () => {
  const desc = [
    '**link PRODUCTIVO**',
    '',
    '[https://main.app.com/](https://main.app.com/ "‌")',
    '',
    '[admin@x.mx](mailto:admin@x.mx)',
    'clave',
    '',
    '**link TEST**',
    '',
    '[https://staging.app.com](https://staging.app.com/admin "‌")',
    '',
    'Link Diseño',
    '',
    '[https://diseno.app.com/](https://diseno.app.com/)',
  ].join('\n');
  assert.deepEqual(I.extraerUrls(desc), {
    production: 'https://main.app.com/',
    staging: 'https://staging.app.com',
    omitidas: [],
  });

  const http = I.extraerUrls('**Link PRODUCTIVO**\n[http://wifi.net/m](http://wifi.net/m)');
  assert.equal(http.production, null);
  assert.deepEqual(http.omitidas, [{ campo: 'production', url: 'http://wifi.net/m' }]);

  // Un enlace lejos del rótulo, o sin rótulo, no se toma.
  assert.deepEqual(I.extraerUrls('Productivo\n\n\n\n\n\n[x](https://lejos.mx)'), { production: null, staging: null, omitidas: [] });
  assert.deepEqual(I.extraerUrls('[x](https://staging.suelto.mx)'), { production: null, staging: null, omitidas: [] });
});

// ── Plan + inserción ──────────────────────────────────────────────────

const hex = (date) => Math.floor(new Date(date).getTime() / 1000).toString(16).padStart(8, '0');
const tid = (date, n) => `${hex(date)}${String(n).padStart(16, '0')}`;

function tableroDePrueba() {
  const card = tid('2026-08-17T15:00:00Z', 1);
  return {
    lists: [
      { id: 'l1', name: 'Proyectos PorIniciar', closed: false },
      { id: 'l2', name: 'Proyectos Terminados', closed: false },
      { id: 'l3', name: 'Actividades TI Terminadas', closed: false },
    ],
    members: [
      { id: 'm1', username: 'akarylopez2', fullName: 'Akary Lopez' },
      { id: 'm2', username: 'mariosalcido5', fullName: 'Mario Salcido' },
      { id: 'm3', username: 'juanluisgonzalez3', fullName: 'juanluis.gonzalez' },
    ],
    customFields: [
      { id: 'f1', name: 'Lider Proyecto', type: 'list', options: [{ id: 'o1', value: { text: 'Akary Lopez' } }] },
      { id: 'f2', name: 'Cliente', type: 'list', options: [{ id: 'o2', value: { text: 'Javier Colin' } }] },
    ],
    cards: [
      {
        id: card,
        idShort: 29,
        idList: 'l2',
        name: 'Monitoreo de Actores Políticos',
        desc: '**link PRODUCTIVO**\n\n[https://main.app.com/](https://main.app.com/ "‌")',
        closed: false,
        isTemplate: false,
        start: '2026-09-01T14:00:00.000Z',
        due: '2026-10-28T00:35:00.000Z',
        dateCompleted: '2026-10-26T19:32:03.598Z',
        dateLastActivity: '2026-10-26T19:32:05.835Z',
        shortUrl: 'https://trello.com/c/abc',
        idMembers: ['m1'],
        badges: { comments: 2 },
        attachments: [{ id: 'a1' }],
        customFieldItems: [
          { idCustomField: 'f1', idValue: 'o1' },
          { idCustomField: 'f2', idValue: 'o2' },
        ],
      },
      { id: tid('2026-08-18T15:00:00Z', 2), idShort: 37, idList: 'l1', name: 'Club Chivas', desc: '', closed: false, idMembers: [], badges: { comments: 0 }, dateLastActivity: '2026-11-01T00:00:00Z' },
      { id: 'c3', idShort: 16, idList: 'l1', name: 'Proyecto Minoxidil', desc: '', closed: true, idMembers: [], badges: { comments: 0 } },
      { id: 'c4', idShort: 1, idList: 'l1', name: 'plantilla para proyectos', desc: '', closed: false, isTemplate: true, idMembers: [], badges: { comments: 0 } },
      { id: 'c5', idShort: 33, idList: 'l3', name: 'Campaña Encuesta', desc: '', closed: false, idMembers: [], badges: { comments: 0 } },
    ],
    checklists: [
      {
        id: 'k2',
        idCard: card,
        name: 'Backend',
        pos: 200,
        checkItems: [
          { id: tid('2026-08-20T10:00:00Z', 12), name: 'B1 - API base', pos: 1, state: 'incomplete', due: null, idMember: 'm3' },
        ],
      },
      {
        id: 'k1',
        idCard: card,
        name: 'Fases',
        pos: 100,
        checkItems: [
          { id: tid('2026-08-20T10:00:00Z', 11), name: 'Go Live', pos: 2, state: 'complete', due: '2026-10-01T00:00:00.000Z', idMember: null },
          { id: tid('2026-08-20T10:00:00Z', 10), name: `Diseño ${'x'.repeat(300)}`, pos: 1, state: 'complete', due: null, idMember: 'm2' },
        ],
      },
    ],
    actions: [
      { id: 'x1', type: 'updateCheckItemStateOnCard', date: '2026-09-30T18:00:00.000Z', data: { checkItem: { id: tid('2026-08-20T10:00:00Z', 11), state: 'complete' } } },
      { id: 'x2', type: 'commentCard', date: '2026-09-21T19:31:00.000Z', idMemberCreator: 'm2', memberCreator: { fullName: 'Mario Salcido' }, data: { card: { id: card }, text: '**Accesos**' } },
      { id: 'x3', type: 'commentCard', date: '2026-09-22T19:31:00.000Z', idMemberCreator: 'zz', memberCreator: { fullName: 'MAGEOVA OPERATIONS' }, data: { card: { id: card }, text: 'Hola' } },
    ],
  };
}

test('importa el tablero: proyecto, grupos, tareas, asignados, comentarios; y no lo repite', async () => {
  const { user: actor, client } = await loginAs(app.url, { role: 'admin' });
  const akary = await createUser({ email: 'akary.lopez@datistics.mx', name: 'Akary' });
  const mario = await createUser({ email: 'mario.salcido@datistics.mx', name: 'Mario' });
  const usuarios = new Map([
    ['akary.lopez@datistics.mx', akary.id],
    ['mario.salcido@datistics.mx', mario.id],
  ]);
  const board = tableroDePrueba();

  const plan = I.planear(board, { usuarios, clavesUsadas: new Set(['CLUBCH']) });
  assert.deepEqual(plan.proyectos.map((p) => [p.numero, p.key, p.status]), [
    [29, 'MONITO', 'completed'],
    [37, 'CLUBCA', 'not_started'],
  ]);
  assert.deepEqual(plan.omitidas.map((o) => o.numero).sort((a, b) => a - b), [1, 16, 33]);
  assert.deepEqual(plan.sinCorreo, ['juanluis.gonzalez', '(ya no está en el tablero: zz)']);
  assert.deepEqual(plan.sinUsuario, []);

  const p = plan.proyectos[0];
  assert.equal(p.clientName, 'Javier Colin');
  assert.deepEqual(p.customFields, [{ label: 'Lider Proyecto', value: 'Akary Lopez' }]);
  assert.equal(p.urlProduction, 'https://main.app.com/');
  assert.equal(p.startDate, '2026-09-01');
  assert.equal(p.endDate, '2026-10-27');
  assert.deepEqual(p.grupos.map((g) => g.name), ['Fases', 'Backend'], 'grupos en el orden de Trello');
  assert.deepEqual(p.tareas.map((t) => [t.number, t.status, t.grupo]), [[1, 'done', 0], [2, 'done', 0], [3, 'todo', 1]]);
  assert.equal(p.tareas[0].completedAt, '2026-10-26T19:32:03.598Z', 'sin historial: fecha de término de la tarjeta');
  assert.equal(p.tareas[1].completedAt, '2026-09-30T18:00:00.000Z', 'con historial: fecha real');
  assert.equal(p.tareas[1].dueDate, '2026-09-30');
  assert.equal(p.tareas[2].asignado, null, 'sin equivalencia queda sin asignar');
  assert.deepEqual(p.miembros.sort(), [akary.id, mario.id].sort(), 'miembros de la tarjeta + asignados');

  for (const proyecto of plan.proyectos) {
    await withTransaction((c) => I.insertarProyecto(c, T, proyecto, actor.id));
  }

  const detalle = await client.get('/projects/MONITO');
  assert.equal(detalle.status, 200, JSON.stringify(detalle.body));
  const d = detalle.body.project;
  assert.equal(d.status, 'completed');
  assert.equal(d.clientName, 'Javier Colin');
  assert.deepEqual(d.customFields, [{ label: 'Lider Proyecto', value: 'Akary Lopez' }]);
  assert.equal(d.urlProduction, 'https://main.app.com/');
  assert.equal(d.description, '**link PRODUCTIVO**\n\n[https://main.app.com/](https://main.app.com/)');
  assert.deepEqual(d.stats.byStatus, { todo: 1, in_progress: 0, in_review: 0, done: 2, blocked: 0 });
  assert.equal(d.hasTasks, true);
  assert.equal((await client.get('/projects/CLUBCA')).body.project.status, 'not_started');

  const grupos = await client.get(`/projects/${d.id}/task-groups`);
  assert.deepEqual(grupos.body.items.map((g) => g.name), ['Fases', 'Backend']);

  const larga = await client.get('/tasks/MONITO-1');
  assert.equal(larga.status, 200, JSON.stringify(larga.body));
  assert.equal(larga.body.task.title.length, 307);
  assert.deepEqual(larga.body.task.assignees.map((u) => u.id), [mario.id]);
  assert.equal(larga.body.task.groupName, 'Fases');

  // La numeración sigue donde quedó la importación.
  const nueva = await client.post(`/projects/${d.id}/tasks`, { title: 'Nueva' });
  assert.equal(nueva.status, 201, JSON.stringify(nueva.body));
  assert.equal(nueva.body.task.ref, 'MONITO-4');

  const coment = await client.get(`/projects/${d.id}/comments`);
  assert.deepEqual(coment.body.items.map((c) => c.body), ['**Accesos**', '**MAGEOVA OPERATIONS (Trello):**\n\nHola']);

  // Segunda corrida: lo ya importado se detecta por la bitácora.
  const { rows } = await pool.query(
    `SELECT payload->>'trello_card' AS card FROM ${T.actividad} WHERE action = 'project.created' AND payload ? 'trello_card'`,
  );
  const otra = I.planear(board, { usuarios, yaImportadas: new Set(rows.map((r) => r.card)) });
  assert.equal(otra.proyectos.length, 0);
  assert.equal(otra.omitidas.filter((o) => o.motivo === 'ya importada').length, 2);
});

// ── Cambios de la migración 005 por la API ────────────────────────────

test('campos personalizados, estatus "Por iniciar" y títulos de hasta 500 por la API', async () => {
  const { client } = await loginAs(app.url, { role: 'admin' });
  const crea = await client.post('/projects', {
    key: 'CAMPOS',
    name: 'Con campos',
    status: 'not_started',
    custom_fields: [{ label: ' Líder ', value: 'Akary' }],
  });
  assert.equal(crea.status, 201, JSON.stringify(crea.body));
  const p = crea.body.project;
  assert.equal(p.status, 'not_started');
  assert.deepEqual(p.customFields, [{ label: 'Líder', value: 'Akary' }]);

  const edita = await client.patch(`/projects/${p.id}`, {
    custom_fields: [{ label: 'Líder', value: 'Mario' }, { label: 'Contrato', value: 'C-12' }],
  });
  assert.equal(edita.status, 200, JSON.stringify(edita.body));
  assert.deepEqual(edita.body.project.customFields, [{ label: 'Líder', value: 'Mario' }, { label: 'Contrato', value: 'C-12' }]);

  const repetido = await client.patch(`/projects/${p.id}`, {
    custom_fields: [{ label: 'Líder', value: 'a' }, { label: 'líder', value: 'b' }],
  });
  assert.equal(repetido.status, 400);
  assert.match(repetido.body.error.fields.custom_fields, /repetida/);
  assert.equal((await client.patch(`/projects/${p.id}`, { custom_fields: [{ label: 'x', value: '' }] })).status, 400);
  assert.equal((await client.patch(`/projects/${p.id}`, { custom_fields: 'no' })).status, 400);

  const vacia = await client.patch(`/projects/${p.id}`, { custom_fields: [] });
  assert.deepEqual(vacia.body.project.customFields, []);

  assert.equal((await client.post(`/projects/${p.id}/tasks`, { title: 'x'.repeat(500) })).status, 201);
  assert.equal((await client.post(`/projects/${p.id}/tasks`, { title: 'x'.repeat(501) })).status, 400);
});
