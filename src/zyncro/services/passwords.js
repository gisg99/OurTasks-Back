const bcrypt = require('bcryptjs');

// RF-USR-01: bcrypt con cost >= 12.
const BCRYPT_COST = 12;
const MIN_LENGTH = 10;

function hashPassword(plain) {
  return bcrypt.hash(plain, BCRYPT_COST);
}

function verifyPassword(plain, hash) {
  if (!hash) return Promise.resolve(false);
  return bcrypt.compare(plain, hash);
}

module.exports = { hashPassword, verifyPassword, MIN_LENGTH };
