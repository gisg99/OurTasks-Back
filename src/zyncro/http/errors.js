/**
 * Errores de la API de Zyncro con forma única (sección 5):
 *   { "error": { "code", "message", "fields"? } }
 * RJBackend no tiene un formato común (cada módulo responde { error: string }),
 * así que se usa el del documento, solo dentro de /api/zyncro.
 */

class AppError extends Error {
  constructor(status, code, message, fields) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

const badRequest = (message, fields) => new AppError(400, 'validation_error', message, fields);
const unauthorized = (message = 'No autenticado') => new AppError(401, 'unauthorized', message);
const forbidden = (message = 'Sin permiso') => new AppError(403, 'forbidden', message);
// Sin acceso a un proyecto se responde 404, no 403 (sección 2).
const notFound = (message = 'No encontrado') => new AppError(404, 'not_found', message);
const conflict = (message, fields) => new AppError(409, 'conflict', message, fields);
const tooMany = (message) => new AppError(429, 'rate_limited', message);

/** Envuelve handlers async para que los rechazos lleguen al errorHandler. */
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function notFoundHandler(req, res) {
  drainRequest(req);
  res.status(404).json({ error: { code: 'not_found', message: 'Ruta no encontrada' } });
}

/**
 * Si la petición trae cuerpo sin leer, se vacía antes de responder.
 *
 * Importa en las subidas (RF-ATT-02): si se responde un error temprano —401 de
 * sesión vencida, 404 sin acceso, 413 por tamaño, 503 de almacenamiento— y se
 * cierra el socket mientras el navegador sigue mandando el archivo, el proxy
 * de enfrente (nginx en Elastic Beanstalk, el de Vite en local) ve un reset en
 * vez de la respuesta y lo traduce a un **502**, ocultando el error real.
 * `resume()` descarta lo que falta del cuerpo sin cargarlo en memoria.
 */
function drainRequest(req) {
  if (!req || typeof req.resume !== 'function' || req.readableEnded || req.complete) return;
  try {
    req.unpipe();
  } catch {
    // Sin pipe activo no hay nada que desconectar.
  }
  req.resume();
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  drainRequest(req);
  if (err instanceof AppError) {
    const body = { code: err.code, message: err.message };
    if (err.fields) body.fields = err.fields;
    return res.status(err.status).json({ error: body });
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'invalid_json', message: 'JSON inválido' } });
  }
  req.log?.error('unhandled_error', { message: err.message, stack: err.stack });
  return res.status(500).json({ error: { code: 'internal_error', message: 'Error interno' } });
}

module.exports = {
  AppError,
  drainRequest,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  tooMany,
  asyncHandler,
  notFoundHandler,
  errorHandler,
};
