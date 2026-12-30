const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, setupSchema, teardownSchema, startApp, client, createUser, loginAs } = require('./helpers');
const { T } = require('../db');

let app;

before(async () => {
  await setupSchema();
  app = await startApp();
});

after(async () => {
  await app.close();
  await teardownSchema();
});

test('RF-AUTH-01/03: login con email sin distinguir mayúsculas y cookie segura', async () => {
  const u = await createUser({ email: 'Mixto@Zyncro.test' });
  const c = client(app.url);
  const res = await c.post('/auth/login', { email: 'mixto@ZYNCRO.test', password: u.password });
  assert.equal(res.status, 200);
  assert.equal(res.body.user.id, u.id);
  assert.equal(res.body.user.passwordHash, undefined);

  const cookie = res.setCookie.find((s) => s.startsWith('zyncro_session='));
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Secure/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Path=\/api\/zyncro/);

  const me = await c.get('/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, 'Mixto@Zyncro.test');

  const { rows } = await pool.query(`SELECT token_hash FROM ${T.sesiones} WHERE user_id = $1`, [u.id]);
  assert.notEqual(rows[0].token_hash, c.cookie.split('=')[1], 'en BD solo se guarda el hash');
});

test('RF-AUTH-01: mismo error genérico para contraseña mala, email inexistente o usuario sin activar', async () => {
  const u = await createUser();
  const pendiente = await createUser({ password: null });
  const c = client(app.url);
  for (const body of [
    { email: u.email, password: 'incorrecta123' },
    { email: 'nadie@zyncro.test', password: 'loquesea12345' },
    { email: pendiente.email, password: 'loquesea12345' },
  ]) {
    const res = await c.post('/auth/login', body);
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: { code: 'unauthorized', message: 'Credenciales inválidas' } });
  }
});

test('RNF-SEC-02: peticiones que modifican sin X-Requested-With se rechazan', async () => {
  const u = await createUser();
  const res = await fetch(`${app.url}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: u.email, password: u.password }),
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, 'csrf');
});

test('RF-AUTH-02: logout invalida la sesión en servidor', async () => {
  const { client: c } = await loginAs(app.url);
  const robada = c.cookie;
  assert.equal((await c.post('/auth/logout')).status, 204);
  assert.equal(c.cookie, null);

  const otro = client(app.url);
  otro.cookie = robada;
  assert.equal((await otro.get('/me')).status, 401);
});

test('RF-AUTH-03: la sesión expira por inactividad', async () => {
  const { user, client: c } = await loginAs(app.url);
  await pool.query(`UPDATE ${T.sesiones} SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [user.id]);
  assert.equal((await c.get('/me')).status, 401);
});

test('RF-AUTH-03: el uso extiende la expiración (ventana deslizante)', async () => {
  const { user, client: c } = await loginAs(app.url);
  await pool.query(
    `UPDATE ${T.sesiones} SET last_seen_at = now() - interval '2 days', expires_at = now() + interval '5 days'
      WHERE user_id = $1`,
    [user.id],
  );
  const res = await c.get('/me');
  assert.equal(res.status, 200);
  assert.ok(res.setCookie.some((s) => s.startsWith('zyncro_session=')), 'renueva la cookie');
  const { rows } = await pool.query(
    `SELECT expires_at > now() + interval '6 days' AS extendida FROM ${T.sesiones} WHERE user_id = $1`,
    [user.id],
  );
  assert.equal(rows[0].extendida, true);
});

test('CA-02: tras 5 fallos el sexto intento se rechaza 15 min aunque la contraseña sea correcta', async () => {
  process.env.ZYNCRO_PROXY_HOPS = '1';
  try {
    const u = await createUser();
    const c = client(app.url);
    const ip = { 'X-Forwarded-For': '203.0.113.7' };
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await c.post('/auth/login', { email: u.email, password: 'mala-clave-123' }, ip)).status, 401);
    }
    const bloqueado = await c.post('/auth/login', { email: u.email, password: u.password }, ip);
    assert.equal(bloqueado.status, 429);
    assert.equal(bloqueado.body.error.code, 'rate_limited');

    // El bloqueo es por email+IP: desde otra IP sí entra.
    const otraIp = await client(app.url).post(
      '/auth/login',
      { email: u.email, password: u.password },
      { 'X-Forwarded-For': '198.51.100.9' },
    );
    assert.equal(otraIp.status, 200);

    // Pasados 15 min desde el último fallo, vuelve a entrar.
    await pool.query(
      `UPDATE ${T.intentos_login} SET created_at = created_at - interval '16 minutes' WHERE lower(email) = lower($1)`,
      [u.email],
    );
    assert.equal((await c.post('/auth/login', { email: u.email, password: u.password }, ip)).status, 200);
  } finally {
    delete process.env.ZYNCRO_PROXY_HOPS;
  }
});

test('CA-02: 5 fallos espaciados más de 15 min no bloquean', async () => {
  process.env.ZYNCRO_PROXY_HOPS = '1';
  try {
    const u = await createUser();
    const c = client(app.url);
    const ip = { 'X-Forwarded-For': '203.0.113.50' };
    for (let i = 0; i < 4; i += 1) await c.post('/auth/login', { email: u.email, password: 'mala-clave-123' }, ip);
    await pool.query(
      `UPDATE ${T.intentos_login} SET created_at = created_at - interval '20 minutes' WHERE lower(email) = lower($1)`,
      [u.email],
    );
    await c.post('/auth/login', { email: u.email, password: 'mala-clave-123' }, ip);
    assert.equal((await c.post('/auth/login', { email: u.email, password: u.password }, ip)).status, 200);
  } finally {
    delete process.env.ZYNCRO_PROXY_HOPS;
  }
});

test('CA-01: el invitado define su contraseña, puede entrar y el link ya no sirve', async () => {
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const inv = await admin.post('/users/invite', { email: 'nuevo@zyncro.test', name: 'Nuevo Usuario' });
  assert.equal(inv.status, 201);
  assert.equal(inv.body.user.pendingInvite, true);
  assert.equal(inv.body.user.role, 'member');
  const token = inv.body.link.split('/invite/')[1];
  assert.ok(token);
  const horas = (new Date(inv.body.expiresAt) - Date.now()) / 36e5;
  // Margen de 1 min: el reloj de la BD y el de quien corre los tests no coinciden exacto.
  assert.ok(Math.abs(horas - 72) < 1 / 60, `vigencia de 72 h, fue ${horas}`);

  const anon = client(app.url);
  assert.equal((await anon.post('/auth/login', { email: 'nuevo@zyncro.test', password: 'cualquiera123' })).status, 401);

  const info = await anon.get(`/auth/token/invite/${token}`);
  assert.equal(info.status, 200);
  assert.equal(info.body.name, 'Nuevo Usuario');

  const corta = await anon.post('/auth/accept-invite', { token, password: 'corta' });
  assert.equal(corta.status, 400);
  assert.ok(corta.body.error.fields.password);

  assert.equal((await anon.post('/auth/accept-invite', { token, password: 'MiClaveNueva2026' })).status, 204);
  assert.equal((await anon.post('/auth/login', { email: 'nuevo@zyncro.test', password: 'MiClaveNueva2026' })).status, 200);

  const reuso = await client(app.url).post('/auth/accept-invite', { token, password: 'OtraClave20261' });
  assert.equal(reuso.status, 400);
  assert.equal(reuso.body.error.code, 'invalid_token');
  assert.equal((await client(app.url).get(`/auth/token/invite/${token}`)).status, 400);
});

test('RF-AUTH-07: una invitación vencida no sirve; el Admin puede regenerarla', async () => {
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const inv = await admin.post('/users/invite', { email: 'vencido@zyncro.test', name: 'Vencido' });
  const token = inv.body.link.split('/invite/')[1];
  await pool.query(`UPDATE ${T.tokens_auth} SET expires_at = now() - interval '1 minute' WHERE user_id = $1`, [inv.body.user.id]);
  assert.equal((await client(app.url).post('/auth/accept-invite', { token, password: 'ClaveValida2026' })).status, 400);

  const nuevo = await admin.post(`/users/${inv.body.user.id}/reset-link`);
  assert.equal(nuevo.status, 201);
  assert.equal(nuevo.body.type, 'invite');
  const token2 = nuevo.body.link.split('/invite/')[1];
  assert.equal((await client(app.url).post('/auth/accept-invite', { token: token2, password: 'ClaveValida2026' })).status, 204);
});

test('RF-AUTH-04: el Admin genera un link de reseteo de 60 min, de un solo uso, que cierra sesiones', async () => {
  const { client: admin } = await loginAs(app.url, { role: 'admin' });
  const { user, client: victima } = await loginAs(app.url);

  // /forgot no revela si el email existe.
  const f1 = await client(app.url).post('/auth/forgot', { email: user.email });
  const f2 = await client(app.url).post('/auth/forgot', { email: 'noexiste@zyncro.test' });
  assert.equal(f1.status, 202);
  assert.deepEqual(f1.body, f2.body);

  const viejo = await admin.post(`/users/${user.id}/reset-link`);
  const link = await admin.post(`/users/${user.id}/reset-link`);
  assert.equal(link.body.type, 'reset');
  const minutos = (new Date(link.body.expiresAt) - Date.now()) / 6e4;
  assert.ok(Math.abs(minutos - 60) < 1, `vigencia de 60 min, fue ${minutos}`);
  const token = link.body.link.split('/reset/')[1];

  const tokenViejo = viejo.body.link.split('/reset/')[1];
  assert.equal(
    (await client(app.url).post('/auth/reset', { token: tokenViejo, password: 'NuevaClave2026' })).status,
    400,
    'generar un link nuevo invalida el anterior',
  );

  assert.equal((await client(app.url).post('/auth/reset', { token, password: 'NuevaClave2026' })).status, 204);
  assert.equal((await victima.get('/me')).status, 401, 'cierra las sesiones abiertas');
  assert.equal((await client(app.url).post('/auth/login', { email: user.email, password: user.password })).status, 401);
  assert.equal((await client(app.url).post('/auth/login', { email: user.email, password: 'NuevaClave2026' })).status, 200);
  assert.equal((await client(app.url).post('/auth/reset', { token, password: 'OtraClave20261' })).status, 400);
});

test('RF-AUTH-05: cambiar contraseña pide la actual y cierra las demás sesiones', async () => {
  const user = await createUser();
  const a = client(app.url);
  const b = client(app.url);
  await a.post('/auth/login', { email: user.email, password: user.password });
  await b.post('/auth/login', { email: user.email, password: user.password });

  const mala = await a.patch('/me/password', { current_password: 'noEsLaActual1', new_password: 'NuevaClave2026' });
  assert.equal(mala.status, 400);
  assert.ok(mala.body.error.fields.current_password);

  const ok = await a.patch('/me/password', { current_password: user.password, new_password: 'NuevaClave2026' });
  assert.equal(ok.status, 204);
  assert.equal((await a.get('/me')).status, 200, 'la sesión actual sigue');
  assert.equal((await b.get('/me')).status, 401, 'las demás se cierran');
});
