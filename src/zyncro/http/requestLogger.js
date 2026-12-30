/**
 * Logs estructurados en JSON con request id (RNF-OPS-01). Nunca se registran
 * cuerpos, cookies ni cabeceras de autenticación (RNF-SEC-05).
 */

const { randomUUID } = require('crypto');

function write(level, msg, fields) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, mod: 'zyncro', msg, ...fields });
  if (level === 'error') console.error(line);
  else console.log(line);
}

const log = {
  info: (msg, fields) => write('info', msg, fields),
  warn: (msg, fields) => write('warn', msg, fields),
  error: (msg, fields) => write('error', msg, fields),
};

function requestLogger(req, res, next) {
  const incoming = req.get('x-request-id');
  req.id = incoming && /^[\w-]{1,64}$/.test(incoming) ? incoming : randomUUID();
  res.set('X-Request-Id', req.id);

  const base = () => ({ reqId: req.id, userId: req.user?.id });
  req.log = {
    info: (msg, f) => log.info(msg, { ...base(), ...f }),
    warn: (msg, f) => log.warn(msg, { ...base(), ...f }),
    error: (msg, f) => log.error(msg, { ...base(), ...f }),
  };

  const start = process.hrtime.bigint();
  res.on('finish', () => {
    if (process.env.ZYNCRO_LOG_REQUESTS === 'false') return;
    log.info('request', {
      ...base(),
      method: req.method,
      path: req.baseUrl + req.path,
      status: res.statusCode,
      ms: Number(process.hrtime.bigint() - start) / 1e6,
    });
  });
  next();
}

module.exports = { requestLogger, log };
