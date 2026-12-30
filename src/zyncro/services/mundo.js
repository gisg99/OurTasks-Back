/**
 * Oficina Virtual (Fase 1): apariencia del personaje (paper-doll).
 *
 * Las piezas se guardan como claves de asset ('hair_03', 'clothes_02', …). El
 * catálogo real vive en el front (public/world/manifest.json); aquí solo se
 * valida el formato de la clave, no que el archivo exista.
 */

const { v, optional } = require('./validation');

const KEY = { min: 1, max: 40, pattern: /^[a-z][a-z0-9_]{0,39}$/, patternMessage: 'Clave de asset inválida' };
const COLOR = { min: 7, max: 7, pattern: /^#[0-9a-fA-F]{6}$/, patternMessage: 'Color inválido' };

// Un personaje recién creado no va "en ropa interior": trae ropa y zapatos.
const DEFAULTS = Object.freeze({
  body: 'body_01',
  face: 'face_01',
  hair: null,
  clothes: 'clothes_01',
  shoes: 'shoes_01',
  hair_color: null,
  clothes_color: null,
  shoes_color: null,
  name_color: null,
});

const RULES = {
  body: v.string(KEY),
  face: optional(v.string(KEY)),
  hair: optional(v.string(KEY)),
  clothes: optional(v.string(KEY)),
  shoes: optional(v.string(KEY)),
  hair_color: optional(v.string(COLOR)),
  clothes_color: optional(v.string(COLOR)),
  shoes_color: optional(v.string(COLOR)),
  name_color: optional(v.string(COLOR)),
};

/**
 * Fila de BD → objeto para el front. Si NO hay fila (usuario sin personaje
 * aún), se devuelven los DEFAULTS. Si hay fila, se respeta tal cual: un `null`
 * en una pieza significa "sin esa pieza" (p. ej. calvo), no se repuebla.
 */
function serialize(row) {
  if (!row) {
    return {
      body: DEFAULTS.body,
      face: DEFAULTS.face,
      hair: DEFAULTS.hair,
      clothes: DEFAULTS.clothes,
      shoes: DEFAULTS.shoes,
      hairColor: DEFAULTS.hair_color,
      clothesColor: DEFAULTS.clothes_color,
      shoesColor: DEFAULTS.shoes_color,
      nameColor: DEFAULTS.name_color,
    };
  }
  return {
    body: row.body || DEFAULTS.body,
    face: row.face ?? null,
    hair: row.hair ?? null,
    clothes: row.clothes ?? null,
    shoes: row.shoes ?? null,
    hairColor: row.hair_color ?? null,
    clothesColor: row.clothes_color ?? null,
    shoesColor: row.shoes_color ?? null,
    nameColor: row.name_color ?? null,
  };
}

module.exports = { RULES, DEFAULTS, serialize };
