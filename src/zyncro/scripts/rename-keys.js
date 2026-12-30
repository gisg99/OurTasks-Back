/**
 * Cambio masivo de claves de proyecto (WEB → SITIO), también con tareas.
 *
 *   node src/zyncro/scripts/rename-keys.js SIIEGU=SIIE MAQUET=MAQRJ            simulacro
 *   node src/zyncro/scripts/rename-keys.js SIIEGU=SIIE MAQUET=MAQRJ --apply    aplica
 *   ... --actor=correo@empresa.mx   quién queda en la bitácora
 *                                   (por defecto ZYNCRO_SEED_ADMIN_EMAIL)
 *
 * La API no deja cambiar la clave de un proyecto con tareas porque cambia la
 * referencia visible de todas (WEB-12 → SITIO-12). En BD es seguro: la clave
 * solo vive en zyncro_proyectos.key; tareas, notas, comentarios y adjuntos se
 * ligan por id. Lo que sí cambia: los links viejos (/projects/WEB/…) dejan de
 * abrir y las menciones escritas a mano ("ver WEB-12") no se actualizan.
 *
 * Todo o nada: una sola transacción; cada cambio queda en la bitácora del
 * proyecto como project.updated. Admite intercambios (A=B B=A) pasando por
 * claves temporales, porque el índice único no es diferible.
 */

require('dotenv').config();

const { T, pool, withTransaction } = require('../db');
const { logActivity } = require('../services/activity');

const KEY_RE = /^[A-Z]{2,6}$/;

/** "OLD=NEW" → [{ from, to }], en mayúsculas; lanza si algo no cuadra. */
function parseMapping(pairs) {
  const out = [];
  for (const raw of pairs) {
    const [from, to, extra] = String(raw).toUpperCase().split('=');
    if (!from || !to || extra !== undefined) throw new Error(`Formato inválido "${raw}" (se espera VIEJA=NUEVA)`);
    if (!KEY_RE.test(to)) throw new Error(`Clave nueva inválida "${to}": 2 a 6 letras, sin números ni signos`);
    out.push({ from, to });
  }
  const dup = (list) => list.find((k, i) => list.indexOf(k) !== i);
  const d1 = dup(out.map((m) => m.from));
  const d2 = dup(out.map((m) => m.to));
  if (d1) throw new Error(`La clave ${d1} aparece dos veces como origen`);
  if (d2) throw new Error(`La clave ${d2} aparece dos veces como destino`);
  return out.filter((m) => m.from !== m.to);
}

function tempKey(taken) {
  for (;;) {
    let k = 'ZZ';
    for (let i = 0; i < 4; i += 1) k += String.fromCharCode(65 + Math.floor(Math.random() * 26));
    if (!taken.has(k)) {
      taken.add(k);
      return k;
    }
  }
}

/**
 * Valida y (con apply) ejecuta el cambio. Devuelve el plan:
 * [{ id, name, from, to, tasks }].
 */
async function renameKeys(pairs, { actorId, apply = false } = {}) {
  const mapping = parseMapping(pairs);
  if (mapping.length === 0) return [];
  return withTransaction(async (client) => {
    const { rows: all } = await client.query(`SELECT id, key, name, task_seq FROM ${T.proyectos} FOR UPDATE`);
    const byKey = new Map(all.map((p) => [p.key, p]));
    const moving = new Set(mapping.map((m) => m.from));
    const plan = mapping.map(({ from, to }) => {
      const p = byKey.get(from);
      if (!p) throw new Error(`No existe un proyecto con clave ${from}`);
      // Ocupada por un proyecto que no se mueve en este mismo lote.
      if (byKey.has(to) && !moving.has(to)) throw new Error(`La clave ${to} ya la usa "${byKey.get(to).name}"`);
      return { id: p.id, name: p.name, from, to, tasks: p.task_seq };
    });
    if (!apply) return plan;
    if (!actorId) throw new Error('Falta el usuario para la bitácora');

    const taken = new Set([...byKey.keys(), ...mapping.map((m) => m.to)]);
    for (const p of plan) {
      await client.query(`UPDATE ${T.proyectos} SET key = $2 WHERE id = $1`, [p.id, tempKey(taken)]);
    }
    for (const p of plan) {
      await client.query(`UPDATE ${T.proyectos} SET key = $2 WHERE id = $1`, [p.id, p.to]);
      await logActivity(client, {
        projectId: p.id,
        actorId,
        action: 'project.updated',
        payload: { changes: { key: { from: p.from, to: p.to } } },
      });
    }
    return plan;
  });
}

module.exports = { renameKeys, parseMapping };

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const apply = args.includes('--apply');
    const actorArg = args.find((a) => a.startsWith('--actor='));
    const pairs = args.filter((a) => !a.startsWith('--'));
    if (pairs.length === 0) {
      console.error('Uso: rename-keys.js VIEJA=NUEVA [VIEJA=NUEVA…] [--apply] [--actor=correo]');
      process.exit(1);
    }
    let actorId = null;
    if (apply) {
      const email = actorArg ? actorArg.slice('--actor='.length) : process.env.ZYNCRO_SEED_ADMIN_EMAIL;
      const { rows } = await pool.query(`SELECT id FROM ${T.usuarios} WHERE lower(email) = lower($1)`, [email || '']);
      if (!rows[0]) throw new Error(`No encuentro al usuario "${email}" para la bitácora (usa --actor=correo)`);
      actorId = rows[0].id;
    }
    const plan = await renameKeys(pairs, { actorId, apply });
    for (const p of plan) console.log(`${p.from.padEnd(6)} → ${p.to.padEnd(6)} | ${String(p.tasks).padStart(4)} tareas | ${p.name}`);
    console.log(
      plan.length === 0
        ? '[zyncro] nada que cambiar'
        : apply
          ? `[zyncro] ${plan.length} claves cambiadas`
          : `[zyncro] simulacro: ${plan.length} cambios válidos. Repite con --apply para aplicarlos.`,
    );
  })()
    .then(() => pool.end())
    .catch((err) => {
      console.error('[zyncro] error:', err.message);
      pool.end().finally(() => process.exit(1));
    });
}
