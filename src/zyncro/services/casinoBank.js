/**
 * Banco del casino: mueve KiwiCoins entre billeteras y apuestas en juego.
 * Toda apuesta abierta tiene su fila en mundo_apuestas; pagarla la borra en la
 * misma transacción, así que nunca se paga dos veces (ni con reintentos, ni con
 * dos servidores sobre la misma BD).
 */

const { T, query, withTransaction } = require('../db');
const { adjust } = require('./wallet');

/** Descuenta la apuesta y la deja abierta. Lanza code 'saldo' si no alcanza. */
function place(userId, amount, juego, reason = 'apuesta') {
  return withTransaction(async (c) => {
    const balance = await adjust(userId, -amount, `${juego}_${reason}`, c);
    const { rows } = await c.query(
      `INSERT INTO ${T.mundo_apuestas} (user_id, juego, amount) VALUES ($1, $2, $3) RETURNING id`,
      [userId, juego, amount],
    );
    return { betId: rows[0].id, balance };
  });
}

/** Aumenta una apuesta abierta (doblar, o recargar fichas en el poker). */
function raise(betId, userId, extra, juego, reason = 'doblar') {
  return withTransaction(async (c) => {
    const balance = await adjust(userId, -extra, `${juego}_${reason}`, c);
    const { rowCount } = await c.query(
      `UPDATE ${T.mundo_apuestas} SET amount = amount + $3 WHERE id = $1 AND user_id = $2`,
      [betId, userId, extra],
    );
    if (!rowCount) throw new Error('la apuesta ya no está abierta');
    return { balance };
  });
}

/**
 * Cierra apuestas y abona `payout` (lo TOTAL que regresa a la billetera; 0 si
 * perdió). Todo o nada. Devuelve [{ userId, balance }].
 */
function settle(items, juego, reason = 'pago') {
  // Orden fijo de usuarios: evita deadlocks entre transacciones.
  const sorted = [...items].sort((a, b) => (a.userId < b.userId ? -1 : 1));
  return withTransaction(async (c) => {
    const out = [];
    for (const it of sorted) {
      const del = await c.query(`DELETE FROM ${T.mundo_apuestas} WHERE id = $1`, [it.betId]);
      if (del.rowCount && it.payout > 0) {
        out.push({ userId: it.userId, balance: await adjust(it.userId, it.payout, `${juego}_${reason}`, c) });
      } else {
        const { rows } = await c.query(`SELECT balance FROM ${T.mundo_wallet} WHERE user_id = $1`, [it.userId]);
        if (rows[0]) out.push({ userId: it.userId, balance: Number(rows[0].balance) });
      }
    }
    return out;
  });
}

/**
 * Poker: deja en cada fila las fichas con que su dueño terminó la mano (0 la
 * borra). Todo o nada: si falta una fila (code 'fila') la mano no vale, porque
 * pagarla crearía fichas de la nada.
 */
function saveStacks(items) {
  const sorted = [...items].sort((a, b) => (a.betId < b.betId ? -1 : 1));
  return withTransaction(async (c) => {
    for (const { betId, amount } of sorted) {
      const { rowCount } = amount > 0
        ? await c.query(`UPDATE ${T.mundo_apuestas} SET amount = $2, created_at = now() WHERE id = $1`, [betId, amount])
        : await c.query(`DELETE FROM ${T.mundo_apuestas} WHERE id = $1`, [betId]);
      if (!rowCount) throw Object.assign(new Error('la entrada ya no existe'), { code: 'fila', betId });
    }
  });
}

/** Marca filas como vivas: una entrada de poker puede durar horas. */
async function touch(betIds) {
  if (betIds.length) await query(`UPDATE ${T.mundo_apuestas} SET created_at = now() WHERE id = ANY($1::uuid[])`, [betIds]);
}

/** Devuelve apuestas huérfanas (de un servidor que murió a media mano). */
async function refundStale(minutes) {
  const { rows } = await query(
    `SELECT id, user_id, juego, amount FROM ${T.mundo_apuestas}
      WHERE created_at < now() - make_interval(mins => $1)`,
    [minutes],
  );
  for (const r of rows) {
    await settle([{ betId: r.id, userId: r.user_id, payout: Number(r.amount) }], r.juego, 'devolucion');
  }
  return rows.length;
}

module.exports = { place, raise, settle, saveStacks, touch, refundStale };
