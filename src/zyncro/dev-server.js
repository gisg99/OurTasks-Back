// ─────────────────────────────────────────────────────────────────────
// Runner LIGERO solo para Zyncro (mismo patrón que src/actores/dev-server.js).
//
// src/index.js levanta todos los módulos y sus crons; para desarrollar el
// front de Zyncro basta con /api/zyncro. El front (Vite) hace proxy a este
// puerto, así que la cookie de sesión funciona igual que en producción.
//
//   node src/zyncro/dev-server.js                 (puerto 3000)
//   ZYNCRO_DEV_PORT=4100 node src/zyncro/dev-server.js
//
// OJO: usa la BD del .env, que es producción. Para probar sin datos reales:
//   ZYNCRO_DB_SCHEMA=zyncro_test node src/zyncro/dev-server.js
// ─────────────────────────────────────────────────────────────────────
require('dotenv').config();

const express = require('express');
const { SCHEMA } = require('./db');

const app = express();
const PORT = Number(process.env.ZYNCRO_DEV_PORT) || 3000;

// Solo con ZYNCRO_STORAGE=memory: sirve los adjuntos "subidos" en memoria,
// para ver miniaturas y descargas sin tocar S3. Pasa por el proxy de Vite
// porque empieza con /api/zyncro.
if (process.env.ZYNCRO_STORAGE === 'memory') {
  process.env.ZYNCRO_MEMORY_STORAGE_BASE = '/api/zyncro-dev-storage';
  const { storage } = require('./services/storage');
  app.get('/api/zyncro-dev-storage/:key', (req, res) => {
    const obj = storage().objects.get(req.params.key);
    if (!obj) return res.status(404).end();
    res.set('Content-Type', obj.contentType);
    res.set('Content-Disposition', String(req.query.disposition || 'attachment'));
    return res.send(obj.data);
  });
}

app.use('/api/zyncro', require('./router'));

app.listen(PORT, () => {
  console.log(`Zyncro dev server en http://localhost:${PORT}/api/zyncro (esquema ${SCHEMA})`);
});
