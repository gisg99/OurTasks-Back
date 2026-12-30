/**
 * Importa proyectos desde un export JSON de Trello (tablero completo).
 *
 *   node src/zyncro/scripts/import-trello.js <tablero.json> [opciones]
 *
 *   --apply              escribe en la BD. Sin esto solo simula y muestra el plan.
 *   --actor <email>      usuario de Zyncro que queda como creador (obligatorio con --apply).
 *   --card <archivo>     export individual de una tarjeta; aporta su historial
 *                        (fechas de completado y comentarios) cuando el del
 *                        tablero ya no lo trae. Se puede repetir.
 *   --keys <archivo>     JSON { "<número de tarjeta>": "CLAVE" } para fijar claves.
 *   --only <n,n,...>     importa solo esas tarjetas (número de Trello, p. ej. 29).
 *   --skip-missing-users deja sin asignar lo de usuarios que aún no existen en Zyncro.
 *
 * Mapeo: tarjeta → proyecto · checklist → grupo de tareas · ítem → tarea.
 * Solo entran las tarjetas abiertas de las listas "Proyectos …"; se omiten las
 * archivadas, las plantillas y las listas de "Actividades".
 *
 * Cada proyecto se inserta en su propia transacción. Es idempotente: el id de
 * la tarjeta queda en la bitácora (project.created → payload.trello_card) y una
 * tarjeta ya importada se salta. Los adjuntos no se migran.
 */

require('dotenv').config();

const fs = require('fs');

/** Usuario de Trello → correo en Zyncro. */
const USUARIOS = {
  akarylopez2: 'akary.lopez@datistics.mx',
  enriquemarcos14: 'enrique.marcos@datistics.mx',
  gabrielsanchez374: 'gabriel.sanchez@datistics.mx',
  ivanarellano1: 'ivan.arellano@datistics.mx',
  marioalfonsosanchezgonzalez: 'mario.sanchez@datistics.mx',
  mariosalcido5: 'mario.salcido@datistics.mx',
  trino28: 'jose.trinidad@datistics.mx',
};

/** Lista de Trello → estatus del proyecto. Solo listas de "Proyectos". */
const LISTAS = [
  [/^proyectos\s*por\s*iniciar/i, 'not_started'],
  [/^proyectos\s*en\s*proceso/i, 'active'],
  [/^proyectos\s*terminad/i, 'completed'],
  [/^proyectos\s*cancelad/i, 'archived'],
];

const CAMPO_CLIENTE = /^cliente$/i;
const ZONA = 'America/Mexico_City';
const TITLE_MAX = 500;
const POSITION_STEP = 1024;
const MIGRACION = '005_importacion_trello';

// ── Funciones puras ───────────────────────────────────────────────────

const FECHA_MX = new Intl.DateTimeFormat('en-CA', { timeZone: ZONA, year: 'numeric', month: '2-digit', day: '2-digit' });

/** Instante ISO de Trello → fecha de calendario en México (YYYY-MM-DD). */
function fechaMx(iso) {
  return iso ? FECHA_MX.format(new Date(iso)) : null;
}

/** Los ids de Trello empiezan con su fecha de creación (segundos, en hex). */
function fechaDeId(id) {
  return new Date(parseInt(String(id).slice(0, 8), 16) * 1000);
}

/** Quita los caracteres invisibles que Trello mete en el texto. */
function sinInvisibles(s) {
  return String(s || '').replace(/[​‌‍⁠﻿]/g, '');
}

/** Markdown de Trello → Markdown limpio (sin títulos de enlace de relleno). */
function limpiarMarkdown(s) {
  return sinInvisibles(s)
    .replace(/\s+"(smartCard-inline|)"\)/g, ')')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Título de tarea en una sola línea. Si no cabe, se corta y el texto completo va a la descripción. */
function tituloTarea(nombre) {
  const completo = sinInvisibles(nombre).replace(/\s+/g, ' ').trim();
  if (completo.length <= TITLE_MAX) return { title: completo, description: '' };
  return { title: `${completo.slice(0, TITLE_MAX - 1).trimEnd()}…`, description: sinInvisibles(nombre).trim() };
}

/** Primeras 6 letras del nombre (sin acentos), saltando la palabra "Proyecto". */
function claveBase(nombre) {
  const letras = (s) => s.normalize('NFD').replace(/[^A-Za-z]/g, '').toUpperCase();
  const sinPrefijo = nombre.trim().replace(/^proyectos?\b/i, '');
  let k = letras(sinPrefijo).slice(0, 6);
  if (k.length < 2) k = letras(nombre).slice(0, 6);
  return k.length >= 2 ? k : 'PROY';
}

/** Clave libre: la base o, si choca, la misma cambiando la última letra (A, B, C…). */
function claveUnica(base, usadas) {
  if (!usadas.has(base)) return base;
  const raiz = base.length < 6 ? base : base.slice(0, 5);
  for (const letra of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    if (!usadas.has(raiz + letra)) return raiz + letra;
  }
  const raiz2 = raiz.slice(0, 4);
  for (const a of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    for (const b of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      if (!usadas.has(raiz2 + a + b)) return raiz2 + a + b;
    }
  }
  throw new Error(`No hay clave libre para ${base}`);
}

/**
 * Busca en la descripción las URL rotuladas como productivo / test. Un rótulo
 * es una línea corta (sin contar enlaces) que menciona el ambiente; la URL es
 * el primer enlace en esa línea o en las 3 siguientes. Solo se devuelven las
 * https (la columna no admite otra cosa); las demás se reportan en `omitidas`.
 */
function extraerUrls(desc) {
  const out = { production: null, staging: null, omitidas: [] };
  const lineas = sinInvisibles(desc).split('\n');
  let actual = null;
  let vigencia = 0;
  for (const linea of lineas) {
    // Se prefiere el texto visible del enlace (lo que la gente ve) a su destino.
    const url = (
      /\[(https?:\/\/[^\]\s]+)\]\(/.exec(linea)?.[1] ||
      /\]\((https?:\/\/[^\s)"]+)/.exec(linea)?.[1] ||
      /(https?:\/\/[^\s)\]"]+)/.exec(linea)?.[1] ||
      ''
    ).replace(/\\/g, '');
    const texto = linea.replace(/\[[^\]]*\]\([^)]*\)/g, '').replace(/https?:\/\/\S+/g, '');
    if (texto.trim().length <= 80) {
      if (/\bproduc/i.test(texto)) [actual, vigencia] = ['production', 4];
      else if (/\b(test|testing|staging|stg|pruebas?)\b/i.test(texto)) [actual, vigencia] = ['staging', 4];
    }
    if (actual && vigencia > 0 && url) {
      if (!out[actual]) {
        if (url.startsWith('https://') && url.length <= 500) out[actual] = url;
        else out.omitidas.push({ campo: actual, url });
      }
      actual = null;
    }
    vigencia -= 1;
    if (vigencia <= 0) actual = null;
  }
  return out;
}

/** Valor legible de un campo personalizado de Trello. */
function valorCampo(def, item) {
  if (item.idValue) return def.options?.find((o) => o.id === item.idValue)?.value?.text || null;
  const v = item.value || {};
  if (v.text) return v.text;
  if (v.number) return String(v.number);
  if (v.date) return fechaMx(v.date);
  if (v.checked) return v.checked === 'true' ? 'Sí' : 'No';
  return null;
}

/**
 * Arma el plan de importación a partir del tablero. No toca la BD.
 * `usuarios` es Map(correo en minúsculas → id en Zyncro); `clavesUsadas` las
 * claves que ya existen; `yaImportadas` los ids de tarjeta ya migrados.
 */
function planear(board, { usuarios, clavesUsadas = new Set(), yaImportadas = new Set(), clavesFijas = {}, solo = null, extraActions = [] }) {
  const listas = new Map(board.lists.map((l) => [l.id, l]));
  const miembros = new Map(board.members.map((m) => [m.id, m]));
  const campos = new Map((board.customFields || []).map((f) => [f.id, f]));

  const acciones = new Map();
  for (const a of [...(board.actions || []), ...extraActions]) acciones.set(a.id, a);
  const completado = new Map(); // id de ítem → fecha más reciente en que se marcó
  const comentarios = new Map(); // id de tarjeta → acciones commentCard
  for (const a of acciones.values()) {
    if (a.type === 'updateCheckItemStateOnCard' && a.data.checkItem?.state === 'complete') {
      const prev = completado.get(a.data.checkItem.id);
      if (!prev || a.date > prev) completado.set(a.data.checkItem.id, a.date);
    } else if (a.type === 'commentCard' && a.data.card) {
      if (!comentarios.has(a.data.card.id)) comentarios.set(a.data.card.id, []);
      comentarios.get(a.data.card.id).push(a);
    }
  }

  const sinCorreo = new Set(); // personas de Trello sin equivalencia
  const sinUsuario = new Set(); // correos que aún no existen en Zyncro
  const resolver = (idMember) => {
    if (!idMember) return null;
    const m = miembros.get(idMember);
    const correo = m && USUARIOS[m.username];
    if (!correo) {
      sinCorreo.add(m ? m.fullName : `(ya no está en el tablero: ${idMember})`);
      return null;
    }
    const id = usuarios.get(correo.toLowerCase());
    if (!id) sinUsuario.add(correo);
    return id || null;
  };

  const usadas = new Set(clavesUsadas);
  const proyectos = [];
  const omitidas = [];

  const tarjetas = [...board.cards].sort((a, b) => a.idShort - b.idShort);
  for (const card of tarjetas) {
    const lista = listas.get(card.idList);
    const status = LISTAS.find(([re]) => re.test(lista?.name || ''))?.[1];
    if (solo && !solo.has(card.idShort)) continue;
    let motivo = null;
    if (!status) motivo = `lista "${lista?.name}" no es de proyectos`;
    else if (lista.closed) motivo = 'lista archivada';
    else if (card.closed) motivo = 'tarjeta archivada';
    else if (card.isTemplate) motivo = 'plantilla';
    else if (yaImportadas.has(card.id)) motivo = 'ya importada';
    if (motivo) {
      omitidas.push({ numero: card.idShort, nombre: card.name, motivo });
      continue;
    }

    const avisos = [];
    const fija = clavesFijas[card.idShort];
    let key;
    if (fija) {
      key = String(fija).trim().toUpperCase();
      if (!/^[A-Z]{2,6}$/.test(key)) throw new Error(`Clave inválida para la tarjeta #${card.idShort}: ${fija}`);
      if (usadas.has(key)) throw new Error(`La clave ${key} (tarjeta #${card.idShort}) ya está en uso`);
    } else {
      key = claveUnica(claveBase(card.name), usadas);
    }
    usadas.add(key);

    // Campos personalizados: "Cliente" tiene columna propia; el resto va al JSON.
    let clientName = null;
    const customFields = [];
    for (const item of card.customFieldItems || []) {
      const def = campos.get(item.idCustomField);
      const valor = def && valorCampo(def, item);
      if (!valor) continue;
      if (CAMPO_CLIENTE.test(def.name)) clientName = valor.trim().slice(0, 150);
      else customFields.push({ label: def.name.trim().slice(0, 60), value: valor.trim().slice(0, 500) });
    }

    const urls = extraerUrls(card.desc);
    for (const o of urls.omitidas) avisos.push(`URL de ${o.campo} no es https, se queda en la descripción: ${o.url}`);

    let startDate = fechaMx(card.start);
    const endDate = fechaMx(card.due);
    if (startDate && endDate && endDate < startDate) {
      avisos.push(`fin (${endDate}) anterior al inicio (${startDate}): se omite el inicio`);
      startDate = null;
    }

    const respaldoCompletado = card.dateCompleted || card.due || card.dateLastActivity;
    const miembrosProyecto = new Set(card.idMembers.map(resolver).filter(Boolean));
    const grupos = [];
    const tareas = [];
    const posicion = { todo: 0, done: 0 };
    let sinFecha = 0;
    const checklists = board.checklists.filter((k) => k.idCard === card.id).sort((a, b) => a.pos - b.pos);
    for (const [gi, k] of checklists.entries()) {
      grupos.push({ name: sinInvisibles(k.name).replace(/\s+/g, ' ').trim().slice(0, 120) || 'Checklist', position: (gi + 1) * POSITION_STEP });
      for (const item of [...k.checkItems].sort((a, b) => a.pos - b.pos)) {
        const { title, description } = tituloTarea(item.name);
        if (!title) continue;
        if (description) avisos.push(`tarea recortada a ${TITLE_MAX} caracteres (texto completo en la descripción): ${title.slice(0, 60)}…`);
        const done = item.state === 'complete';
        let completedAt = null;
        if (done) {
          completedAt = completado.get(item.id) || null;
          if (!completedAt) {
            completedAt = respaldoCompletado;
            sinFecha += 1;
          }
        }
        const status2 = done ? 'done' : 'todo';
        posicion[status2] += POSITION_STEP;
        const asignado = resolver(item.idMember);
        if (asignado) miembrosProyecto.add(asignado);
        tareas.push({
          grupo: gi,
          number: tareas.length + 1,
          title,
          description,
          status: status2,
          dueDate: fechaMx(item.due),
          position: posicion[status2],
          completedAt,
          createdAt: fechaDeId(item.id).toISOString(),
          asignado,
        });
      }
    }
    if (sinFecha > 0) avisos.push(`${sinFecha} tareas completadas sin fecha en el historial: se usa la fecha de término de la tarjeta`);

    const coment = (comentarios.get(card.id) || [])
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((a) => {
        const autor = resolver(a.idMemberCreator);
        const body = limpiarMarkdown(a.data.text).slice(0, 10000);
        return { autor, nombreAutor: a.memberCreator?.fullName || 'Alguien', body, createdAt: a.date };
      })
      .filter((c) => c.body);
    const faltanComentarios = card.badges.comments - coment.length;
    if (faltanComentarios > 0) {
      avisos.push(`${faltanComentarios} comentarios no vienen en el historial (copiados de plantilla o anteriores al tope del export)`);
    }
    const adjuntos = (card.attachments || []).length;
    if (adjuntos > 0) avisos.push(`${adjuntos} adjuntos por subir a mano`);

    proyectos.push({
      trelloId: card.id,
      trelloUrl: card.shortUrl,
      numero: card.idShort,
      key,
      name: sinInvisibles(card.name).trim().slice(0, 200),
      description: limpiarMarkdown(card.desc),
      clientName,
      status,
      urlProduction: urls.production,
      urlStaging: urls.staging,
      startDate,
      endDate,
      customFields,
      createdAt: fechaDeId(card.id).toISOString(),
      updatedAt: card.dateLastActivity,
      miembros: [...miembrosProyecto],
      grupos,
      tareas,
      comentarios: coment,
      avisos,
    });
  }

  return { proyectos, omitidas, sinCorreo: [...sinCorreo], sinUsuario: [...sinUsuario] };
}

// ── Escritura ─────────────────────────────────────────────────────────

async function insertarProyecto(client, T, p, actorId) {
  const { rows } = await client.query(
    `INSERT INTO ${T.proyectos}
       (key, name, description, client_name, status, visibility, url_production, url_staging,
        start_date, end_date_tentative, custom_fields, task_seq, created_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'private', $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING id`,
    [
      p.key, p.name, p.description, p.clientName, p.status, p.urlProduction, p.urlStaging,
      p.startDate, p.endDate, JSON.stringify(p.customFields), p.tareas.length, actorId, p.createdAt, p.updatedAt,
    ],
  );
  const projectId = rows[0].id;

  await client.query(
    `INSERT INTO ${T.actividad} (project_id, actor_id, action, payload) VALUES ($1, $2, 'project.created', $3)`,
    [
      projectId,
      actorId,
      JSON.stringify({ key: p.key, name: p.name, visibility: 'private', source: 'trello', trello_card: p.trelloId, trello_url: p.trelloUrl }),
    ],
  );

  for (const userId of p.miembros) {
    await client.query(
      `INSERT INTO ${T.proyecto_miembros} (project_id, user_id, added_by) VALUES ($1, $2, $3)`,
      [projectId, userId, actorId],
    );
  }

  const grupoIds = [];
  for (const g of p.grupos) {
    const r = await client.query(
      `INSERT INTO ${T.tarea_grupos} (project_id, name, position, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
      [projectId, g.name, g.position, actorId],
    );
    grupoIds.push(r.rows[0].id);
  }

  for (const t of p.tareas) {
    const r = await client.query(
      `INSERT INTO ${T.tareas}
         (project_id, number, title, description, status, due_date, position, group_id,
          created_by, completed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11::timestamptz,
               coalesce($10::timestamptz, $11::timestamptz))
       RETURNING id`,
      [projectId, t.number, t.title, t.description, t.status, t.dueDate, t.position, grupoIds[t.grupo], actorId, t.completedAt, t.createdAt],
    );
    if (t.asignado) {
      await client.query(
        `INSERT INTO ${T.tarea_asignados} (task_id, user_id, assigned_by) VALUES ($1, $2, $3)`,
        [r.rows[0].id, t.asignado, actorId],
      );
    }
  }

  for (const c of p.comentarios) {
    // Sin equivalencia de autor: lo firma quien importa, con el nombre original al inicio.
    const body = c.autor ? c.body : `**${c.nombreAutor} (Trello):**\n\n${c.body}`.slice(0, 10000);
    await client.query(
      `INSERT INTO ${T.comentarios} (project_id, author_id, body, created_at) VALUES ($1, $2, $3, $4)`,
      [projectId, c.autor || actorId, body, c.createdAt],
    );
  }
  return projectId;
}

// ── CLI ───────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { cards: [], apply: false, skipMissingUsers: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') args.apply = true;
    else if (a === '--skip-missing-users') args.skipMissingUsers = true;
    else if (a === '--actor') args.actor = argv[++i];
    else if (a === '--card') args.cards.push(argv[++i]);
    else if (a === '--keys') args.keys = argv[++i];
    else if (a === '--only') args.only = new Set(String(argv[++i]).split(',').map(Number));
    else if (a.startsWith('--')) throw new Error(`Opción desconocida: ${a}`);
    else if (!args.board) args.board = a;
    else throw new Error(`Argumento de más: ${a}`);
  }
  if (!args.board) throw new Error('Falta el archivo del tablero. Uso: import-trello.js <tablero.json> [--apply --actor <email>]');
  if (args.apply && !args.actor) throw new Error('--apply requiere --actor <email>');
  return args;
}

const leerJson = (ruta) => JSON.parse(fs.readFileSync(ruta, 'utf8'));

function imprimirPlan(plan) {
  for (const p of plan.proyectos) {
    const hechas = p.tareas.filter((t) => t.status === 'done').length;
    console.log(`\n■ ${p.key}  ${p.name}  (Trello #${p.numero})`);
    console.log(`   estatus: ${p.status} · cliente: ${p.clientName || '—'} · ${p.startDate || '—'} → ${p.endDate || '—'}`);
    console.log(`   producción: ${p.urlProduction || '—'}`);
    console.log(`   staging:    ${p.urlStaging || '—'}`);
    for (const f of p.customFields) console.log(`   ${f.label}: ${f.value}`);
    console.log(
      `   ${p.grupos.length} grupos · ${p.tareas.length} tareas (${hechas} hechas, ${p.tareas.filter((t) => t.asignado).length} asignadas) · ` +
        `${p.miembros.length} miembros · ${p.comentarios.length} comentarios`,
    );
    for (const a of p.avisos) console.log(`   ! ${a}`);
  }
  if (plan.omitidas.length > 0) {
    const porMotivo = {};
    for (const o of plan.omitidas) (porMotivo[o.motivo] ||= []).push(`#${o.numero}`);
    console.log('\nTarjetas omitidas:');
    for (const [motivo, nums] of Object.entries(porMotivo)) console.log(`   ${motivo}: ${nums.join(' ')}`);
  }
  if (plan.sinCorreo.length > 0) console.log(`\nSin equivalencia (quedan sin asignar): ${plan.sinCorreo.join(', ')}`);
  if (plan.sinUsuario.length > 0) console.log(`\nAún no existen en Zyncro: ${plan.sinUsuario.join(', ')}`);
  const tareas = plan.proyectos.reduce((s, p) => s + p.tareas.length, 0);
  console.log(`\nTotal: ${plan.proyectos.length} proyectos, ${tareas} tareas.`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const board = leerJson(args.board);
  if (!Array.isArray(board.cards) || !Array.isArray(board.lists)) {
    throw new Error('El archivo no es un export de tablero (faltan cards/lists). Las tarjetas sueltas van con --card.');
  }
  const extraActions = args.cards.flatMap((ruta) => leerJson(ruta).actions || []);
  const clavesFijas = args.keys ? leerJson(args.keys) : {};

  const { SCHEMA, T, pool, withTransaction } = require('../db');
  try {
    const [users, keys, importadas, migr] = await Promise.all([
      pool.query(`SELECT id, lower(email) AS email FROM ${T.usuarios}`),
      pool.query(`SELECT key FROM ${T.proyectos}`),
      pool.query(`SELECT payload->>'trello_card' AS card FROM ${T.actividad}
                   WHERE action = 'project.created' AND payload ? 'trello_card'`),
      // Se revisa el esquema real y no la tabla de control: las migraciones
      // también se aplican a mano (pgAdmin) y entonces no quedan registradas ahí.
      pool.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'zyncro_proyectos' AND column_name = 'custom_fields'
            AND EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
                          JOIN pg_namespace n ON n.oid = t.typnamespace
                         WHERE n.nspname = $1 AND t.typname = 'zyncro_proyecto_status' AND e.enumlabel = 'not_started')
            AND EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
                         WHERE n.nspname = $1 AND c.conname = 'zyncro_tareas_title_len'
                           AND pg_get_constraintdef(c.oid) LIKE '%500%')`,
        [SCHEMA],
      ),
    ]);
    const usuarios = new Map(users.rows.map((u) => [u.email, u.id]));

    const plan = planear(board, {
      usuarios,
      clavesUsadas: new Set(keys.rows.map((r) => r.key)),
      yaImportadas: new Set(importadas.rows.map((r) => r.card)),
      clavesFijas,
      solo: args.only || null,
      extraActions,
    });
    imprimirPlan(plan);

    if (migr.rowCount === 0) console.log(`\nFaltan en la BD los cambios de la migración ${MIGRACION}.`);
    if (!args.apply) {
      console.log('\nSimulación: no se escribió nada. Agrega --apply --actor <email> para importar.');
      return;
    }
    if (migr.rowCount === 0) throw new Error(`Aplica primero la migración ${MIGRACION}`);
    if (plan.sinUsuario.length > 0 && !args.skipMissingUsers) {
      throw new Error('Hay usuarios que aún no existen en Zyncro. Invítalos primero o usa --skip-missing-users.');
    }
    const actorId = usuarios.get(String(args.actor).toLowerCase());
    if (!actorId) throw new Error(`El actor ${args.actor} no existe en Zyncro`);

    console.log('');
    for (const p of plan.proyectos) {
      await withTransaction((client) => insertarProyecto(client, T, p, actorId));
      console.log(`[zyncro] importado ${p.key} — ${p.name} (${p.tareas.length} tareas)`);
    }
  } finally {
    await pool.end();
  }
}

module.exports = { planear, insertarProyecto, claveBase, claveUnica, extraerUrls, fechaMx, tituloTarea, limpiarMarkdown, USUARIOS };

if (require.main === module) {
  main().catch((err) => {
    console.error(`[zyncro] importación falló: ${err.message}`);
    process.exit(1);
  });
}
