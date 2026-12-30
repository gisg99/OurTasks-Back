const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setupSchema, teardownSchema, startApp } = require('./helpers');

/** Las migraciones que existen en src/zyncro/sql, en orden (sin lista a mano). */
function migracionesEsperadas() {
  return fs
    .readdirSync(path.join(__dirname, '..', 'sql'))
    .filter((f) => /^\d{3}_.+\.up\.sql$/.test(f))
    .map((f) => f.replace(/\.up\.sql$/, ''))
    .sort();
}

let app;

before(async () => {
  await setupSchema();
  app = await startApp();
});

after(async () => {
  await app.close();
  await teardownSchema();
});

test('GET /health responde ok con las migraciones aplicadas', async () => {
  const res = await fetch(`${app.url}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.db, 'ok');
  assert.deepEqual(body.migraciones, migracionesEsperadas());
});

test('responde con request id y cabeceras de seguridad (RNF-OPS-01, RNF-SEC-06)', async () => {
  const res = await fetch(`${app.url}/health`, { headers: { 'X-Request-Id': 'abc-123' } });
  assert.equal(res.headers.get('x-request-id'), 'abc-123');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('strict-transport-security'), /max-age=/);
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
});

test('sin sesión, cualquier ruta privada (o inexistente) responde 401 con la forma de error única', async () => {
  const res = await fetch(`${app.url}/no-existe`);
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: { code: 'unauthorized', message: 'No autenticado' } });
});
