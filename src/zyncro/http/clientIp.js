/**
 * IP del cliente para el bloqueo por intentos (RF-AUTH-06).
 *
 * El primer valor de X-Forwarded-For lo controla el cliente, así que no sirve
 * para limitar. Con ZYNCRO_PROXY_HOPS = número de proxies de confianza delante
 * de Node, se toma el valor que agregó el más externo. En Elastic Beanstalk
 * (ALB + nginx) son 2. Con 0 (default) se usa la IP del socket.
 */
function clientIp(req) {
  const hops = Number(process.env.ZYNCRO_PROXY_HOPS) || 0;
  const socketIp = req.socket?.remoteAddress || 'unknown';
  if (hops <= 0) return socketIp;
  const chain = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return chain[chain.length - hops] || chain[0] || socketIp;
}

module.exports = { clientIp };
