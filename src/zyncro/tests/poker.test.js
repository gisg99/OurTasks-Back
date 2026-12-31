/** Motor de Texas Hold'em con banco falso: no toca la BD. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { PokerTable, sidePots, equity } = require('../services/poker');
const { evaluate } = require('../services/pokerHand');

/** 'As Kd 10h' → cartas. */
const C = (str) => str.split(' ').filter(Boolean).map((x) => ({ r: x.slice(0, -1), s: x.slice(-1).toUpperCase() }));
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(fn) {
  for (let i = 0; i < 400; i += 1) { if (fn()) return; await wait(3); }
  assert.fail('no se llegó al estado esperado');
}
const cat = (s) => evaluate(C(s)).cat;
const score = (s) => evaluate(C(s)).score;

function setup({ deck = '', times = {}, bot = false, start = 10000 } = {}) {
  const wallets = {};
  const rows = new Map();
  let n = 0;
  const bal = (u) => (wallets[u] ??= start);
  const take = (u, x) => {
    if (bal(u) < x) throw Object.assign(new Error('saldo'), { code: 'saldo' });
    wallets[u] -= x;
  };
  const bank = {
    fail: 0,
    async place(u, amount) { take(u, amount); rows.set(`b${n += 1}`, amount); return { betId: `b${n}`, balance: wallets[u] }; },
    async raise(id, u, x) { take(u, x); rows.set(id, rows.get(id) + x); return { balance: wallets[u] }; },
    async saveStacks(items) {
      if (this.fail) { this.fail -= 1; throw new Error('bd caída'); }
      for (const { betId } of items) if (!rows.has(betId)) throw Object.assign(new Error('fila'), { code: 'fila', betId });
      for (const { betId, amount } of items) { if (amount) rows.set(betId, amount); else rows.delete(betId); }
    },
    async settle(items) {
      return items.map((it) => {
        if (rows.delete(it.betId)) wallets[it.userId] += it.payout;
        return { userId: it.userId, balance: bal(it.userId) };
      });
    },
  };
  const table = new PokerTable({
    bank, bot, log: {},
    times: { start: 1, deal: 0, dealEnd: 0, turn: 5000, bot: 1, runout: 1, result: 5000, fold: 5000, away: 5000, settleRetry: 1, ...times },
    ...(deck && { deckFactory: () => C(deck).reverse() }),
  });
  const phase = (p) => until(() => table.phase === p);
  const act = (u, a, to) => table.act(u, a, to);
  const total = () => Object.values(wallets).reduce((a, b) => a + b, 0) + [...rows.values()].reduce((a, b) => a + b, 0);
  return { table, wallets, rows, bank, phase, act, total, seat: (u) => table.seats[table.indexOf(u)] };
}
/** Sienta a todos ANTES de que arranque la primera mano. */
async function sit(g, buys) {
  await Promise.all(Object.entries(buys).map(([id, amount]) => g.table.sit({ id, name: id }, amount)));
  await g.phase('playing');
}

test('evaluador: categorías, escalera baja, desempates y mejor 5 de 7', () => {
  assert.equal(cat('As Ks Qs Js 10s 2d 3c'), 'straightFlush');
  assert.equal(cat('9s 9d 9h 9c 2d 2c 2h'), 'quads');
  assert.equal(cat('9s 9d 9h 2c 2d 2h 4c'), 'full');
  assert.equal(cat('As 2d 3h 4c 5s Kd Kc'), 'straight');
  assert.equal(cat('Qs Kd Ah 2c 3s 7d 8c'), 'high');
  assert.equal(cat('As 9s 7s 4s 2s 2d 2c'), 'flush');
  assert.ok(score('2s 3d 4h 5c 6s') > score('As 2d 3h 4c 5s'));
  assert.ok(score('As 2s 3s 4s 5s') < score('2h 3h 4h 5h 6h'));
  assert.ok(score('As Ad Kh 9c 2s') > score('Ah Ac Qh Jc 10s'));
  assert.equal(score('As Kd 10h 9c 8s 3d 2c'), score('Ah Kc 10h 9c 8s 4d 2h'));
  assert.ok(score('Ks Kd 5h 5c As') > score('Kh Kc 4h 4c As'));
  // Tres pares: cuentan los dos altos y el mejor sobrante.
  assert.equal(score('Ks Kd 5h 5c 4s 4d Qc'), score('Ks Kd 5h 5c Qc'));
  assert.deepEqual(evaluate(C('5s 4d 3h 2c As Kd Kc')).best.map((c) => c.r), ['5', '4', '3', '2', 'A']);
});

test('botes laterales', () => {
  const e = (i, total, folded = false) => ({ i, total, folded });
  assert.deepEqual(sidePots([e(0, 100), e(1, 300), e(2, 300)]), [{ amount: 300, who: [0, 1, 2] }, { amount: 400, who: [1, 2] }]);
  // Lo del que se retiró se queda en los botes que alcanzó a cubrir.
  assert.deepEqual(sidePots([e(0, 50), e(1, 200, true), e(2, 200)]), [{ amount: 150, who: [0, 2] }, { amount: 300, who: [2] }]);
  assert.deepEqual(sidePots([e(0, 80), e(1, 80), e(2, 30, true)]), [{ amount: 190, who: [0, 1] }]);
  // Se levantó habiendo puesto más que nadie: su excedente no se pierde.
  assert.deepEqual(sidePots([e(0, 60), e(1, 100, true), e(2, 60)]), [{ amount: 220, who: [0, 2] }]);
});

test('mano a mano: el botón es ciega chica, habla primero antes del flop y último después', async () => {
  const g = setup({ deck: 'As Kd Ah Kc 2c 7d 9h Js 3s' });
  await sit(g, { a: 1000, b: 1000 });
  assert.equal(g.table.button, 0);
  assert.deepEqual([g.seat('a').bet, g.seat('b').bet, g.table.turn], [10, 20, 0]);
  await assert.rejects(g.act('b', 'check'), { code: 'turno' });
  await assert.rejects(g.act('a', 'check'), { code: 'turno' });
  await g.act('a', 'call');
  assert.equal(g.table.turn, 1); // la ciega grande conserva su opción
  await g.act('b', 'check');
  assert.deepEqual([g.table.board.length, g.table.turn], [3, 1]);
  for (let k = 0; k < 3; k += 1) { await g.act('b', 'check'); await g.act('a', 'check'); }
  await g.phase('result');
  assert.deepEqual([g.seat('a').stack, g.seat('b').stack], [1020, 980]);
  assert.equal(g.table.view('b').seats[0].made, 'pair');
  assert.deepEqual([...g.rows.values()], [1020, 980]);
  await g.table.shutdown();
  assert.deepEqual(g.wallets, { a: 10020, b: 9980 });
});

test('tres personas: orden, subida mínima y ganar sin mostrar', async () => {
  const g = setup();
  await sit(g, { a: 1000, b: 1000, c: 1000 });
  assert.equal(g.table.turn, 0); // botón habla primero antes del flop
  for (const to of [39, 1001, 40.5, undefined]) await assert.rejects(g.act('a', 'raise', to), { code: 'limite' });
  await g.act('a', 'raise', 60);
  assert.equal(g.table.options(g.seat('b')).minTo, 100);
  await g.act('b', 'fold');
  await g.act('c', 'call');
  assert.equal(g.table.turn, 2); // tras el flop abre la izquierda del botón que siga viva
  await g.act('c', 'raise', 50);
  await g.act('a', 'fold');
  await g.phase('result');
  assert.deepEqual([g.seat('a').stack, g.seat('b').stack, g.seat('c').stack], [940, 990, 1070]);
  assert.ok(!g.table.view('a').seats[2].cards[0].r, 'quien gana sin pelear no enseña');
  await g.table.shutdown();
});

test('all-in de tres con fichas distintas: bote principal y lateral', async () => {
  // Reparto: b, c, a. a=AA gana el principal; c=KK el lateral; b=QQ pierde.
  const g = setup({ deck: 'Qs Ks As Qd Kd Ad 2c 7h 9c 3d 4s' });
  await sit(g, { a: 200, b: 1000, c: 600 });
  await g.act('a', 'raise', 200);
  await g.act('b', 'raise', 1000);
  await g.act('c', 'call');
  await until(() => g.table.phase === 'result');
  assert.deepEqual([g.seat('a').stack, g.seat('b').stack, g.seat('c').stack], [600, 400, 800]);
  assert.equal(g.total(), 30000);
  await g.table.shutdown();
});

test('all-in corto no reabre las subidas de quien ya habló', async () => {
  const g = setup();
  await sit(g, { a: 1000, b: 250, c: 1000 });
  await g.act('a', 'raise', 200);
  await g.act('b', 'raise', 250); // all-in, sube 50 < 180
  assert.equal(g.table.options(g.seat('c')).canRaise, true);
  await g.act('c', 'call');
  assert.equal(g.table.turn, 0);
  assert.equal(g.table.options(g.seat('a')).canRaise, false);
  await assert.rejects(g.act('a', 'raise', 1000), { code: 'turno' });
  await g.act('a', 'call');
  assert.equal(g.table.board.length, 3);
  await g.table.shutdown();
});

test('empate: se reparte y la ficha suelta va a la izquierda del botón', async () => {
  // La escalera real está en la mesa: empatan b y c con 15 de a de por medio.
  const g = setup({ deck: '2s 2d 2h 3s 3d 3h As Ks Qs Js 10s' });
  await sit(g, { a: 1000, b: 1000, c: 1000 });
  await g.act('a', 'raise', 45);
  await g.act('b', 'raise', 100);
  await g.act('c', 'call');
  await g.act('a', 'fold');
  for (let k = 0; k < 3; k += 1) { await g.act('b', 'check'); await g.act('c', 'check'); }
  await g.phase('result');
  assert.deepEqual([g.seat('a').stack, g.seat('b').stack, g.seat('c').stack], [955, 1023, 1022]);
  await g.table.shutdown();
});

test('nadie recibe cartas ajenas antes de tiempo', async () => {
  const g = setup();
  await sit(g, { a: 1000, b: 1000 });
  for (const [who, other] of [['a', 1], ['b', 0], ['mirón', 0]]) {
    const v = g.table.view(who);
    for (const c of v.seats[other].cards) assert.deepEqual(Object.keys(c), ['id']);
    assert.ok(!JSON.stringify(v).includes('deck'));
  }
  assert.equal(g.table.view('b').options, null);
  await g.table.shutdown();
});

test('reloj: pasa o se retira solo, queda ausente y puede volver', async () => {
  const g = setup({ times: { turn: 15, fold: 5 } });
  await sit(g, { a: 1000, b: 1000 });
  await g.phase('waiting');
  assert.deepEqual([g.seat('a').stack, g.seat('a').sitOut], [990, true]);
  await wait(20);
  assert.equal(g.table.phase, 'waiting');
  await g.table.back('a');
  await g.phase('playing');
  await g.table.shutdown();
});

test('levantarse: entre manos cobra ya; a media mano se retira y cobra al final', async () => {
  const g = setup({ times: { fold: 5, start: 40 } });
  await Promise.all(['a', 'b', 'c'].map((id) => g.table.sit({ id, name: id }, 1000)));
  await g.table.leave('c');
  assert.equal(g.wallets.c, 10000);
  await g.phase('playing');
  await g.table.leave('a');
  assert.equal(g.table.view('a').you, null);
  await until(() => g.table.seats[0] === null);
  assert.equal(g.wallets.a, 9990);
  assert.equal(g.seat('b').stack, 1010);
  await g.table.shutdown();
  assert.equal(g.total(), 30000);
});

test('levantarse estando all-in no regala la mano', async () => {
  const g = setup({ deck: 'As Kd Ah Kc 2c 7d 9h Js 3s', times: { runout: 10, result: 5 } });
  await sit(g, { a: 500, b: 500 });
  await g.act('a', 'raise', 500);
  await g.act('b', 'call');
  await g.table.leave('a');
  await until(() => g.table.indexOf('a') < 0);
  assert.equal(g.wallets.a, 10500);
  await g.table.shutdown();
});

test('sin conexión: conserva cartas al volver; si no vuelve, se levanta con sus fichas', async () => {
  const g = setup({ times: { away: 30 } });
  await sit(g, { a: 1000, b: 1000 });
  await g.table.setConnected('a', false);
  await g.table.setConnected('a', true);
  await wait(50);
  assert.ok(g.table.view('a').seats[0].cards[0].r);
  await g.table.setConnected('b', false);
  await until(() => g.seat('b').leaving);
  await g.table.shutdown();
  assert.equal(g.total(), 20000);
});

test('recargar: solo sin mano en juego y dentro del tope; quebrado vuelve a entrar', async () => {
  const g = setup({ deck: 'As Kd Ah Kc 2c 7d 9h Js 3s', times: { result: 5 } });
  await sit(g, { a: 500, b: 500 });
  await assert.rejects(g.table.rebuy('a', 100), { code: 'turno' });
  await g.act('a', 'raise', 500);
  await g.act('b', 'call');
  await g.phase('waiting');
  assert.deepEqual([g.seat('a').stack, g.seat('b').stack, g.seat('b').betId], [1000, 0, null]);
  await assert.rejects(g.table.rebuy('b', 100), { code: 'entrada' });
  await assert.rejects(g.table.rebuy('a', 4500), { code: 'entrada' });
  await g.table.rebuy('b', 300);
  await g.phase('playing');
  assert.equal(g.total(), 20000);
  await g.table.shutdown();
  assert.deepEqual(g.wallets, { a: 10500, b: 9500 });
});

test('entrada inválida, mesa llena y sin saldo', async () => {
  const g = setup({ start: 1000, times: { start: 5000 } });
  for (const x of [199, 5001, 250.5, '500', undefined, NaN]) await assert.rejects(g.table.sit({ id: 'a' }, x), { code: 'entrada' });
  await assert.rejects(g.table.sit({ id: 'a' }, 1500), { code: 'saldo' });
  for (const id of 'abcdefgh') await g.table.sit({ id, name: id }, 200);
  await assert.rejects(g.table.sit({ id: 'i' }, 200), { code: 'llena' });
  await g.table.sit({ id: 'a' }, 200); // ya sentado: no cobra otra vez
  assert.equal(g.wallets.a, 800);
  await g.table.shutdown();
});

test('BD caída al cerrar la mano: reintenta; si no, la cancela sin mover fichas', async () => {
  for (const [fallas, fichas, cancelled] of [[2, 1010, false], [3, 1000, true]]) {
    const g = setup();
    await sit(g, { a: 1000, b: 1000 });
    g.bank.fail = fallas;
    await g.act('a', 'fold');
    await g.phase('result');
    assert.equal(g.seat('b').stack, fichas);
    assert.equal(g.table.view('b').cancelled, cancelled);
    await g.table.shutdown();
    assert.equal(g.total(), 20000);
  }
});

test('si una entrada ya se había devuelto, la mano se cancela y no se crean fichas', async () => {
  const g = setup();
  await sit(g, { a: 1000, b: 1000 });
  await g.act('a', 'raise', 500);
  await g.bank.settle([{ betId: g.seat('a').betId, userId: 'a', payout: 1000 }]);
  await g.act('b', 'fold');
  await g.phase('result');
  assert.equal(g.table.indexOf('a'), -1);
  assert.equal(g.seat('b').stack, 1000);
  await g.table.shutdown();
  assert.equal(g.total(), 20000);
});

test('apagar a media mano regresa lo que cada quien tenía al empezarla', async () => {
  const g = setup();
  await sit(g, { a: 1000, b: 1000 });
  await g.act('a', 'raise', 700);
  await g.table.shutdown();
  assert.deepEqual(g.wallets, { a: 10000, b: 10000 });
  await assert.rejects(g.act('b', 'call'), { code: 'cerrada' });
});

test('una persona juega contra el bot, que se va al llegar otra', async () => {
  const g = setup({ bot: true, times: { fold: 2, result: 2 } });
  await sit(g, { a: 1000 });
  assert.equal(g.seat('bot').bot, true);
  assert.equal(g.rows.size, 1, 'el bot no tiene fila en BD');
  await g.table.sit({ id: 'b', name: 'b' }, 1000);
  for (let k = 0; k < 400 && g.table.indexOf('bot') >= 0; k += 1) {
    if (g.table.seats[g.table.turn]?.userId === 'a') await g.act('a', 'fold').catch(() => {});
    await wait(2);
  }
  assert.equal(g.table.indexOf('bot'), -1);
  await g.phase('playing');
  assert.equal(g.table.live().length, 2);
  await g.table.shutdown();
});

test('probabilidad del bot: razonable y sin mirar cartas ajenas', () => {
  assert.ok(Math.abs(equity(C('As Ah'), [], 1, 3000) - 0.85) < 0.04);
  assert.ok(Math.abs(equity(C('7s 2h'), [], 1, 3000) - 0.35) < 0.04);
  assert.equal(equity(C('As Ks'), C('Qs Js 10s 2d 3c'), 1, 50), 1);
});

test('miles de jugadas al azar: las fichas siempre cuadran', async () => {
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  let hands = 0;
  for (let game = 0; game < 14; game += 1) {
    const g = setup({ times: { start: 0, runout: 0, result: 0, fold: 0 } });
    const ids = [...'abcdefgh'].slice(0, 2 + (game % 7));
    for (const id of ids) await g.table.sit({ id, name: id }, 200 + Math.floor(Math.random() * 900));
    const sum = () => g.table.seats.reduce((n, s) => n + (s ? s.stack + (g.table.phase === 'result' ? 0 : s.total) : 0), 0);
    let button = null;
    for (let k = 0; k < 250; k += 1) {
      if (g.table.button !== button) { button = g.table.button; hands += 1; }
      for (const s of g.table.seats) if (s) assert.ok(s.stack >= 0 && s.bet >= 0 && Number.isInteger(s.stack));
      const s = g.table.phase === 'playing' ? g.table.seats[g.table.turn] : null;
      if (!s) { await wait(0); } else {
        const o = g.table.options(s);
        assert.ok(!s.folded && !s.allIn && s.stack > 0);
        const moves = [o.toCall ? 'call' : 'check', o.toCall ? 'call' : 'check', 'fold', ...(o.canRaise ? ['raise', 'raise'] : [])];
        const m = pick(moves);
        const to = pick([o.minTo, o.maxTo, o.minTo + Math.floor(Math.random() * (o.maxTo - o.minTo + 1))]);
        await g.act(s.userId, m, to);
      }
      const r = Math.random();
      if (r < 0.02) await g.table.leave(pick(ids));
      else if (r < 0.06) await g.table.sit({ id: pick(ids), name: 'x' }, 300).catch(() => {});
      else if (r < 0.1) await g.table.rebuy(pick(ids), 400).catch(() => {});
      else if (r < 0.12) await g.table.setConnected(pick(ids), Math.random() < 0.5);
      await g.table.queue;
      if (g.table.phase === 'waiting') assert.equal(sum(), [...g.rows.values()].reduce((a, b) => a + b, 0));
    }
    await g.table.shutdown();
    assert.equal(g.total(), Object.keys(g.wallets).length * 10000);
    assert.equal(g.rows.size, 0);
  }
  assert.ok(hands > 150, `solo ${hands} manos`);
});
