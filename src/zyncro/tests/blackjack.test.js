/** Motor de blackjack con banco falso: no toca la BD. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { BlackjackTable, handValue, outcome, newShoe } = require('../services/blackjack');

const C = (str) => str.split(' ').map((r) => ({ r, s: 'S' }));
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(fn) {
  for (let i = 0; i < 300; i += 1) { if (fn()) return; await wait(5); }
  assert.fail('no se llegó al estado esperado');
}

/** `cards`: orden en que salen (1ª a cada jugador, dealer, 2ª a cada uno, dealer…). */
function setup(cards, { times = {}, start = 1000 } = {}) {
  const wallets = {};
  const open = new Map();
  let n = 0;
  const bal = (u) => (wallets[u] ??= start);
  const bank = {
    fail: 0,
    async place(u, amount) {
      await wait(1);
      if (bal(u) < amount) throw Object.assign(new Error('saldo'), { code: 'saldo' });
      wallets[u] -= amount;
      open.set(`b${n += 1}`, amount);
      return { betId: `b${n}`, balance: wallets[u] };
    },
    async raise(id, u, extra) {
      await wait(1);
      if (bal(u) < extra) throw Object.assign(new Error('saldo'), { code: 'saldo' });
      wallets[u] -= extra;
      open.set(id, open.get(id) + extra);
      return { balance: wallets[u] };
    },
    async settle(items) {
      await wait(1);
      if (this.fail) { this.fail -= 1; throw new Error('bd caída'); }
      return items.map((it) => {
        if (open.delete(it.betId)) wallets[it.userId] += it.payout;
        return { userId: it.userId, balance: bal(it.userId) };
      });
    },
  };
  const filler = Array(100).fill({ r: '2', s: 'C' });
  const table = new BlackjackTable({
    bank, log: {},
    times: { bet: 5000, turn: 5000, turnMax: 9000, deal: 0, dealEnd: 1, dealer: 1, result: 5000, settleRetry: 1, ...times },
    shoeFactory: () => [...filler, ...C(cards).reverse()],
  });
  /** Espera a que termine la animación del reparto. */
  const dealt = () => until(() => !['betting', 'dealing'].includes(table.phase));
  return { dealt, table, wallets, open, bank, done: () => until(() => table.phase === 'result') };
}
const sit = (t, ...ids) => Promise.all(ids.map((id) => t.sit({ id, name: id })));

test('valor de manos y baraja', () => {
  assert.deepEqual(handValue(C('A K')), { total: 21, soft: true });
  assert.deepEqual(handValue(C('A A 9')), { total: 21, soft: true });
  assert.deepEqual(handValue(C('A 9 5')), { total: 15, soft: false });
  assert.equal(handValue(C('K Q 5')).total, 25);
  const shoe = newShoe();
  assert.equal(shoe.length, 312);
  assert.equal(shoe.filter((c) => c.r === 'A' && c.s === 'S').length, 6);
});

test('pagos', () => {
  const pay = (p, d, bet = 100) => outcome(C(p), bet, C(d));
  assert.deepEqual(pay('A K', '10 9'), { result: 'blackjack', payout: 250 });
  assert.deepEqual(pay('A K', '10 9', 15), { result: 'blackjack', payout: 37 });
  assert.deepEqual(pay('A K', 'A Q'), { result: 'push', payout: 100 });
  assert.deepEqual(pay('7 7 7', 'A Q'), { result: 'lose', payout: 0 });
  assert.deepEqual(pay('10 9', '10 8'), { result: 'win', payout: 200 });
  assert.deepEqual(pay('10 9', '10 6 8'), { result: 'win', payout: 200 });
  assert.deepEqual(pay('K Q 5', 'K Q 5'), { result: 'bust', payout: 0 });
  assert.deepEqual(pay('10 8', '9 9'), { result: 'push', payout: 100 });
});

test('una persona: reparte al apostar, gana y cobra', async () => {
  const g = setup('10 10 9 7'); // jugador 10+9, dealer 10+7
  await sit(g.table, 'a');
  await g.table.bet('a', 100);
  await g.dealt();
  assert.equal(g.table.phase, 'playing');
  assert.equal(g.wallets.a, 900);
  await g.table.act('a', 'stand');
  await g.done();
  assert.equal(g.wallets.a, 1100);
  assert.equal(g.open.size, 0);
  g.table.disarm();
});

test('el dealer roba hasta 17 y puede pasarse', async () => {
  const g = setup('10 10 3 6 K'); // jugador 13, dealer 16 + K
  await sit(g.table, 'a');
  await g.table.bet('a', 100);
  await g.dealt();
  await g.table.act('a', 'stand');
  await g.done();
  assert.equal(g.table.dealer.length, 3);
  assert.equal(g.wallets.a, 1100);
  g.table.disarm();
});

test('dos personas: turnos en orden, nadie juega fuera del suyo', async () => {
  const g = setup('10 10 10 5 9 7 K'); // a: 15, b: 19, dealer 17; a pide K
  await sit(g.table, 'a', 'b');
  await g.table.bet('a', 100);
  assert.equal(g.table.phase, 'betting');
  await g.table.bet('b', 200);
  await g.dealt();
  await assert.rejects(g.table.act('b', 'hit'), { code: 'turno' });
  await g.table.act('a', 'hit'); // se pasa
  assert.equal(g.table.turn, 1);
  await assert.rejects(g.table.act('a', 'hit'), { code: 'turno' });
  await g.table.act('b', 'stand');
  await g.done();
  assert.deepEqual(g.wallets, { a: 900, b: 1200 });
  g.table.disarm();
});

test('caben 8 y la novena persona no', async () => {
  const g = setup('');
  await sit(g.table, ...'abcdefgh');
  await assert.rejects(g.table.sit({ id: 'i', name: 'i' }), { code: 'llena' });
});

test('doblar cobra el doble; sin saldo se rechaza y sigue tu turno', async () => {
  const g = setup('6 10 5 7 10'); // 11 + 10 = 21 vs 17
  await sit(g.table, 'a');
  await g.table.bet('a', 100);
  await g.dealt();
  await g.table.act('a', 'double');
  await g.done();
  assert.equal(g.wallets.a, 1200);
  g.table.disarm();

  const p = setup('6 10 5 7 10', { start: 150 });
  await sit(p.table, 'a');
  await p.table.bet('a', 100);
  await p.dealt();
  await assert.rejects(p.table.act('a', 'double'), { code: 'saldo' });
  assert.equal(p.table.turn, 0);
  assert.equal(p.table.seats[0].hands[0].cards.length, 2);
  p.table.disarm();
});

test('apuestas inválidas y dobles clics no mueven saldo de más', async () => {
  const g = setup('10 10 9 7');
  await sit(g.table, 'a', 'b');
  for (const x of [0, 9, 5001, 10.5, -100, NaN, '100', undefined]) {
    await assert.rejects(g.table.bet('a', x), { code: 'limite' });
  }
  const r = await Promise.allSettled([g.table.bet('a', 100), g.table.bet('a', 100)]);
  assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'rejected']);
  assert.equal(g.wallets.a, 900);
  await assert.rejects(g.table.bet('zz', 100), { code: 'asiento' });
  g.table.disarm();
});

test('blackjack del dealer termina la mano al instante', async () => {
  const g = setup('10 A 9 K');
  await sit(g.table, 'a');
  await g.table.bet('a', 100);
  await g.done();
  assert.equal(g.wallets.a, 900);
  g.table.disarm();
});

test('relojes: quien no apuesta se salta la mano y quien no juega se planta', async () => {
  const g = setup('10 10 9 7', { times: { bet: 15, turn: 15 } });
  await sit(g.table, 'a', 'b');
  await g.table.bet('a', 100);
  await g.done();
  assert.equal(g.table.seats[0].hands[0].status, 'stand');
  assert.equal(g.table.seats[1].hands.length, 0);
  assert.equal(g.wallets.a, 1100);
  g.table.disarm();
});

test('tras el resultado se abre otra mano', async () => {
  const g = setup('10 10 9 7', { times: { result: 5 } });
  await sit(g.table, 'a');
  await g.table.bet('a', 100);
  await g.dealt();
  await g.table.act('a', 'stand');
  await until(() => g.table.phase === 'betting');
  assert.equal(g.table.seats[0].hands.length, 0);
  await g.table.bet('a', 50);
  await g.dealt();
  assert.equal(g.table.phase, 'playing');
  g.table.disarm();
});

test('reconexión: conserva mano y asiento; si no vuelve, cobra y se libera', async () => {
  const g = setup('10 10 9 7', { times: { turn: 40, result: 15 } });
  await sit(g.table, 'a');
  await g.table.bet('a', 100);
  await g.table.setConnected('a', false);
  assert.ok(g.table.isSeated('a'));
  await g.table.setConnected('a', true);
  assert.equal(g.table.view('a').seats[0].hands[0].total, 19);
  await g.table.setConnected('a', false);
  await until(() => g.table.phase === 'betting');
  assert.equal(g.wallets.a, 1100);
  assert.equal(g.table.seats[0], null);
});

test('levantarse: antes de repartir devuelve; con mano viva se planta', async () => {
  const g = setup('10 10 10 9 9 7');
  await sit(g.table, 'a', 'b');
  await g.table.bet('a', 100);
  await g.table.leave('a');
  assert.equal(g.wallets.a, 1000);
  assert.equal(g.table.timer, null);
  await sit(g.table, 'a');
  await g.table.bet('a', 100);
  await g.table.bet('b', 100);
  await g.dealt();
  await g.table.leave('a');
  assert.equal(g.table.turn, 1);
  assert.equal(g.table.view('a').you, null);
  await g.table.act('b', 'stand');
  await g.done();
  assert.deepEqual(g.wallets, { a: 1100, b: 1100 });
  g.table.disarm();
});

test('todos ven las manos de todos, pero nunca la tapada del dealer', async () => {
  const g = setup('10 10 10 9 8 7');
  await sit(g.table, 'a', 'b');
  await g.table.bet('a', 100);
  await g.table.bet('b', 100);
  await g.dealt();
  const v = g.table.view('a');
  assert.deepEqual(v.seats[0].hands[0].cards.map((c) => c.r), ['10', '9']);
  assert.deepEqual(v.seats[1].hands[0].cards.map((c) => c.r), ['10', '8']);
  assert.equal(v.seats[1].hands[0].total, 18);
  assert.deepEqual([Object.keys(v.dealer.cards[1]), v.dealer.total], [['id'], 10]);
  await g.table.act('a', 'stand');
  await g.table.act('b', 'stand');
  await g.done();
  assert.equal(g.table.view('a').seats[1].hands[0].total, 18);
  assert.equal(g.table.view('a').dealer.total, 17);
  g.table.disarm();
});

test('BD intermitente: reintenta sin pagar doble; caída total marca devolución', async () => {
  for (const [fallas, saldo, result] of [[2, 1100, 'win'], [3, 900, 'refund']]) {
    const g = setup('10 10 9 7');
    await sit(g.table, 'a');
    await g.table.bet('a', 100);
    await g.dealt();
    g.bank.fail = fallas;
    await g.table.act('a', 'stand');
    await g.done();
    assert.equal(g.wallets.a, saldo);
    assert.equal(g.table.seats[0].hands[0].result, result);
    assert.equal(g.open.size, result === 'refund' ? 1 : 0);
    g.table.disarm();
  }
});

test('apagar el servidor a media mano devuelve las apuestas', async () => {
  const g = setup('10 10 9 7');
  await sit(g.table, 'a');
  await g.table.bet('a', 100);
  await g.table.shutdown();
  assert.equal(g.wallets.a, 1000);
  await assert.rejects(g.table.act('a', 'hit'), { code: 'cerrada' });
});

test('dividir 10 y K: dos manos independientes, cada una con su apuesta', async () => {
  // a: 10+K, dealer 10+8 (18). Divide: 9 → 19 gana; 5 → 15, pide 10 → 25 se pasa.
  const g = setup('10 10 K 8 9 5 10');
  await sit(g.table, 'a');
  await g.table.bet('a', 100);
  await g.dealt();
  assert.equal(g.table.view('a').canSplit, true);
  await g.table.act('a', 'split');
  assert.equal(g.wallets.a, 800);
  assert.equal(g.open.size, 2);
  assert.deepEqual(g.table.view('a').seats[0].hands.map((h) => [h.total, h.active]), [[19, true], [15, false]]);
  assert.equal(g.table.view('a').canSplit, false);
  await g.table.act('a', 'stand');
  assert.deepEqual(g.table.view('a').seats[0].hands.map((h) => h.active), [false, true]);
  await g.table.act('a', 'hit');
  await g.done();
  assert.deepEqual(g.table.seats[0].hands.map((h) => h.result), ['win', 'bust']);
  assert.equal(g.wallets.a, 1000);
  assert.equal(g.open.size, 0);
  g.table.disarm();
});

test('dividir ases: una carta por mano y 21 paga 1:1, no 3:2', async () => {
  const g = setup('A 10 A 9 K 5'); // 21 gana 100; 16 pierde
  await sit(g.table, 'a');
  await g.table.bet('a', 100);
  await g.dealt();
  await g.table.act('a', 'split');
  await g.done();
  assert.deepEqual(g.table.seats[0].hands.map((h) => [h.result, h.payout]), [['win', 200], ['lose', 0]]);
  assert.equal(g.wallets.a, 1000);
  g.table.disarm();
});

test('no se divide sin par ni sin saldo; después de dividir se puede doblar', async () => {
  const x = setup('10 10 9 7');
  await sit(x.table, 'a');
  await x.table.bet('a', 100);
  await x.dealt();
  assert.equal(x.table.view('a').canSplit, false);
  await assert.rejects(x.table.act('a', 'split'), { code: 'turno' });
  x.table.disarm();

  const p = setup('8 10 8 7', { start: 150 });
  await sit(p.table, 'a');
  await p.table.bet('a', 100);
  await p.dealt();
  await assert.rejects(p.table.act('a', 'split'), { code: 'saldo' });
  assert.equal(p.table.seats[0].hands.length, 1);
  assert.equal(p.table.seats[0].hands[0].cards.length, 2);
  p.table.disarm();

  const g = setup('8 10 8 7 3 10 K'); // 8+3 dobla K = 21; 8+10 = 18; dealer 17
  await sit(g.table, 'a');
  await g.table.bet('a', 100);
  await g.dealt();
  await g.table.act('a', 'split');
  await g.table.act('a', 'double');
  await g.table.act('a', 'stand');
  await g.done();
  assert.equal(g.wallets.a, 1300);
  g.table.disarm();
});

test('manos divididas: el reloj planta una por una, salir planta ambas y apagar devuelve las dos', async () => {
  const start = async (times) => {
    const g = setup('8 10 8 7 10 9', { times }); // 18 y 17 contra 17
    await sit(g.table, 'a');
    await g.table.bet('a', 100);
    await g.dealt();
    await g.table.act('a', 'split');
    return g;
  };
  const reloj = await start({ turn: 20 });
  await reloj.done();
  assert.equal(reloj.wallets.a, 1100); // gana una, empata otra
  reloj.table.disarm();
  const salir = await start();
  await salir.table.leave('a');
  await salir.done();
  assert.equal(salir.wallets.a, 1100);
  salir.table.disarm();
  const apagar = await start();
  await apagar.table.shutdown();
  assert.equal(apagar.wallets.a, 1000);
});
