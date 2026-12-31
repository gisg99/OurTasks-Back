/**
 * Servidor standalone del backend (ambiente independiente).
 *
 * Monta ÚNICAMENTE el módulo de tareas en /api/zyncro (se conserva el prefijo
 * interno; el rebranding es solo visible en el front). Todo el middleware
 * (CORS propio, headers de seguridad, rate limit, CSRF, auth por cookie) vive
 * dentro del router del módulo, no aquí.
 *
 *   npm start                        (puerto 3000, o PORT del entorno)
 *   ZYNCRO_STORAGE=memory ...        adjuntos en memoria (efímeros)
 */

require('dotenv').config();

const http = require('http');
const express = require('express');
const { attachMundoSocket } = require('./zyncro/realtime/mundoSocket');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Confianza en el proxy (Vercel/Render/EB ponen X-Forwarded-For). El módulo
// lee la IP real para su rate limit a través de ZYNCRO_PROXY_HOPS.
app.set('trust proxy', true);

// Adjuntos en memoria (solo con ZYNCRO_STORAGE=memory): sirve los archivos
// "subidos" para ver miniaturas y descargas sin S3. Debe ir ANTES del router
// y empezar con /api/zyncro para pasar por el proxy del front.
if (process.env.ZYNCRO_STORAGE === 'memory') {
  process.env.ZYNCRO_MEMORY_STORAGE_BASE = '/api/zyncro-dev-storage';
  const { storage } = require('./zyncro/services/storage');
  app.get('/api/zyncro-dev-storage/:key', (req, res) => {
    const obj = storage().objects.get(req.params.key);
    if (!obj) return res.status(404).end();
    res.set('Content-Type', obj.contentType);
    res.set('Content-Disposition', String(req.query.disposition || 'attachment'));
    return res.send(obj.data);
  });
}

app.get('/', (req, res) => {
  res.json({ message: 'Backend running', modulos: ['/api/zyncro'] });
});

app.use('/api/zyncro', require('./zyncro/router'));

app.use((req, res) => {
  res.status(404).json({ error: 'Not Found' });
});

// http.Server explícito para poder colgar el WebSocket del mundo (Fase 2) en el
// mismo puerto, compartiendo la cookie de sesión.
const server = http.createServer(app);
const mundo = attachMundoSocket(server);

// Apagado ordenado (Render manda SIGTERM al dormir o redesplegar): devuelve las
// KiwiCoins de las manos en juego antes de salir.
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(1), 8000).unref();
  try { await mundo.shutdownGames(); } catch (err) { console.error('shutdown', err.message); }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, () => {
  console.log(`Backend escuchando en http://localhost:${PORT}`);
  console.log('  /api/zyncro');
});
