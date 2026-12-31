/**
 * Base de las mesas del casino: asientos, cola de operaciones y reloj.
 *
 * Todas las operaciones (jugadas y relojes) pasan por UNA cola: mientras se
 * espera a la BD no se cuela otra jugada.
 */

const crypto = require('crypto');

const SEATS = 8;
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUITS = ['S', 'H', 'D', 'C'];

/** `decks` barajas revueltas con azar criptográfico. */
function shuffled(decks) {
  const cards = [];
  for (let d = 0; d < decks; d += 1) for (const s of SUITS) for (const r of RANKS) cards.push({ r, s });
  for (let i = cards.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}

const fail = (code) => Object.assign(new Error(code), { code });
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

class GameTable {
  constructor(juego, { bank, onChange = () => {}, onBalance = () => {}, log = console }, times) {
    Object.assign(this, { juego, bank, onChange, onBalance, log, times });
    this.seats = Array(SEATS).fill(null);
    this.cardId = 0;
    this.turn = null; // índice de asiento
    this.seq = 0;
    this.timer = null;
    this.deadline = null;
    this.msTotal = 0;
    this.closed = false;
    this.queue = Promise.resolve();
  }

  run(fn) {
    const p = this.queue.then(async () => {
      if (this.closed) throw fail('cerrada');
      try { return await fn(); } finally { this.changed(); }
    });
    this.queue = p.catch(() => {});
    return p;
  }

  changed() {
    this.seq += 1;
    try { this.onChange(); } catch (err) { this.log.error?.(`${this.juego}_change`, { message: err.message }); }
  }

  disarm() {
    clearTimeout(this.timer);
    this.timer = null;
    this.deadline = null;
  }

  arm(ms, fn) {
    this.disarm();
    this.deadline = Date.now() + ms;
    this.msTotal = ms;
    const timer = setTimeout(() => {
      this.run(() => {
        // Si una jugada encolada antes ya movió la mesa, este reloj no cuenta.
        if (this.timer !== timer) return undefined;
        this.disarm();
        return fn();
      }).catch((err) => { if (err.code !== 'cerrada') this.log.error?.(`${this.juego}_timer`, { message: err.message }); });
    }, ms);
    this.timer = timer;
  }

  msLeft() { return this.deadline ? Math.max(0, this.deadline - Date.now()) : null; }

  indexOf(userId) { return this.seats.findIndex((s) => s?.userId === userId); }

  isSeated(userId) {
    const s = this.seats[this.indexOf(userId)];
    return Boolean(s && !s.leaving);
  }

  /** El id solo dice en qué orden salió: el front lo usa para animar la carta. */
  tag(card) { return { ...card, id: this.cardId += 1 }; }
}

module.exports = { GameTable, shuffled, fail, sleep, SEATS };
