/**
 * Almacenamiento S3 con endpoint propio (Supabase Storage), contra un servidor
 * HTTP local. No usa la BD ni el bucket real.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PassThrough } = require('node:stream');

test('S3 con endpoint propio: sube, firma y borra con el bucket en la ruta', async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(req.method === 'DELETE' ? 204 : 200, { ETag: '"x"' });
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const base = `http://127.0.0.1:${server.address().port}/storage/v1/s3`;
  Object.assign(process.env, {
    ZYNCRO_STORAGE: 's3',
    ZYNCRO_S3_ENDPOINT: base,
    ZYNCRO_S3_REGION: 'us-east-1',
    ZYNCRO_S3_BUCKET: 'adjuntos',
    ZYNCRO_S3_ACCESS_KEY_ID: '',
    ZYNCRO_S3_SECRET_ACCESS_KEY: '',
  });
  const { storage } = require('../services/storage');
  assert.equal(storage().isConfigured(), false, 'sin llaves no está configurado');
  process.env.ZYNCRO_S3_ACCESS_KEY_ID = 'llave';
  process.env.ZYNCRO_S3_SECRET_ACCESS_KEY = 'secreto';
  assert.equal(storage().isConfigured(), true);

  const key = 'zyncro/projects/p1/archivo';
  const body = new PassThrough();
  body.end('hola');
  await storage().upload({ key, body, contentType: 'text/plain' });
  const put = requests[0];
  assert.equal(put.method, 'PUT');
  assert.equal(put.url.split('?')[0], `/storage/v1/s3/adjuntos/${key}`);
  assert.equal(put.body.toString(), 'hola', 'el contenido llega íntegro, sin trailers de checksum');
  assert.equal(put.headers['content-type'], 'text/plain');
  assert.match(put.headers.authorization, /Credential=llave\//);

  const url = new URL(await storage().signedUrl(key, { filename: 'diseño.png', inline: true, contentType: 'image/png' }));
  assert.equal(url.origin + url.pathname, `${base}/adjuntos/${key}`);
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
  assert.equal(url.searchParams.get('response-content-type'), 'image/png');
  assert.match(url.searchParams.get('response-content-disposition'), /^inline; .*dise%C3%B1o\.png$/);

  await storage().remove(key);
  assert.equal(requests[1].method, 'DELETE');
  assert.equal(requests[1].url.split('?')[0], `/storage/v1/s3/adjuntos/${key}`);
});
