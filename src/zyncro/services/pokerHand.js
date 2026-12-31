/**
 * Evaluador de manos de poker: la mejor de 5 entre 5, 6 o 7 cartas.
 * `score` se compara directo (mayor gana, igual = empate).
 */

const CATS = ['high', 'pair', 'twoPair', 'trips', 'straight', 'flush', 'full', 'quads', 'straightFlush'];
const VALUE = { J: 11, Q: 12, K: 13, A: 14 };
const val = (c) => VALUE[c.r] || Number(c.r);

/** Carta alta de la mejor escalera entre esos valores, o 0. El As vale 14 o 1. */
function straightHigh(values) {
  let bits = 0;
  for (const v of values) bits |= 1 << v;
  if (bits & (1 << 14)) bits |= 2;
  for (let hi = 14; hi >= 5; hi -= 1) {
    const need = 31 << (hi - 4);
    if ((bits & need) === need) return hi;
  }
  return 0;
}

function evaluate(cards) {
  const sorted = [...cards].sort((a, b) => val(b) - val(a));
  const by = new Map();
  for (const c of sorted) by.set(val(c), [...(by.get(val(c)) || []), c]);
  // Grupos por tamaño y luego por valor: póker/trío/par más alto primero.
  const groups = [...by.values()].sort((a, b) => b.length - a.length || val(b[0]) - val(a[0]));

  const done = (cat, best, tb = best.map(val)) => ({
    cat: CATS[cat],
    best,
    score: [cat, ...tb, 0, 0, 0, 0, 0].slice(0, 6).reduce((n, x) => n * 15 + x, 0),
  });
  const run = (from, hi) => [0, 1, 2, 3, 4].map((k) => {
    const v = hi - k === 1 ? 14 : hi - k;
    return from.find((c) => val(c) === v);
  });
  const withKickers = (main) => [...main, ...sorted.filter((c) => !main.includes(c))].slice(0, 5);

  const suited = ['S', 'H', 'D', 'C'].map((s) => sorted.filter((c) => c.s === s)).find((g) => g.length >= 5);
  if (suited) {
    const hi = straightHigh(suited.map(val));
    if (hi) return done(8, run(suited, hi), [hi]);
  }
  const [a, b] = groups;
  if (a.length === 4) return done(7, withKickers(a));
  if (a.length === 3 && b?.length >= 2) return done(6, [...a, ...b.slice(0, 2)]);
  if (suited) return done(5, suited.slice(0, 5));
  const hi = straightHigh(by.keys());
  if (hi) return done(4, run(sorted, hi), [hi]);
  if (a.length === 3) return done(3, withKickers(a));
  if (a.length === 2 && b?.length === 2) return done(2, withKickers([...a, ...b]));
  if (a.length === 2) return done(1, withKickers(a));
  return done(0, sorted.slice(0, 5));
}

module.exports = { evaluate, CATS };
