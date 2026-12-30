/**
 * RF-ATT-01: lista blanca de archivos, validada por CONTENIDO (magic bytes) y
 * no solo por extensión. La extensión elige el tipo esperado; los primeros
 * bytes deben corresponder a esa familia. SVG y HTML quedan fuera a propósito
 * (pueden llevar scripts).
 */

const path = require('path');

const SIGS = {
  jpeg: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  png: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  gif: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8',
  webp: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  pdf: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
  // docx/xlsx/pptx y .zip son contenedores ZIP.
  zip: (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && [0x03, 0x05, 0x07].includes(b[2]),
  // .doc/.xls/.ppt antiguos: Compound File Binary.
  ole: (b) => b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])),
  text: (b) => isText(b),
};

const TYPES = {
  '.jpg': { mime: 'image/jpeg', sig: 'jpeg' },
  '.jpeg': { mime: 'image/jpeg', sig: 'jpeg' },
  '.png': { mime: 'image/png', sig: 'png' },
  '.gif': { mime: 'image/gif', sig: 'gif' },
  '.webp': { mime: 'image/webp', sig: 'webp' },
  '.pdf': { mime: 'application/pdf', sig: 'pdf' },
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sig: 'zip' },
  '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', sig: 'zip' },
  '.pptx': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', sig: 'zip' },
  '.doc': { mime: 'application/msword', sig: 'ole' },
  '.xls': { mime: 'application/vnd.ms-excel', sig: 'ole' },
  '.ppt': { mime: 'application/vnd.ms-powerpoint', sig: 'ole' },
  '.zip': { mime: 'application/zip', sig: 'zip' },
  '.txt': { mime: 'text/plain', sig: 'text' },
  '.csv': { mime: 'text/csv', sig: 'text' },
  '.md': { mime: 'text/markdown', sig: 'text' },
};

/** Texto UTF-8 sin bytes nulos (se tolera un carácter multibyte cortado al final). */
function isText(b) {
  if (b.length === 0) return false;
  if (b.includes(0)) return false;
  const s = b.toString('utf8');
  const bad = (s.match(/�/g) || []).length;
  return bad <= 1;
}

/** Cuántos bytes iniciales hace falta leer para decidir. */
const HEAD_BYTES = 4096;

/**
 * Devuelve { mime, ext } si el archivo está permitido, o null.
 * `head` son los primeros bytes (hasta HEAD_BYTES).
 */
function detect(filename, head) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const type = TYPES[ext];
  if (!type || !SIGS[type.sig](head)) return null;
  return { mime: type.mime, ext };
}

/** Solo imágenes y PDF se muestran inline; el resto se descarga (RNF-SEC-06). */
function isInline(mime) {
  return mime.startsWith('image/') || mime === 'application/pdf';
}

const ALLOWED_EXTENSIONS = Object.keys(TYPES);

module.exports = { detect, isInline, HEAD_BYTES, ALLOWED_EXTENSIONS };
