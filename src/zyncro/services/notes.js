/**
 * Notas tipo post-it: quién ve qué. Un único punto de decisión, igual que
 * services/access.js para proyectos.
 *
 *   global   → todos los usuarios activos.
 *   selected → el autor y sus destinatarios.
 *   private  → solo el autor (ni siquiera un Admin).
 *
 * Si la nota es de un proyecto, además hay que tener acceso a ese proyecto:
 * así una nota "global" sobre un proyecto privado no revela que existe.
 * Sin acceso se responde 404, no 403.
 */

const { T, query } = require('../db');
const { notFound } = require('../http/errors');
const { UUID_RE, visibleProjectSql } = require('./access');

const COLORS = ['yellow', 'lilac', 'coral', 'cyan', 'green', 'pink'];
const VISIBILITIES = ['global', 'selected', 'private'];
const MAX_BODY = 2000;
const MAX_RECIPIENTS = 50;
const MAX_ATTACHMENTS = 10;

/**
 * Predicado SQL de visibilidad. `alias` es el alias de zyncro_notas;
 * `userParam`/`adminParam` son los placeholders del id del usuario y de si es
 * Admin (esto último solo cuenta para el acceso al proyecto).
 */
function visibleNoteSql(alias, userParam, adminParam) {
  return `(${alias}.deleted_at IS NULL
    AND (${alias}.author_id = ${userParam}
         OR ${alias}.visibility = 'global'
         OR (${alias}.visibility = 'selected' AND EXISTS (
               SELECT 1 FROM ${T.nota_destinatarios} nd
                WHERE nd.note_id = ${alias}.id AND nd.user_id = ${userParam})))
    AND (${alias}.project_id IS NULL OR EXISTS (
           SELECT 1 FROM ${T.proyectos} np
            WHERE np.id = ${alias}.project_id AND ${visibleProjectSql('np', userParam, adminParam)})))`;
}

/** Carga la nota si el usuario puede verla; si no, 404. */
async function loadNote(client, user, id, { forUpdate = false } = {}) {
  if (!UUID_RE.test(String(id))) throw notFound('Nota no encontrada');
  const { rows } = await (client || { query }).query(
    `SELECT n.* FROM ${T.notas} n
      WHERE n.id = $1 AND ${visibleNoteSql('n', '$2', '$3')}
      ${forUpdate ? 'FOR UPDATE OF n' : ''}`,
    [id, user.id, user.role === 'admin'],
  );
  if (!rows[0]) throw notFound('Nota no encontrada');
  return rows[0];
}

/** Solo el autor edita (texto, color, alcance, proyecto y adjuntos). */
const canEditNote = (user, note) => note.author_id === user.id;
/** Borra el autor; un Admin puede retirar cualquier nota que alcance a ver. */
const canDeleteNote = (user, note) => note.author_id === user.id || user.role === 'admin';

module.exports = {
  COLORS,
  VISIBILITIES,
  MAX_BODY,
  MAX_RECIPIENTS,
  MAX_ATTACHMENTS,
  visibleNoteSql,
  loadNote,
  canEditNote,
  canDeleteNote,
};
