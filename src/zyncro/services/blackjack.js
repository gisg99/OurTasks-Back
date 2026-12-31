/**
 * Mesa de Blackjack (1–8 jugadores contra la casa). Motor sin BD ni sockets:
 * recibe el banco y avisa de cada cambio, para poder probarlo aislado.
 *
 * Reglas: 6 barajas; el dealer se planta en 17; blackjack paga 3:2; se puede
 * doblar con las dos primeras cartas. Con dos cartas del mismo VALOR (8-8, 10-K)
 * se puede dividir una vez en dos manos, cada una con su apuesta; los ases
 * divididos reciben una sola carta, y un 21 tras dividir no es blackjack (1:1).
 * Si el dealer trae blackjack, la mano termina de inmediato.
 *
 * Fases: betting → dealing (solo animación) → playing → dealer → result → betting…
 */

const { GameTable, shuffled, fail, sleep, SEATS } = require('./gameTable');

const MIN_BET = 10;
const MAX_BET = 5000;
const MAX_HANDS = 2;
const JUEGO = 'blackjack';

const TIMES = {
  bet: 15000, // desde la primera apuesta
  turn: 20000, // por jugada
  turnMax: 45000, // tope por mano (acota cuánto dura una ronda)
  deal: 160, // por carta del reparto inicial, para que se vea caer cada una
  dealEnd: 700, // lo que tarda en voltearse la última
  dealer: 900, // entre cartas del dealer
  result: 7000,
  settleRetry: 1000,
};

const newShoe = () => shuffled(6);

/** Valor de una mano: { total, soft } (soft = hay un As contando 11). */
function handValue(cards) {
  let total = 0;
  let aces = 0;
  for (const { r } of cards) {
    if (r === 'A') { aces += 1; total += 1; } else total += Number(r) || 10;
  }
  const soft = aces > 0 && total + 10 <= 21;
  return { total: soft ? total + 10 : total, soft };
}

const isNatural = (cards) => cards.length === 2 && handValue(cards).total === 21;

const cardValue = ({ r }) => (r === 'A' ? 11 : Number(r) || 10);

/** Resultado y pago TOTAL (incluye la apuesta) de una mano contra el dealer. */
function outcome(cards, bet, dealer, split = false) {
  const p = handValue(cards).total;
  const d = handValue(dealer).total;
  if (p > 21) return { result: 'bust', payout: 0 };
  if (isNatural(cards) && !split) {
    return isNatural(dealer)
      ? { result: 'push', payout: bet }
      : { result: 'blackjack', payout: bet + Math.floor(bet * 1.5) };
  }
  if (isNatural(dealer)) return { result: 'lose', payout: 0 };
  if (d > 21 || p > d) return { result: 'win', payout: bet * 2 };
  if (p === d) return { result: 'push', payout: bet };
  return { result: 'lose', payout: 0 };
}

const newHand = (bet, betId, status) => ({
  bet, betId, status, cards: [], split: false, doubled: false, result: null, payout: 0,
});

class BlackjackTable extends GameTable {
  constructor({ times = {}, shoeFactory = newShoe, ...deps }) {
    super(JUEGO, deps, { ...TIMES, ...times });
    this.shoeFactory = shoeFactory;
    this.shoe = [];
    this.dealer = [];
    this.phase = 'betting';
    this.turnEnds = 0;
  }

  // ── Asientos ──────────────────────────────────────────────────────────────
  sit(user) {
    return this.run(() => {
      const at = this.indexOf(user.id);
      if (at >= 0) {
        this.seats[at].leaving = false;
        this.seats[at].connected = true;
        return;
      }
      const free = this.seats.indexOf(null);
      if (free < 0) throw fail('llena');
      this.seats[free] = {
        userId: user.id, name: user.name, connected: true, leaving: false,
        hands: [], // vacío = sin apuesta en esta ronda
      };
    });
  }

  leave(userId) {
    return this.run(async () => {
      const i = this.indexOf(userId);
      if (i < 0) return;
      const s = this.seats[i];
      if (this.phase === 'betting' && s.hands.length) {
        const [h] = s.hands;
        const [r] = await this.bank.settle([{ betId: h.betId, userId, payout: h.bet }], JUEGO, 'devolucion');
        if (r) this.onBalance(userId, r.balance);
        s.hands = [];
      }
      if (!s.hands.length) {
        this.seats[i] = null;
        await this.maybeDeal();
        return;
      }
      // Con mano en juego: se planta y el asiento se libera al terminar.
      s.leaving = true;
      if (this.phase === 'dealing' || this.phase === 'playing') {
        for (const h of s.hands) if (h.status === 'playing') h.status = 'stand';
        if (this.turn === i) this.nextTurn();
      }
    });
  }

  /** Se cayó o volvió. Con apuesta viva conserva su lugar hasta que acabe la mano. */
  setConnected(userId, connected) {
    if (this.indexOf(userId) < 0) return Promise.resolve();
    return this.run(async () => {
      const i = this.indexOf(userId);
      if (i < 0) return;
      this.seats[i].connected = connected;
      if (!connected && !this.seats[i].hands.length) {
        this.seats[i] = null;
        await this.maybeDeal();
      }
    });
  }

  // ── Mano ──────────────────────────────────────────────────────────────────
  bet(userId, amount) {
    return this.run(async () => {
      const s = this.seats[this.indexOf(userId)];
      if (!s) throw fail('asiento');
      if (this.phase !== 'betting' || s.hands.length) throw fail('turno');
      if (!Number.isInteger(amount) || amount < MIN_BET || amount > MAX_BET) throw fail('limite');
      const { betId, balance } = await this.bank.place(userId, amount, JUEGO);
      s.hands = [newHand(amount, betId, 'ready')];
      this.onBalance(userId, balance);
      if (!this.timer) this.arm(this.times.bet, () => this.deal());
      await this.maybeDeal();
    });
  }

  /** Reparte sin esperar al reloj si ya apostaron todos los presentes. */
  maybeDeal() {
    if (this.phase !== 'betting') return undefined;
    const taken = this.seats.filter(Boolean);
    if (!taken.some((s) => s.hands.length)) { this.disarm(); return undefined; }
    if (taken.every((s) => s.hands.length || !s.connected)) return this.deal();
    return undefined;
  }

  draw() {
    if (!this.shoe.length) this.shoe = this.shoeFactory();
    return this.tag(this.shoe.pop());
  }

  deal() {
    this.disarm();
    if (this.shoe.length < 78) this.shoe = this.shoeFactory(); // queda < 25%
    const hands = this.allHands();
    this.dealer = [];
    for (let n = 0; n < 2; n += 1) {
      for (const s of hands) s.cards.push(this.draw());
      this.dealer.push(this.draw());
    }
    for (const s of hands) s.status = isNatural(s.cards) ? 'blackjack' : 'playing';
    this.phase = 'dealing';
    this.turn = null;
    const ms = this.times.deal * 2 * (hands.length + 1) + this.times.dealEnd;
    this.arm(ms, () => (isNatural(this.dealer) ? this.finish() : this.nextTurn()));
  }

  /** Todas las manos con apuesta, en orden de asiento. */
  allHands() { return this.seats.flatMap((s) => s?.hands ?? []); }

  /** La mano que se está jugando. */
  activeHand() { return this.seats[this.turn]?.hands.find((h) => h.status === 'playing'); }

  nextTurn() {
    this.disarm();
    const i = this.seats.findIndex((s) => s?.hands.some((h) => h.status === 'playing'));
    if (i >= 0) {
      this.phase = 'playing';
      this.turn = i;
      this.turnEnds = Date.now() + this.times.turnMax;
      this.armTurn();
      return;
    }
    this.turn = null;
    this.phase = 'dealer';
    this.arm(this.times.dealer, () => this.dealerStep());
  }

  armTurn() {
    const ms = Math.max(0, Math.min(this.times.turn, this.turnEnds - Date.now()));
    this.arm(ms, () => {
      this.activeHand().status = 'stand';
      this.nextTurn();
    });
  }

  act(userId, action) {
    return this.run(async () => {
      const seat = this.turn == null ? null : this.seats[this.turn];
      if (this.phase !== 'playing' || seat?.userId !== userId) throw fail('turno');
      const s = this.activeHand();
      if (action === 'stand') {
        s.status = 'stand';
      } else if (action === 'hit') {
        s.cards.push(this.draw());
      } else if (action === 'double') {
        if (s.cards.length !== 2) throw fail('turno');
        const { balance } = await this.bank.raise(s.betId, userId, s.bet, JUEGO);
        s.bet *= 2;
        s.doubled = true;
        s.cards.push(this.draw());
        s.status = 'stand';
        this.onBalance(userId, balance);
      } else if (action === 'split') {
        if (!this.canSplit(seat, s)) throw fail('turno');
        const { betId, balance } = await this.bank.place(userId, s.bet, JUEGO, 'dividir');
        const other = newHand(s.bet, betId, 'playing');
        other.cards = [s.cards.pop()];
        seat.hands.splice(seat.hands.indexOf(s) + 1, 0, other);
        const aces = s.cards[0].r === 'A';
        for (const h of [s, other]) {
          h.split = true;
          h.cards.push(this.draw());
          if (aces || handValue(h.cards).total === 21) h.status = 'stand';
        }
        this.onBalance(userId, balance);
      } else {
        throw fail('turno');
      }
      const { total } = handValue(s.cards);
      if (total > 21) s.status = 'bust';
      else if (total === 21) s.status = 'stand';
      if (s.status === 'playing') this.armTurn();
      else this.nextTurn();
    });
  }

  canSplit(seat, h) {
    return seat.hands.length < MAX_HANDS && h.cards.length === 2
      && cardValue(h.cards[0]) === cardValue(h.cards[1]);
  }

  dealerStep() {
    // Solo roba si alguien sigue vivo sin blackjack; si no, basta destapar.
    const contested = this.allHands().some((h) => h.status === 'stand');
    if (contested && handValue(this.dealer).total < 17) {
      // La primera pasada solo destapa la carta oculta.
      if (this.revealed) this.dealer.push(this.draw());
      this.revealed = true;
      this.arm(this.times.dealer, () => this.dealerStep());
      return undefined;
    }
    return this.finish();
  }

  async finish() {
    this.disarm();
    const items = [];
    for (const s of this.seats) {
      for (const h of s?.hands ?? []) {
        Object.assign(h, outcome(h.cards, h.bet, this.dealer, h.split));
        items.push({ betId: h.betId, userId: s.userId, payout: h.payout });
      }
    }
    let paid = null;
    for (let n = 0; n < 3 && !paid; n += 1) {
      try {
        paid = await this.bank.settle(items, JUEGO);
      } catch (err) {
        this.log.error?.('blackjack_settle', { message: err.message });
        await sleep(this.times.settleRetry);
      }
    }
    // Sin BD no hubo pago: las apuestas siguen abiertas y refundStale las devuelve.
    if (!paid) for (const h of this.allHands()) Object.assign(h, { result: 'refund', payout: h.bet });
    for (const r of paid || []) this.onBalance(r.userId, r.balance);
    this.phase = 'result';
    this.turn = null;
    this.arm(this.times.result, () => this.reset());
  }

  reset() {
    this.seats = this.seats.map((s) => (s && s.connected && !s.leaving ? { ...s, hands: [] } : null));
    this.dealer = [];
    this.revealed = false;
    this.phase = 'betting';
  }

  /** Apagado ordenado: devuelve lo que esté en juego. */
  shutdown() {
    const p = this.queue.then(async () => {
      if (this.closed) return;
      this.closed = true;
      this.disarm();
      if (this.phase === 'result') return; // ya se pagó
      const items = this.seats.flatMap((s) => (s?.hands ?? [])
        .map((h) => ({ betId: h.betId, userId: s.userId, payout: h.bet })));
      if (items.length) await this.bank.settle(items, JUEGO, 'devolucion');
    });
    this.queue = p.catch(() => {});
    return p;
  }

  // ── Lo que ve cada quien ──────────────────────────────────────────────────
  /** Estado para UN usuario. Las manos de todos se ven; la carta tapada del
   *  dealer viaja solo con su id (sin valor) hasta que la destapa. */
  view(userId) {
    const over = this.phase === 'result';
    const up = over || (this.phase === 'dealer' && this.revealed);
    const dealer = this.dealer.map((c, i) => (up || i === 0 ? c : { id: c.id }));
    const me = this.indexOf(userId);
    const active = this.phase === 'playing' ? this.activeHand() : null;
    const mine = active && me === this.turn;
    return {
      seq: this.seq,
      phase: this.phase,
      msLeft: this.msLeft(),
      msTotal: this.msTotal,
      turn: this.turn,
      dealMs: this.times.deal,
      canDouble: Boolean(mine && active.cards.length === 2),
      canSplit: Boolean(mine && this.canSplit(this.seats[me], active)),
      minBet: MIN_BET,
      maxBet: MAX_BET,
      you: me >= 0 && !this.seats[me].leaving ? me : null,
      dealer: { cards: dealer, total: dealer.length ? handValue(dealer.filter((c) => c.r)).total : null },
      seats: this.seats.map((s) => {
        if (!s) return null;
        return {
          userId: s.userId,
          name: s.name,
          connected: s.connected,
          hands: s.hands.map((h) => ({
            bet: h.bet,
            doubled: h.doubled,
            status: h.status,
            active: h === active,
            result: h.result,
            payout: over ? h.payout : 0,
            cards: h.cards,
            total: h.cards.length ? handValue(h.cards).total : null,
          })),
        };
      }),
    };
  }
}

module.exports = { BlackjackTable, handValue, isNatural, outcome, newShoe, SEATS, MIN_BET, MAX_BET };
