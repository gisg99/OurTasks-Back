/**
 * Reglas, serialización y operaciones de proyectos (RF-PRJ).
 */

const { T } = require('../db');
const { v, optional, fail, FieldError } = require('./validation');
const { logActivity } = require('./activity');
const { serializeBasic } = require('./users');
const { UUID_RE, canEditProject, canArchiveProject } = require('./access');
const { badRequest, conflict } = require('../http/errors');

const STATUSES = ['not_started', 'active', 'paused', 'completed', 'archived'];
const VISIBILITIES = ['global', 'private'];
const TASK_STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'blocked'];
const MAX_REPOS = 20;
const MAX_CUSTOM_FIELDS = 20;

/** RF-PRJ-01: 2–6 mayúsculas. Se acepta en minúsculas y se normaliza. */
function projectKey() {
  return (raw) => {
    if (typeof raw !== 'string') fail('Debe ser texto');
    const k = raw.trim().toUpperCase();
    if (!/^[A-Z]{2,6}$/.test(k)) fail('De 2 a 6 letras, sin números ni espacios');
    return k;
  };
}

function repoProvider(url) {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return 'other';
  }
  if (host === 'github.com' || host.endsWith('.github.com')) return 'github';
  if (host.includes('gitlab')) return 'gitlab';
  if (host === 'bitbucket.org' || host.includes('bitbucket')) return 'bitbucket';
  return 'other';
}

const repoRules = {
  label: v.string({ min: 1, max: 60 }),
  url: v.httpsUrl({ max: 500 }),
};

/** Color identificador: '#rgb' o '#rrggbb', se guarda como '#rrggbb' en minúsculas. */
function hexColor() {
  return (raw) => {
    if (typeof raw !== 'string') fail('Debe ser texto');
    let c = raw.trim().toLowerCase();
    if (!c.startsWith('#')) c = `#${c}`;
    if (/^#[0-9a-f]{3}$/.test(c)) c = `#${[...c.slice(1)].map((x) => x + x).join('')}`;
    if (!/^#[0-9a-f]{6}$/.test(c)) fail('Color inválido (formato #RRGGBB)');
    return c;
  };
}

/** RF-PRJ-03: lista de { label, url }. */
function repositories() {
  return (raw) => {
    if (raw === null || raw === undefined) return [];
    if (!Array.isArray(raw)) fail('Debe ser una lista');
    if (raw.length > MAX_REPOS) fail(`Máximo ${MAX_REPOS} repositorios`);
    const seen = new Set();
    return raw.map((r, i) => {
      try {
        const label = repoRules.label(r?.label);
        const url = repoRules.url(r?.url);
        if (seen.has(url)) fail('URL repetida');
        seen.add(url);
        return { label, url };
      } catch (err) {
        if (err instanceof FieldError) fail(`Repositorio ${i + 1}: ${err.message}`);
        throw err;
      }
    });
  };
}

const customFieldRules = {
  label: v.string({ min: 1, max: 60 }),
  value: v.string({ min: 1, max: 500 }),
};

/**
 * Campos personalizados: lista ordenada de { label, value } (texto libre), para
 * datos propios de cada proyecto (p. ej. "Líder de proyecto"). Las etiquetas no
 * se repiten dentro del proyecto.
 */
function customFields() {
  return (raw) => {
    if (raw === null || raw === undefined) return [];
    if (!Array.isArray(raw)) fail('Debe ser una lista');
    if (raw.length > MAX_CUSTOM_FIELDS) fail(`Máximo ${MAX_CUSTOM_FIELDS} campos`);
    const seen = new Set();
    return raw.map((f, i) => {
      try {
        const label = customFieldRules.label(f?.label);
        const value = customFieldRules.value(f?.value);
        if (seen.has(label.toLowerCase())) fail('Etiqueta repetida');
        seen.add(label.toLowerCase());
        return { label, value };
      } catch (err) {
        if (err instanceof FieldError) fail(`Campo ${i + 1}: ${err.message}`);
        throw err;
      }
    });
  };
}

function uuidList() {
  return (raw) => {
    if (raw === null || raw === undefined) return [];
    if (!Array.isArray(raw)) fail('Debe ser una lista');
    if (raw.some((id) => typeof id !== 'string' || !UUID_RE.test(id))) fail('Contiene ids inválidos');
    return [...new Set(raw)];
  };
}

const rules = {
  key: projectKey(),
  name: v.string({ min: 1, max: 200 }),
  description: (raw) => (raw === null || raw === undefined ? '' : v.string({ max: 50000, trim: false })(raw)),
  client_name: optional(v.string({ min: 1, max: 150 })),
  status: v.enumOf(STATUSES),
  visibility: v.enumOf(VISIBILITIES),
  color: optional(hexColor()),
  url_production: optional(v.httpsUrl({ max: 500 })),
  url_staging: optional(v.httpsUrl({ max: 500 })),
  start_date: optional(v.date()),
  end_date_tentative: optional(v.date()),
  custom_fields: customFields(),
  repositories: repositories(),
  member_ids: uuidList(),
};

/** RF-PRJ-04: fin ≥ inicio, con los valores ya combinados (PATCH parcial). */
function checkDates(start, end) {
  if (start && end && end < start) {
    throw badRequest('Datos inválidos', { end_date_tentative: 'Debe ser igual o posterior al inicio' });
  }
}

function mapProjectUniqueViolation(err) {
  if (err.code !== '23505') return err;
  if (err.constraint === 'zyncro_proyectos_key_uq') {
    return conflict('La clave ya está en uso', { key: 'Ya está en uso por otro proyecto' });
  }
  if (err.constraint === 'zyncro_proyecto_repositorios_uq') {
    return conflict('Ese repositorio ya está registrado', { url: 'Ya está registrado en este proyecto' });
  }
  return err;
}

function progressOf(total, done) {
  return total > 0 ? Math.round((done / total) * 100) : 0;
}

/** Usuario básico a partir del JSON que arman las consultas. */
const basicFromJson = (u) => (u ? serializeBasic(u) : null);

/** Item de listado (RF-PRJ-11). */
function serializeListItem(row, user) {
  const total = Number(row.task_total || 0);
  const done = Number(row.task_done || 0);
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    clientName: row.client_name,
    status: row.status,
    visibility: row.visibility,
    color: row.color,
    startDate: row.start_date,
    endDateTentative: row.end_date_tentative,
    stats: { total, done, progress: progressOf(total, done) },
    members: (row.members || []).map(basicFromJson),
    memberCount: Number(row.member_count || 0),
    isCreator: row.created_by === user.id,
    updatedAt: row.updated_at,
  };
}

/** Detalle con repos, miembros, conteos por estatus y permisos del usuario. */
function serializeDetail(project, { repositories: repos, members, creator, counts }, user) {
  const byStatus = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
  for (const c of counts) byStatus[c.status] = Number(c.n);
  const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
  return {
    id: project.id,
    key: project.key,
    name: project.name,
    description: project.description,
    clientName: project.client_name,
    status: project.status,
    visibility: project.visibility,
    color: project.color,
    urlProduction: project.url_production,
    urlStaging: project.url_staging,
    startDate: project.start_date,
    endDateTentative: project.end_date_tentative,
    customFields: project.custom_fields || [],
    createdBy: basicFromJson(creator),
    createdAt: project.created_at,
    updatedAt: project.updated_at,
    hasTasks: project.task_seq > 0,
    repositories: repos.map((r) => ({ id: r.id, label: r.label, url: r.url, provider: r.provider })),
    members: members.map(serializeBasic),
    stats: { total, done: byStatus.done, progress: progressOf(total, byStatus.done), byStatus },
    permissions: {
      canEdit: canEditProject(user, project),
      canArchive: canArchiveProject(user),
      canDelete: canArchiveProject(user) && project.task_seq === 0,
    },
  };
}

async function loadDetailParts(client, project) {
  const [repos, members, creator, counts] = await Promise.all([
    client.query(
      `SELECT id, label, url, provider FROM ${T.proyecto_repositorios} WHERE project_id = $1 ORDER BY lower(label), url`,
      [project.id],
    ),
    client.query(
      `SELECT u.id, u.name, u.role, u.github_username
         FROM ${T.proyecto_miembros} pm JOIN ${T.usuarios} u ON u.id = pm.user_id
        WHERE pm.project_id = $1 ORDER BY lower(u.name)`,
      [project.id],
    ),
    client.query(
      `SELECT id, name, role, github_username FROM ${T.usuarios} WHERE id = $1`,
      [project.created_by],
    ),
    client.query(
      `SELECT status, count(*) AS n FROM ${T.tareas}
        WHERE project_id = $1 AND deleted_at IS NULL GROUP BY status`,
      [project.id],
    ),
  ]);
  return { repositories: repos.rows, members: members.rows, creator: creator.rows[0], counts: counts.rows };
}

async function insertRepositories(client, project, repos, actorId) {
  for (const r of repos) {
    const { rows } = await client.query(
      `INSERT INTO ${T.proyecto_repositorios} (project_id, label, url, provider)
       VALUES ($1, $2, $3, $4) RETURNING id, label, url, provider`,
      [project.id, r.label, r.url, repoProvider(r.url)],
    );
    await logActivity(client, {
      projectId: project.id,
      actorId,
      action: 'project.repo_added',
      payload: { repo: rows[0] },
    });
  }
}

/** Solo usuarios activos pueden ser miembros (RF-PRJ-08). */
async function assertActiveUsers(client, ids, field = 'member_ids') {
  if (ids.length === 0) return;
  const { rows } = await client.query(
    `SELECT id FROM ${T.usuarios} WHERE id = ANY($1::uuid[]) AND is_active`,
    [ids],
  );
  if (rows.length !== ids.length) {
    throw badRequest('Datos inválidos', { [field]: 'Hay usuarios inexistentes o desactivados' });
  }
}

/**
 * Regla de integridad (sección 2): quien pierde acceso a un proyecto privado
 * queda desasignado de sus tareas abiertas, con registro en la bitácora.
 * Se llama tras quitar miembros o al pasar el proyecto a privado.
 */
async function unassignUsersWithoutAccess(client, projectId, actorId) {
  const { rows } = await client.query(
    `DELETE FROM ${T.tarea_asignados} ta
      USING ${T.tareas} t, ${T.proyectos} p, ${T.usuarios} u
      WHERE ta.task_id = t.id AND t.project_id = p.id AND u.id = ta.user_id
        AND p.id = $1 AND p.visibility = 'private'
        AND t.status <> 'done' AND t.deleted_at IS NULL
        AND u.role <> 'admin' AND p.created_by <> ta.user_id
        AND NOT EXISTS (SELECT 1 FROM ${T.proyecto_miembros} pm
                         WHERE pm.project_id = p.id AND pm.user_id = ta.user_id)
      RETURNING ta.task_id, ta.user_id, t.number`,
    [projectId],
  );
  for (const r of rows) {
    await logActivity(client, {
      projectId,
      taskId: r.task_id,
      actorId,
      action: 'task.unassigned',
      payload: { user_id: r.user_id, number: r.number, reason: 'lost_project_access' },
    });
  }
  return rows;
}

/** Reemplaza la lista de miembros (PUT /projects/:id/members). */
async function replaceMembers(client, project, userIds, actorId) {
  await assertActiveUsers(client, userIds);
  const { rows: current } = await client.query(
    `SELECT user_id FROM ${T.proyecto_miembros} WHERE project_id = $1`,
    [project.id],
  );
  const actuales = new Set(current.map((r) => r.user_id));
  const nuevos = new Set(userIds);
  const toAdd = userIds.filter((id) => !actuales.has(id));
  const toRemove = [...actuales].filter((id) => !nuevos.has(id));

  for (const id of toAdd) {
    await client.query(
      `INSERT INTO ${T.proyecto_miembros} (project_id, user_id, added_by) VALUES ($1, $2, $3)`,
      [project.id, id, actorId],
    );
    await logActivity(client, {
      projectId: project.id,
      actorId,
      action: 'project.member_added',
      payload: { user_id: id },
    });
  }
  if (toRemove.length > 0) {
    await client.query(
      `DELETE FROM ${T.proyecto_miembros} WHERE project_id = $1 AND user_id = ANY($2::uuid[])`,
      [project.id, toRemove],
    );
    for (const id of toRemove) {
      await logActivity(client, {
        projectId: project.id,
        actorId,
        action: 'project.member_removed',
        payload: { user_id: id },
      });
    }
  }
  const unassigned = await unassignUsersWithoutAccess(client, project.id, actorId);
  return { added: toAdd, removed: toRemove, unassigned };
}

module.exports = {
  STATUSES,
  VISIBILITIES,
  TASK_STATUSES,
  rules,
  repoRules,
  repoProvider,
  checkDates,
  mapProjectUniqueViolation,
  serializeListItem,
  serializeDetail,
  loadDetailParts,
  insertRepositories,
  assertActiveUsers,
  replaceMembers,
  unassignUsersWithoutAccess,
};
