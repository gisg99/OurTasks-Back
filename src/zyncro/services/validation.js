/**
 * Validación de entrada sin dependencias nuevas (RNF-INT-04).
 *
 *   const data = validate(req.body, { name: v.string({ min: 2, max: 100 }) }, { partial: true });
 *
 * Cada regla recibe el valor crudo y devuelve el normalizado, o lanza
 * FieldError. Los errores se juntan por campo en un 400 con `fields`.
 * Con partial, los campos ausentes se omiten (para PATCH); `null` explícito
 * llega a la regla, que decide si lo admite.
 */

const { badRequest } = require('../http/errors');

class FieldError extends Error {}

const fail = (msg) => {
  throw new FieldError(msg);
};

const optional = (rule) => (raw) => (raw === null || raw === undefined || raw === '' ? null : rule(raw));

const v = {
  string({ min = 0, max = Infinity, trim = true, pattern, patternMessage } = {}) {
    return (raw) => {
      if (typeof raw !== 'string') fail('Debe ser texto');
      const s = trim ? raw.trim() : raw;
      if (s.length < min) fail(min <= 1 ? 'Es obligatorio' : `Mínimo ${min} caracteres`);
      if (s.length > max) fail(`Máximo ${max} caracteres`);
      if (pattern && !pattern.test(s)) fail(patternMessage || 'Formato inválido');
      return s;
    };
  },

  email() {
    return (raw) => {
      const s = v.string({ min: 3, max: 254 })(raw);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) fail('Email inválido');
      return s;
    };
  },

  enumOf(values) {
    return (raw) => {
      if (!values.includes(raw)) fail(`Debe ser uno de: ${values.join(', ')}`);
      return raw;
    };
  },

  boolean() {
    return (raw) => {
      if (typeof raw !== 'boolean') fail('Debe ser true o false');
      return raw;
    };
  },

  /** Fecha de calendario YYYY-MM-DD (RNF-DATA-02). */
  date() {
    return (raw) => {
      if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) fail('Fecha inválida (YYYY-MM-DD)');
      const d = new Date(`${raw}T00:00:00Z`);
      if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) fail('Fecha inválida');
      return raw;
    };
  },

  httpsUrl({ max = 2000 } = {}) {
    return (raw) => {
      const s = v.string({ min: 1, max })(raw);
      let url;
      try {
        url = new URL(s);
      } catch {
        fail('URL inválida');
      }
      if (url.protocol !== 'https:') fail('Debe empezar con https://');
      return s;
    };
  },
};

function validate(body, rules, { partial = false } = {}) {
  const src = body && typeof body === 'object' ? body : {};
  const out = {};
  const fields = {};
  for (const [key, rule] of Object.entries(rules)) {
    if (partial && !(key in src)) continue;
    try {
      out[key] = rule(src[key]);
    } catch (err) {
      if (!(err instanceof FieldError)) throw err;
      fields[key] = err.message;
    }
  }
  if (Object.keys(fields).length > 0) throw badRequest('Datos inválidos', fields);
  return out;
}

/** Paginación ?page=&pageSize= (máx. 100), sección 5. */
function pagination(q) {
  const page = Math.max(1, Number.parseInt(q.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(q.pageSize, 10) || 25));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/** Escapa % y _ para usar texto del usuario dentro de un ILIKE. */
function likeEscape(s) {
  return String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
}

module.exports = { v, optional, validate, FieldError, fail, pagination, likeEscape };
