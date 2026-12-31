/**
 * Billetera de KiwiCoins (fichas de diversión del casino, sin valor real).
 *
 * Reglas:
 *  - Saldo inicial: 10000.
 *  - Recarga diaria: la primera vez que lees el saldo en un día, si quedó por
 *    debajo de 10000, vuelve a 10000 (una sola vez al día). Nunca BAJA el saldo.
 *  - Todo cambio de saldo es server-authoritative y transaccional, y queda en el
 *    ledger. El cliente nunca manda su saldo: solo intenciones (apostar, etc.).
 */

const { T, query, withTransaction } = require('../db');

const START_BALANCE = 10000;
const DAILY_FLOOR = 10000; // si entras y tu saldo < esto, se recarga a esto (1×/día)

const today = () => new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
const asDay = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

/** Asegura que el usuario tenga billetera (la crea con saldo inicial si falta). */
async function ensureWallet(userId, client = null) {
  const run = client ? client.query.bind(client) : query;
  const ins = await run(
    `INSERT INTO ${T.mundo_wallet} (user_id, balance) VALUES ($1, $2)
       ON CONFLICT (user_id) DO NOTHING
     RETURNING *`,
    [userId, START_BALANCE],
  );
  if (ins.rows[0]) return ins.rows[0];
  const sel = await run(`SELECT * FROM ${T.mundo_wallet} WHERE user_id = $1`, [userId]);
  return sel.rows[0];
}

/**
 * Lee el saldo aplicando la recarga diaria. Devuelve { balance, toppedUp, added }.
 * Bloquea la fila (FOR UPDATE) para que dos cargas simultáneas no recarguen doble.
 */
async function getBalance(userId) {
  return withTransaction(async (client) => {
    await ensureWallet(userId, client);
    const { rows } = await client.query(
      `SELECT balance, topped_up_on FROM ${T.mundo_wallet} WHERE user_id = $1 FOR UPDATE`,
      [userId],
    );
    let balance = Number(rows[0].balance);
    const already = asDay(rows[0].topped_up_on) === today();
    // Las fichas que tienes en una mesa también cuentan: no se recargan dos veces.
    const open = await client.query(
      `SELECT coalesce(sum(amount), 0) AS n FROM ${T.mundo_apuestas} WHERE user_id = $1`,
      [userId],
    );
    const enMesa = Number(open.rows[0].n);
    let toppedUp = false;
    let added = 0;
    if (!already) {
      if (balance + enMesa < DAILY_FLOOR) {
        added = DAILY_FLOOR - balance - enMesa;
        balance += added;
        await client.query(
          `UPDATE ${T.mundo_wallet} SET balance = $2, topped_up_on = $3::date, updated_at = now() WHERE user_id = $1`,
          [userId, balance, today()],
        );
        await client.query(
          `INSERT INTO ${T.mundo_ledger} (user_id, delta, reason, balance_after) VALUES ($1, $2, 'daily_topup', $3)`,
          [userId, added, balance],
        );
        toppedUp = true;
      } else {
        // Marca que ya se evaluó hoy (para que la recarga sea 1×/día aunque luego
        // baje el saldo el mismo día).
        await client.query(
          `UPDATE ${T.mundo_wallet} SET topped_up_on = $2::date WHERE user_id = $1`,
          [userId, today()],
        );
      }
    }
    return { balance, toppedUp, added };
  });
}

/**
 * Cambia el saldo de forma atómica y lo registra en el ledger. Rechaza si
 * quedaría negativo (saldo insuficiente). Devuelve el nuevo saldo. Para apuestas
 * y pagos de un juego, pásale el `client` de la transacción del juego para que
 * todo quede consistente.
 */
async function adjust(userId, delta, reason, client = null) {
  const run = async (c) => {
    await ensureWallet(userId, c);
    const { rows } = await c.query(
      `UPDATE ${T.mundo_wallet}
          SET balance = balance + $2, updated_at = now()
        WHERE user_id = $1 AND balance + $2 >= 0
        RETURNING balance`,
      [userId, delta],
    );
    if (!rows[0]) throw Object.assign(new Error('saldo insuficiente'), { code: 'saldo' });
    const balance = Number(rows[0].balance);
    await c.query(
      `INSERT INTO ${T.mundo_ledger} (user_id, delta, reason, balance_after) VALUES ($1, $2, $3, $4)`,
      [userId, delta, String(reason || 'ajuste').slice(0, 40), balance],
    );
    return balance;
  };
  return client ? run(client) : withTransaction(run);
}

module.exports = { ensureWallet, getBalance, adjust, START_BALANCE, DAILY_FLOOR };
