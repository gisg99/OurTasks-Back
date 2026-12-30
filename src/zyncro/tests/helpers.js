/**
 * Infra de tests de Zyncro.
 *
 * No hay BD de desarrollo: los tests corren contra la BD del .env pero en el
 * esquema desechable `zyncro_test` (lo crea un dbadmin, con dueño el usuario
 * de la app). Cada archivo deja el esquema vacío al empezar y al terminar con
 * las migraciones down/up; nunca tocan el esquema `zyncro`. Como comparten
 * esquema, los archivos corren en serie:
 *
 *   node --test --test-concurrency=1 "src/zyncro/tests/**\/*.test.js"
 *
 * Este archivo debe requerirse ANTES que cualquier módulo de Zyncro.
 */

require('dotenv').config();

process.env.ZYNCRO_DB_SCHEMA = 'zyncro_test';
process.env.ZYNCRO_LOG_REQUESTS = 'false';
process.env.ZYNCRO_JOBS = 'false';
// Adjuntos en memoria: los tests nunca tocan el bucket real.
process.env.ZYNCRO_STORAGE = 'memory';

const express = require('express');
const { SCHEMA, pool } = require('../db');
const migrate = require('../scripts/migrate');

async function vaciarEsquema() {
  // down hasta que no quede ninguna migración aplicada.
  for (;;) {
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.zyncro_migraciones`);
    if (rows[0].n === 0) return;
    await migrate.down({ log: () => {} });
  }
}

async function setupSchema() {
  await migrate.up({ log: () => {} });
  await vaciarEsquema();
  await migrate.up({ log: () => {} });
}

async function teardownSchema() {
  await vaciarEsquema();
  await pool.end();
}

/** Levanta el router de Zyncro en un puerto efímero; devuelve { url, close }. */
async function startApp() {
  const app = express();
  app.use('/api/zyncro', require('../router'));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/api/zyncro`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Cliente HTTP con "cookie jar" de una sola cookie (zyncro_session) y la
 * cabecera anti-CSRF puesta por defecto.
 */
function client(baseUrl) {
  let cookie = null;
  async function request(method, path, body, headers = {}) {
    const h = { 'X-Requested-With': 'zyncro', ...headers };
    if (cookie) h.Cookie = cookie;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(baseUrl + path, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.getSetCookie();
    for (const c of setCookie) {
      const pair = c.split(';')[0];
      const [name, value] = pair.split('=');
      if (name === 'zyncro_session') cookie = value ? pair : null;
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers, setCookie };
  }
  /** Subida multipart (adjuntos): `file` es { name, data: Buffer, type? } o null. */
  async function upload(path, file, extraHeaders = {}) {
    const form = new FormData();
    if (file) form.append('file', new Blob([file.data], { type: file.type || 'application/octet-stream' }), file.name);
    const h = { 'X-Requested-With': 'zyncro', ...extraHeaders };
    if (cookie) h.Cookie = cookie;
    const res = await fetch(baseUrl + path, { method: 'POST', headers: h, body: form, redirect: 'manual' });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
  return {
    upload,
    /** fetch sin seguir redirecciones (para probar la descarga 302). */
    raw: (p, init = {}) =>
      fetch(baseUrl + p, {
        redirect: 'manual',
        ...init,
        headers: { ...(cookie ? { Cookie: cookie } : {}), ...(init.headers || {}) },
      }),
    get: (p, h) => request('GET', p, undefined, h),
    post: (p, b, h) => request('POST', p, b ?? {}, h),
    patch: (p, b, h) => request('PATCH', p, b ?? {}, h),
    put: (p, b, h) => request('PUT', p, b ?? {}, h),
    del: (p, h) => request('DELETE', p, undefined, h),
    get cookie() {
      return cookie;
    },
    set cookie(v) {
      cookie = v;
    },
  };
}

let seq = 0;
/** Crea un usuario directo en BD. Devuelve { id, email, password }. */
async function createUser({ role = 'member', password = 'claveSegura123', name, email, active = true } = {}) {
  const { T } = require('../db');
  const { hashPassword } = require('../services/passwords');
  seq += 1;
  const mail = email || `user${seq}.${process.pid}@zyncro.test`;
  const { rows } = await pool.query(
    `INSERT INTO ${T.usuarios} (email, name, role, password_hash, is_active)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [mail, name || `Usuario ${seq}`, role, password ? await hashPassword(password) : null, active],
  );
  return { id: rows[0].id, email: mail, password };
}

/** Crea un usuario y devuelve un cliente ya autenticado como él. */
async function loginAs(baseUrl, opts) {
  const user = await createUser(opts);
  const c = client(baseUrl);
  const res = await c.post('/auth/login', { email: user.email, password: user.password });
  if (res.status !== 200) throw new Error(`login falló: ${res.status} ${JSON.stringify(res.body)}`);
  return { user, client: c };
}

module.exports = { SCHEMA, pool, setupSchema, teardownSchema, startApp, client, createUser, loginAs };
