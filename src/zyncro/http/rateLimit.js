/**
 * RNF-SEC-04: 300 req/min por usuario autenticado. En memoria, como
 * siie/rateLimitPublico.js: con varias instancias cada una lleva su conteo.
 * El límite de login (5/15 min) es persistente y vive en routes/auth.js.
 */

const { tooMany } = require('./errors');

const WINDOW_MS = 60 * 1000;
const buckets = new Map(); // userId -> { count, resetAt }

setInterval(() => {
  const now = Date.now();
  for (const [key, b] of buckets) if (now >= b.resetAt) buckets.delete(key);
}, 5 * 60 * 1000).unref();

function userRateLimit(max = Number(process.env.ZYNCRO_API_RATE_PER_MIN) || 300) {
  return (req, res, next) => {
    if (!req.user) return next();
    const now = Date.now();
    let b = buckets.get(req.user.id);
    if (!b || now >= b.resetAt) {
      b = { count: 0, resetAt: now + WINDOW_MS };
      buckets.set(req.user.id, b);
    }
    b.count += 1;
    if (b.count > max) {
      res.set('Retry-After', String(Math.ceil((b.resetAt - now) / 1000)));
      return next(tooMany('Demasiadas peticiones, intenta en un momento'));
    }
    return next();
  };
}

module.exports = { userRateLimit };
