const { randomBytes, createHash } = require('crypto');

/** Token opaco para cookies y links; en BD solo se guarda su hash (RF-AUTH-04). */
function generateToken() {
  return randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

module.exports = { generateToken, hashToken };
