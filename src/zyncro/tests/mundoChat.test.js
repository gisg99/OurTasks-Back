const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocket } = require('ws');
const { setupSchema, teardownSchema, startApp, loginAs } = require('./helpers');
const { addMessage } = require('../services/mundoChat');
const { attachMundoSocket } = require('../realtime/mundoSocket');

let app;
let server;
let wss;
const sockets = [];

before(async () => {
  await setupSchema();
  app = await startApp();
  server = http.createServer();
  wss = attachMundoSocket(server, { error: () => {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});

after(async () => {
  const closed = sockets.map((ws) => new Promise((resolve) => { ws.on('close', resolve); ws.terminate(); }));
  await Promise.all(closed);
  await new Promise((resolve) => setTimeout(resolve, 200)); // guarda la última posición
  wss.close();
  server.close();
  await app.close();
  await teardownSchema();
});

/** Entra al mundo; next(tipo) espera el siguiente mensaje de ese tipo. */
async function enter(c) {
  const { body } = await c.post('/mundo/ws-ticket');
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/zyncro/mundo/ws?ticket=${body.ticket}`);
  sockets.push(ws);
  const inbox = [];
  let wake = () => {};
  ws.on('message', (raw) => { inbox.push(JSON.parse(raw)); wake(); });
  const next = async (type) => {
    for (;;) {
      const i = inbox.findIndex((m) => m.type === type);
      if (i >= 0) return inbox.splice(i, 1)[0];
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no llegó ${type}`)), 5000);
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  };
  return { send: (m) => ws.send(JSON.stringify(m)), next };
}

test('el chat se guarda, se pagina de 25 en 25 y es uno solo para oficina y casino', async () => {
  const { user, client: c } = await loginAs(app.url, { name: 'Ana' });
  for (let i = 1; i <= 59; i += 1) await addMessage({ id: user.id, name: 'Ana' }, `m${i}`);

  const w = await enter(c);
  const welcome = await w.next('welcome');
  assert.deepEqual(welcome.messages.map((m) => m.text), Array.from({ length: 25 }, (_, i) => `m${i + 35}`));
  assert.equal(welcome.hasMore, true);

  w.send({ type: 'chat', text: '  m60  ' });
  const live = await w.next('chat');
  assert.equal(live.text, 'm60');
  assert.equal(live.id, user.id);
  assert.equal(live.name, 'Ana');
  assert.ok(live.msgId > welcome.messages.at(-1).msgId);
  assert.ok(Math.abs(live.ts - Date.now()) < 60000);

  const p2 = (await c.get(`/mundo/chat?before=${welcome.messages[0].msgId}`)).body;
  assert.deepEqual([p2.messages.length, p2.messages[0].text, p2.messages.at(-1).text, p2.hasMore], [25, 'm10', 'm34', true]);
  const p3 = (await c.get(`/mundo/chat?before=${p2.messages[0].msgId}`)).body;
  assert.deepEqual([p3.messages.length, p3.messages[0].text, p3.hasMore], [9, 'm1', false]);

  w.send({ type: 'room', room: 'casino' });
  assert.equal((await w.next('roomState')).room, 'casino');
  const { client: c2 } = await loginAs(app.url, { name: 'Beto' });
  const w2 = await enter(c2);
  assert.equal((await w2.next('welcome')).messages.at(-1).text, 'm60');
  w.send({ type: 'chat', text: 'desde el casino' });
  assert.equal((await w2.next('chat')).text, 'desde el casino', 'llega a quien está en la oficina');
  w2.send({ type: 'chat', text: 'desde la oficina' });
  await w.next('chat'); // el propio
  assert.equal((await w.next('chat')).text, 'desde la oficina', 'y al revés');
});

test('el historial exige sesión y valida el cursor', async () => {
  const { client } = require('./helpers');
  assert.equal((await client(app.url).get('/mundo/chat')).status, 401);
  const { client: c } = await loginAs(app.url);
  for (const q of ['?before=abc', '?before=1&before=2']) {
    assert.equal((await c.get(`/mundo/chat${q}`)).status, 400, q);
  }
});
