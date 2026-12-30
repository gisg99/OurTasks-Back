/**
 * Cabeceras de seguridad (RNF-SEC-06) aplicadas solo al router de Zyncro
 * (RNF-INT-03). La API solo responde JSON o redirige a S3, así que la CSP
 * puede ser la más cerrada.
 */
function securityHeaders(req, res, next) {
  res.set({
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  });
  next();
}

module.exports = { securityHeaders };
