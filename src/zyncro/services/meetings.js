/**
 * Agenda: reuniones (tablas zyncro_reunion*, ver sql/008_agenda.up.sql). Aquí
 * viven acceso, validación y serialización.
 *
 * Acceso "solo participantes": Admin, quien la creó y sus integrantes. Sin
 * acceso se responde 404, no 403, igual que en proyectos y sprints.
 *
 *   Ver / comentar    → cualquier participante.
 *   Editar / eliminar → Admin o quien la creó.
 */

const { T, query } = require('../db');
const { v, optional, fail } = require('./validation');
const { serializeBasic } = require('./users');
const { UUID_RE, visibleProjectSql } = require('./access');
const { badRequest, notFound } = require('../http/errors');

const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

const USER_JSON = (a) => `json_build_object('id', ${a}.id, 'name', ${a}.name, 'role', ${a}.role,
  'github_username', ${a}.github_username)`;

/** Instante ISO 8601 con zona explícita ("…Z" o "…-06:00"). */
function instant() {
  return (raw) => {
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(raw)) {
      fail('Fecha y hora inválidas');
    }
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) fail('Fecha y hora inválidas');
    return d;
  };
}

function memberIds() {
  return (raw) => {
    if (!Array.isArray(raw) || raw.length === 0) fail('Agrega al menos un integrante');
    if (raw.length > 200) fail('Máximo 200 integrantes');
    if (raw.some((id) => typeof id !== 'string' || !UUID_RE.test(id))) fail('Contiene ids inválidos');
    return [...new Set(raw.map((id) => id.toLowerCase()))];
  };
}

const rules = {
  title: v.string({ min: 1, max: 200 }),
  reason: (raw) => (raw === null || raw === undefined ? '' : v.string({ max: 5000 })(raw)),
  link: v.httpsUrl(),
  starts_at: instant(),
  ends_at: instant(),
  project_id: optional(v.string({ pattern: UUID_RE, patternMessage: 'Proyecto inválido' })),
  member_ids: memberIds(),
};

function checkSchedule(start, end) {
  if (end <= start) throw badRequest('Datos inválidos', { ends_at: 'Debe ser posterior al inicio' });
  if (end - start > MAX_DURATION_MS) throw badRequest('Datos inválidos', { ends_at: 'Máximo 24 horas' });
}

/** Predicado SQL de visibilidad (alias de zyncro_reuniones). */
function visibleMeetingSql(alias, userParam, adminParam) {
  return `(${adminParam}::boolean
    OR ${alias}.created_by = ${userParam}
    OR EXISTS (SELECT 1 FROM ${T.reunion_integrantes} ri
                WHERE ri.meeting_id = ${alias}.id AND ri.user_id = ${userParam}))`;
}

/**
 * SELECT común de listado y detalle; $1 = id del usuario, $2 = ¿es Admin?
 * El proyecto va null si quien consulta no puede verlo, para no revelar el
 * nombre de un proyecto privado a los demás integrantes.
 */
const MEETING_SELECT = `
  SELECT m.*, ${USER_JSON('c')} AS creator,
         CASE WHEN p.id IS NOT NULL AND ${visibleProjectSql('p', '$1', '$2')}
              THEN json_build_object('id', p.id, 'key', p.key, 'name', p.name, 'color', p.color, 'status', p.status)
         END AS project,
         (SELECT coalesce(json_agg(${USER_JSON('u')} ORDER BY lower(u.name), u.id), '[]'::json)
            FROM ${T.reunion_integrantes} ri JOIN ${T.usuarios} u ON u.id = ri.user_id
           WHERE ri.meeting_id = m.id) AS members
    FROM ${T.reuniones} m
    JOIN ${T.usuarios} c ON c.id = m.created_by
    LEFT JOIN ${T.proyectos} p ON p.id = m.project_id`;

const viewer = (user) => [user.id, user.role === 'admin'];

const canEditMeeting = (user, meeting) => user.role === 'admin' || meeting.created_by === user.id;

/**
 * Carga la reunión con todo lo que se serializa y verifica acceso; 404 si no.
 * Con `lock` bloquea la fila (dentro de una transacción).
 */
async function canAccessMeeting(user, id, client = { query }, { lock = false } = {}) {
  if (!UUID_RE.test(String(id))) throw notFound('Reunión no encontrada');
  const { rows } = await client.query(
    `${MEETING_SELECT} WHERE m.id = $3 AND ${visibleMeetingSql('m', '$1', '$2')}${lock ? ' FOR UPDATE OF m' : ''}`,
    [...viewer(user), id],
  );
  if (!rows[0]) throw notFound('Reunión no encontrada');
  return rows[0];
}

/** Reuniones visibles que tocan el rango [from, to). */
async function listMeetings(user, from, to) {
  const { rows } = await query(
    `${MEETING_SELECT}
      WHERE m.starts_at < $4 AND m.ends_at > $3 AND ${visibleMeetingSql('m', '$1', '$2')}
      ORDER BY m.starts_at, m.ends_at, m.id`,
    [...viewer(user), from, to],
  );
  return rows;
}

/** Deja la lista de integrantes exactamente como `ids`; los nuevos deben estar activos. */
async function replaceMembers(client, meetingId, ids, actorId) {
  await client.query(
    `DELETE FROM ${T.reunion_integrantes} WHERE meeting_id = $1 AND user_id <> ALL($2::uuid[])`,
    [meetingId, ids],
  );
  const { rows } = await client.query(`SELECT user_id FROM ${T.reunion_integrantes} WHERE meeting_id = $1`, [meetingId]);
  const actuales = new Set(rows.map((r) => r.user_id));
  const nuevos = ids.filter((id) => !actuales.has(id));
  if (nuevos.length === 0) return;
  const { rowCount } = await client.query(
    `INSERT INTO ${T.reunion_integrantes} (meeting_id, user_id, added_by)
     SELECT $1, u.id, $3 FROM ${T.usuarios} u WHERE u.id = ANY($2::uuid[]) AND u.is_active`,
    [meetingId, nuevos, actorId],
  );
  if (rowCount !== nuevos.length) {
    throw badRequest('Datos inválidos', { member_ids: 'Hay usuarios inexistentes o desactivados' });
  }
}

function serializeMeeting(row, user) {
  return {
    kind: 'meeting',
    id: row.id,
    title: row.title,
    reason: row.reason,
    link: row.link,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    project: row.project || null,
    members: row.members.map(serializeBasic),
    createdBy: serializeBasic(row.creator),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    permissions: { canEdit: canEditMeeting(user, row), canDelete: canEditMeeting(user, row) },
  };
}

module.exports = {
  USER_JSON,
  rules,
  instant,
  checkSchedule,
  visibleMeetingSql,
  canAccessMeeting,
  canEditMeeting,
  listMeetings,
  replaceMembers,
  serializeMeeting,
};
