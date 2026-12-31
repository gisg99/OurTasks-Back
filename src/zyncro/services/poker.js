/**
 * Mesa de Texas Hold'em sin límite (1–8 personas). Motor sin BD ni sockets.
 *
 * Fichas: al sentarte cambias KiwiCoins por fichas de la mesa (la "entrada") y
 * al levantarte se te regresan. En BD hay UNA fila por jugador en
 * mundo_apuestas con sus fichas al cierre de la última mano; si algo truena, la
 * mano en curso se cancela y cada quien recupera lo que tenía al empezarla.
 *
 * Con una sola persona entra un bot de la casa (sus fichas no son de nadie, como
 * en el blackjack) y se va en cuanto hay dos personas. El bot decide solo con
 * SUS cartas y las comunitarias.
 *
 * Fases: waiting → dealing → playing ⇄ (calles) → [runout] → result → waiting
 */

const { GameTable, shuffled, fail, sleep, SEATS } = require('./gameTable');
const { evaluate } = require('./pokerHand');

const SB = 10;
const BB = 20;
const MIN_BUY = 200;
const MAX_BUY = 5000;
const BOT_STACK = 2000;
const BOT_ID = 'bot';

const TIMES = {
  start: 3000, // de que hay jugadores a que se reparte
  deal: 160, // por carta
  dealEnd: 700,
  turn: 25000,
  bot: 1400,
  runout: 1500, // entre calles cuando ya nadie puede apostar
  result: 7500,
  fold: 3500, // resultado sin mostrar cartas
  away: 60000, // sin conexión antes de levantarte de la mesa
  settleRetry: 1000,
};

/**
 * Botes principal y laterales. `entries`: [{ i, total, folded }].
 * Devuelve [{ amount, who: [i…] }]: cada bote lo pelean solo quienes lo cubren.
 */
function sidePots(entries) {
  const live = entries.filter((e) => !e.folded);
  const levels = [...new Set(live.map((e) => e.total))].sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  for (const lvl of levels) {
    const top = lvl === levels[levels.length - 1] ? Infinity : lvl;
    const amount = entries.reduce((n, e) => n + Math.max(0, Math.min(e.total, top) - prev), 0);
    if (amount) pots.push({ amount, who: live.filter((e) => e.total >= lvl).map((e) => e.i) });
    prev = lvl;
  }
  return pots;
}

/** Probabilidad (0–1) de ganar contra `rivals` manos al azar. */
function equity(hole, board, rivals, sims = 160) {
  const known = new Set([...hole, ...board].map((c) => c.r + c.s));
  const rest = shuffled(1).filter((c) => !known.has(c.r + c.s));
  const missing = 5 - board.length;
  let won = 0;
  for (let n = 0; n < sims; n += 1) {
    const need = missing + rivals * 2;
    for (let i = 0; i < need; i += 1) {
      const j = i + Math.floor(Math.random() * (rest.length - i));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    const full = [...board, ...rest.slice(0, missing)];
    const mine = evaluate([...hole, ...full]).score;
    let best = 0;
    for (let k = 0; k < rivals; k += 1) {
      best = Math.max(best, evaluate([...rest.slice(missing + k * 2, missing + k * 2 + 2), ...full]).score);
    }
    if (mine > best) won += 1;
    else if (mine === best) won += 0.5;
  }
  return won / sims;
}

/** Lo que solo existe durante una mano. */
const noHand = () => ({
  inHand: false, folded: false, allIn: false, acted: false,
  bet: 0, total: 0, hole: [], last: null, won: 0, shown: false, made: null,
});

class PokerTable extends GameTable {
  constructor({ times = {}, deckFactory = () => shuffled(1), bot = true, ...deps }) {
    super('poker', deps, { ...TIMES, ...times });
    Object.assign(this, { deckFactory, useBot: bot });
    this.phase = 'waiting';
    this.button = -1;
    this.board = [];
    this.street = 0;
    this.currentBet = 0;
    this.minRaise = BB;
    this.cancelled = false;
  }

  // ── Asientos y fichas ─────────────────────────────────────────────────────
  sit(user, amount) {
    return this.run(async () => {
      const at = this.seats[this.indexOf(user.id)];
      if (at) {
        at.leaving = false;
        at.sitOut = false;
        this.schedule();
        return;
      }
      if (!Number.isInteger(amount) || amount < MIN_BUY || amount > MAX_BUY) throw fail('entrada');
      const free = this.seats.indexOf(null);
      if (free < 0) throw fail('llena');
      const { betId, balance } = await this.bank.place(user.id, amount, 'poker', 'entrada');
      this.seats[free] = {
        userId: user.id, name: user.name, bot: false, betId, stack: amount, start: amount,
        connected: true, leaving: false, sitOut: false, away: null, ...noHand(),
      };
      this.onBalance(user.id, balance);
      this.schedule();
    });
  }

  /** Comprar más fichas; solo sin mano en juego. */
  rebuy(userId, amount) {
    return this.run(async () => {
      const s = this.seats[this.indexOf(userId)];
      if (!s) throw fail('asiento');
      if (s.inHand && !s.folded && this.phase !== 'result') throw fail('turno');
      const min = s.stack ? BB : MIN_BUY;
      if (!Number.isInteger(amount) || amount < min || s.stack + amount > MAX_BUY) throw fail('entrada');
      const r = s.betId
        ? await this.bank.raise(s.betId, userId, amount, 'poker', 'recarga')
        : await this.bank.place(userId, amount, 'poker', 'entrada');
      if (r.betId) s.betId = r.betId;
      s.stack += amount;
      s.start += amount;
      s.sitOut = false;
      this.onBalance(userId, r.balance);
      this.schedule();
    });
  }

  leave(userId) {
    return this.run(async () => {
      const i = this.indexOf(userId);
      if (i < 0) return;
      const s = this.seats[i];
      if (!s.inHand || this.phase === 'result') {
        await this.cashOut(i);
        this.schedule();
        return;
      }
      s.leaving = true; // cobra al terminar la mano
      if (s.allIn || s.folded || this.phase === 'runout') return; // sin decisiones pendientes
      s.folded = true;
      s.last = 'fold';
      if (this.phase !== 'playing') return; // al acabar de repartir se revisa
      if (this.live().length === 1) await this.finish();
      else if (this.turn === i) await this.advance(i);
    });
  }

  /** Regresa las fichas a la billetera y libera el asiento. */
  async cashOut(i) {
    const s = this.seats[i];
    if (s.betId) {
      const [r] = await this.bank.settle([{ betId: s.betId, userId: s.userId, payout: s.stack }], 'poker', 'salida');
      if (r) this.onBalance(s.userId, r.balance);
    }
    clearTimeout(s.away);
    this.seats[i] = null;
  }

  /** Volver a jugar tras quedarse ausente. */
  back(userId) {
    return this.run(() => {
      const s = this.seats[this.indexOf(userId)];
      if (!s) throw fail('asiento');
      s.sitOut = false;
      this.schedule();
    });
  }

  setConnected(userId, connected) {
    if (this.indexOf(userId) < 0) return Promise.resolve();
    return this.run(() => {
      const s = this.seats[this.indexOf(userId)];
      if (!s) return;
      s.connected = connected;
      clearTimeout(s.away);
      s.away = null;
      if (!connected) {
        s.away = setTimeout(() => {
          this.leave(userId).catch((err) => { if (err.code !== 'cerrada') this.log.error?.('poker_away', { message: err.message }); });
        }, this.times.away);
        s.away.unref?.();
      }
      this.schedule();
    });
  }

  // ── Ciclo de la mano ──────────────────────────────────────────────────────
  ready() {
    return this.seats.filter((s) => s && !s.bot && s.connected && !s.sitOut && !s.leaving && s.stack > 0);
  }

  canStart() {
    const n = this.ready().length;
    return n >= 2 || (n === 1 && this.useBot && this.seats.some((s) => !s || s.bot));
  }

  /** Programa la siguiente mano si se puede (o la desprograma). */
  schedule() {
    if (this.phase !== 'waiting') return;
    if (!this.canStart()) this.disarm();
    else if (!this.timer) this.arm(this.times.start, () => this.startHand());
  }

  /** Bot solo si hay UNA persona lista. */
  seatBot() {
    const at = this.indexOf(BOT_ID);
    if (this.ready().length !== 1 || !this.useBot) {
      if (at >= 0) this.seats[at] = null;
      return;
    }
    if (at < 0) {
      // Enfrente de la persona, si se puede.
      const me = this.seats.indexOf(this.ready()[0]);
      const free = [4, 3, 5, 2, 6, 1, 7].map((k) => (me + k) % SEATS).find((k) => !this.seats[k]);
      this.seats[free] = {
        userId: BOT_ID, name: 'Kiwi Bot', bot: true, betId: null, stack: BOT_STACK, start: BOT_STACK,
        connected: true, leaving: false, sitOut: false, away: null, ...noHand(),
      };
    } else if (this.seats[at].stack < BB * 10) {
      this.seats[at].stack = BOT_STACK;
      this.seats[at].start = BOT_STACK;
    }
  }

  /** Índices desde el siguiente a `from`, dando la vuelta, que cumplan `test`. */
  ring(from, test) {
    return Array.from({ length: SEATS }, (_, k) => (from + 1 + k + SEATS) % SEATS)
      .filter((i) => this.seats[i] && test(this.seats[i]));
  }

  live() { return this.seats.filter((s) => s?.inHand && !s.folded); }

  startHand() {
    this.seatBot();
    if (!this.canStart()) return;
    const players = new Set(this.ready());
    for (const s of this.seats) if (s?.bot) players.add(s);
    this.cancelled = false;
    this.board = [];
    this.street = 0;
    this.deck = this.deckFactory();
    [this.button] = this.ring(this.button, (s) => players.has(s));
    const order = this.ring(this.button, (s) => players.has(s)); // termina en el botón
    // Mano a mano, el botón es la ciega chica y habla primero.
    if (order.length === 2) order.reverse();
    for (const i of order) Object.assign(this.seats[i], noHand(), { inHand: true, start: this.seats[i].stack });
    this.order = order;
    this.pay(order[0], SB);
    this.pay(order[1], BB);
    this.blinds = [order[0], order[1]];
    this.currentBet = BB;
    this.minRaise = BB;
    for (let n = 0; n < 2; n += 1) for (const i of order) this.seats[i].hole.push(this.draw());
    this.phase = 'dealing';
    this.turn = null;
    this.arm(this.times.deal * 2 * order.length + this.times.dealEnd, () => this.beginStreet(order[1]));
  }

  draw() { return this.tag(this.deck.pop()); }

  /** Mete fichas de un jugador a su apuesta; all-in si no le alcanza. */
  pay(i, amount) {
    const s = this.seats[i];
    const n = Math.min(amount, s.stack);
    s.stack -= n;
    s.bet += n;
    s.total += n;
    if (!s.stack) s.allIn = true;
  }

  beginStreet(from) {
    this.phase = 'playing';
    return this.advance(from);
  }

  /** Pasa el turno al siguiente que deba decidir, o cierra la calle. */
  advance(from) {
    this.disarm();
    this.turn = null;
    if (this.live().length === 1) return this.finish();
    const open = this.live().filter((s) => !s.allIn);
    const settled = !open.length || (open.length === 1 && open[0].bet >= this.currentBet);
    const [next] = settled ? []
      : this.ring(from, (s) => s.inHand && !s.folded && !s.allIn && (!s.acted || s.bet < this.currentBet));
    if (next != null) {
      this.turn = next;
      const s = this.seats[next];
      if (s.bot) this.arm(this.times.bot, () => this.botAct(next));
      else this.arm(this.times.turn, () => this.timeout(next));
      return undefined;
    }
    if (settled && this.street < 3) {
      // Ya nadie puede apostar: se destapan las manos y corren las cartas.
      this.returnUncalled();
      this.phase = 'runout';
      this.arm(this.times.runout, () => this.nextStreet());
      return undefined;
    }
    return this.nextStreet();
  }

  nextStreet() {
    if (this.street === 3) return this.finish();
    this.street += 1;
    for (let n = this.street === 1 ? 3 : 1; n > 0; n -= 1) this.board.push(this.draw());
    for (const s of this.seats) if (s?.inHand) Object.assign(s, { bet: 0, acted: false, last: s.folded || s.allIn ? s.last : null });
    this.currentBet = 0;
    this.minRaise = BB;
    if (this.phase === 'runout') {
      this.arm(this.times.runout, () => this.nextStreet());
      return undefined;
    }
    return this.advance(this.button);
  }

  /** Qué puede hacer el del turno. */
  options(s) {
    const owed = this.currentBet - s.bet;
    const maxTo = s.bet + s.stack;
    // Un all-in que no completa la subida mínima no reabre las subidas a quien
    // ya había hablado.
    const canRaise = s.stack > owed && (!s.acted || owed >= this.minRaise)
      && this.live().some((o) => o !== s && !o.allIn);
    return { toCall: Math.min(owed, s.stack), canRaise, minTo: Math.min(this.currentBet + this.minRaise, maxTo), maxTo };
  }

  act(userId, action, to) {
    return this.run(() => {
      const s = this.seats[this.turn];
      if (this.phase !== 'playing' || !s || s.userId !== userId) throw fail('turno');
      s.sitOut = false;
      return this.play(this.turn, action, to);
    });
  }

  play(i, action, to) {
    const s = this.seats[i];
    const o = this.options(s);
    if (action === 'fold') {
      s.folded = true;
    } else if (action === 'check') {
      if (o.toCall) throw fail('turno');
    } else if (action === 'call') {
      if (!o.toCall) throw fail('turno');
      this.pay(i, o.toCall);
    } else if (action === 'raise') {
      if (!o.canRaise) throw fail('turno');
      if (!Number.isInteger(to) || to < o.minTo || to > o.maxTo) throw fail('limite');
      if (to - this.currentBet >= this.minRaise) this.minRaise = to - this.currentBet;
      action = this.currentBet ? 'raise' : 'bet';
      this.pay(i, to - s.bet);
      this.currentBet = to;
    } else {
      throw fail('turno');
    }
    s.acted = true;
    s.last = s.allIn ? 'allIn' : action;
    return this.advance(i);
  }

  timeout(i) {
    const s = this.seats[i];
    s.sitOut = true; // no traba la mesa en las siguientes manos
    return this.play(i, this.options(s).toCall ? 'fold' : 'check');
  }

  botAct(i) {
    const s = this.seats[i];
    const o = this.options(s);
    const pot = this.seats.reduce((n, x) => n + (x?.total ?? 0), 0);
    const eq = equity(s.hole, this.board, this.live().length - 1);
    const dice = Math.random();
    const raiseTo = (frac) => {
      const want = this.currentBet + Math.max(this.minRaise, Math.round(((pot + o.toCall) * frac) / 10) * 10);
      return Math.min(o.maxTo, Math.max(o.minTo, want));
    };
    if (!o.toCall) {
      if (o.canRaise && (eq > 0.6 ? dice < 0.7 : dice < 0.12)) return this.play(i, 'raise', raiseTo(0.4 + Math.random() * 0.4));
      return this.play(i, 'check');
    }
    // Quien apuesta fuerte suele traer algo: exige más mientras más cueste.
    const need = o.toCall / (pot + o.toCall) + 0.04 + 0.12 * Math.min(1, o.toCall / (BB * 20));
    if (o.canRaise && eq > 0.74 && dice < 0.55) return this.play(i, 'raise', raiseTo(0.6 + Math.random() * 0.4));
    return this.play(i, eq > need ? 'call' : 'fold');
  }

  /** Lo que nadie igualó regresa a quien lo apostó. */
  returnUncalled() {
    const [a, b] = this.seats.filter((s) => s?.inHand).sort((x, y) => y.total - x.total);
    const extra = a.total - b.total;
    if (!extra) return;
    a.total -= extra;
    a.bet = Math.max(0, a.bet - extra);
    a.stack += extra;
  }

  async finish() {
    this.disarm();
    this.turn = null;
    this.returnUncalled();
    const live = this.live();
    const showdown = live.length > 1;
    if (showdown) {
      for (const s of live) {
        s.made = evaluate([...s.hole, ...this.board]);
        s.shown = true;
      }
    }
    const entries = this.order.map((i) => ({ i, total: this.seats[i].total, folded: this.seats[i].folded }));
    this.potWon = entries.reduce((n, e) => n + e.total, 0);
    for (const pot of sidePots(entries)) {
      const top = showdown ? Math.max(...pot.who.map((i) => this.seats[i].made.score)) : 0;
      // En orden desde la izquierda del botón: ahí van las fichas sueltas.
      const winners = this.ring(this.button, () => true)
        .filter((i) => pot.who.includes(i) && (!showdown || this.seats[i].made.score === top));
      winners.forEach((i, k) => {
        this.seats[i].won += Math.floor(pot.amount / winners.length) + (k < pot.amount % winners.length ? 1 : 0);
      });
    }
    for (const s of this.seats) if (s?.inHand) s.stack += s.won;

    if (await this.save()) {
      for (const s of this.seats) {
        if (!s?.inHand) continue;
        s.start = s.stack;
        if (!s.stack) s.betId = null; // su fila ya se borró
      }
    } else {
      this.cancelled = true;
      for (const s of this.seats) if (s?.inHand) Object.assign(s, { stack: s.start, won: 0, shown: false, made: null });
    }
    this.phase = 'result';
    this.arm(showdown ? this.times.result : this.times.fold, () => this.reset());
  }

  /** Guarda las fichas de todos (todo o nada). Falso = la mano no vale. */
  async save() {
    const items = this.seats.filter((s) => s?.inHand && !s.bot).map((s) => ({ betId: s.betId, amount: s.stack }));
    for (let n = 0; n < 3; n += 1) {
      try {
        await this.bank.saveStacks(items);
        return true;
      } catch (err) {
        this.log.error?.('poker_save', { message: err.message });
        if (err.code === 'fila') {
          // Esa entrada ya se devolvió (p. ej. la compu estuvo suspendida).
          this.seats = this.seats.map((s) => (s && s.betId === err.betId ? null : s));
          return false;
        }
        await sleep(this.times.settleRetry);
      }
    }
    return false;
  }

  async reset() {
    for (const s of this.seats) if (s) Object.assign(s, noHand());
    this.board = [];
    this.phase = 'waiting';
    this.blinds = null;
    for (let i = 0; i < SEATS; i += 1) {
      if (!this.seats[i]?.leaving) continue;
      try {
        await this.cashOut(i);
      } catch (err) {
        // Sus fichas ya están guardadas en su fila: refundStale se las regresa.
        this.log.error?.('poker_cashout', { message: err.message });
        clearTimeout(this.seats[i].away);
        this.seats[i] = null;
      }
    }
    if (this.canStart()) this.startHand();
    else this.seatBot();
  }

  /** Filas vivas, para que nadie las tome por huérfanas. */
  betIds() { return this.seats.filter((s) => s?.betId).map((s) => s.betId); }

  /** Apagado ordenado: cada quien recupera lo que tenía al empezar la mano. */
  shutdown() {
    const p = this.queue.then(async () => {
      if (this.closed) return;
      this.closed = true;
      this.disarm();
      const items = this.seats.filter((s) => s?.betId).map((s) => ({ betId: s.betId, userId: s.userId, payout: s.start }));
      for (const s of this.seats) clearTimeout(s?.away);
      if (items.length) await this.bank.settle(items, 'poker', 'devolucion');
    });
    this.queue = p.catch(() => {});
    return p;
  }

  // ── Lo que ve cada quien ──────────────────────────────────────────────────
  /** Las cartas ajenas viajan solo con su id hasta que se muestran. */
  view(userId) {
    const me = this.indexOf(userId);
    const mine = this.seats[me];
    const over = this.phase === 'result';
    return {
      seq: this.seq,
      phase: this.phase,
      msLeft: this.msLeft(),
      msTotal: this.msTotal,
      dealMs: this.times.deal,
      minBuy: MIN_BUY,
      maxBuy: MAX_BUY,
      bigBlind: BB,
      you: mine && !mine.leaving ? me : null,
      turn: this.turn,
      button: this.button,
      blinds: this.blinds || null,
      order: this.phase === 'dealing' ? this.order : null,
      board: this.board,
      // En la mesa ya recogido; lo de esta ronda sigue frente a cada quien.
      pot: this.seats.reduce((n, s) => n + (s ? s.total - (over ? 0 : s.bet) : 0), 0),
      cancelled: this.cancelled,
      options: this.phase === 'playing' && mine && this.turn === me ? this.options(mine) : null,
      // Tu mejor mano hasta ahora, para no tener que contarla.
      hint: mine?.inHand && !mine.folded && this.board.length ? evaluate([...mine.hole, ...this.board]).cat : null,
      seats: this.seats.map((s) => {
        if (!s) return null;
        const show = s === mine || s.shown || (this.phase === 'runout' && !s.folded);
        return {
          userId: s.userId,
          name: s.name,
          bot: s.bot,
          connected: s.connected,
          sitOut: s.sitOut,
          stack: s.stack,
          bet: over ? 0 : s.bet,
          inHand: s.inHand,
          folded: s.folded,
          allIn: s.allIn,
          last: s.last,
          won: s.won,
          made: s.shown ? s.made.cat : null,
          best: s.shown && s.won ? s.made.best.map((c) => c.id) : null,
          cards: show ? s.hole : s.hole.map((c) => ({ id: c.id })),
        };
      }),
    };
  }
}

module.exports = { PokerTable, sidePots, equity, SB, BB, MIN_BUY, MAX_BUY, BOT_ID };
