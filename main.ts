// Hourly Solana bot: a momentum-tilted buy-and-hold with regime exposure,
// for a 72-hour scored window of 1h bars.
//
// Idea, in one paragraph: buy-and-hold spreads cash evenly over all seven
// symbols whatever they are doing, and stays fully invested through a
// sell-off. This bot keeps that diversified core (so a broad rally is never
// missed while waiting for a perfect signal), tilts half its exposure
// toward the names with the strongest volatility-adjusted momentum, and
// scales total exposure down when breadth and SOL's trend say the complex
// is falling, back up quickly when SOL bounces. Re-ranking only daily and
// trading only gaps over 5% of equity keeps the 10 bps fee from eating the
// edge; disaster stops are wide so hourly noise does not whipsaw it out.
//
// Rules:
//   - Per symbol, from its own closes (warm-up bars included): EMA(6),
//     EMA(18), returns over 6/12/24 bars, and volatility as the mean absolute
//     hourly log return over the last 24 bars. Score blends the returns
//     (24-bar weighted most) plus the EMA spread, divided by volatility.
//   - Every 24 scored bars it re-ranks and resets targets: half the
//     exposure is an equal-weight core over all names, half follows
//     positive momentum scores inverse-volatility scaled, each name capped
//     at 24% of equity.
//   - Exposure follows regime: ~97% when breadth (names above EMA(18)) is
//     healthy and SOL is above its EMA(18), stepping down through 85/62%
//     to 38% in a broad downtrend, capped at 50% after a 5% SOL drop over
//     24 bars, and lifted back to at least 85% on a 1% SOL bounce over
//     6 bars, because rebounds after a washout are fast in these names.
//   - Between re-ranks it only moves a position toward its target when the
//     gap exceeds 5% of equity. Sell proceeds cannot fund buys in the same
//     reply, hence the cash buffer; a refused order is retried next bar
//     while the gap remains.
//   - Risk exits override targets at any bar: a position worth 12% under
//     its cost, or 15% under the highest close since entry, or closing
//     3.5% under EMA(18) with EMA(6) below it, is sold whole and that
//     symbol is benched for 12 bars.
//   - With almost no history (no warm-up) it starts near fully invested
//     equal-weight like the baseline, then tilts as history builds.
//   - Deterministic: float arithmetic on bar data only, no clock, no
//     environment, no randomness. Ties break by symbol name.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 6;
const SLOW = 18;
const TOP_K = 4;
const RERANK_EVERY = 24;
const DEADBAND = 0.05; // fraction of equity before a target gap is traded
const MAX_WEIGHT = 0.24;
const SLIPPAGE_BPS = 300;
const STOP_LOSS = 0.88; // sell at 12% under cost: disaster only, no whipsaw
const TRAIL = 0.85; // sell at 15% under the peak close since entry
const BENCH_BARS = 12;

interface Series {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  peak: number; // highest close while held, 0 when flat
  benchUntil: number; // scored-bar index before which entries are blocked
}

const series = new Map<string, Series>();
const targets = new Map<string, number>(); // symbol -> target fraction of equity
let ordersSent = 0;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: null, emaSlow: null, peak: 0, benchUntil: -1 };
    series.set(symbol, s);
  }
  return s;
}

function pushBar(bar: Bar, priceScale: number): void {
  const s = getSeries(bar.symbol);
  const close = Number(bar.c) / 10 ** priceScale;
  if (!(close > 0)) return;
  s.closes.push(close);
  if (s.closes.length > 240) s.closes.shift();
  const kf = 2 / (FAST + 1);
  const ks = 2 / (SLOW + 1);
  s.emaFast = s.emaFast === null ? close : s.emaFast + kf * (close - s.emaFast);
  s.emaSlow = s.emaSlow === null ? close : s.emaSlow + ks * (close - s.emaSlow);
}

function ret(s: Series, bars: number): number | null {
  const n = s.closes.length;
  if (n <= bars) return null;
  return s.closes[n - 1] / s.closes[n - 1 - bars] - 1;
}

function volatility(s: Series): number {
  const n = s.closes.length;
  const from = Math.max(1, n - 24);
  let sum = 0;
  let count = 0;
  for (let i = from; i < n; i++) {
    sum += Math.abs(Math.log(s.closes[i] / s.closes[i - 1]));
    count++;
  }
  return count === 0 ? 0.01 : Math.max(sum / count, 0.0015);
}

interface Candidate {
  symbol: string;
  score: number;
  vol: number;
}

function rank(scoredBar: number): Candidate[] {
  // Every symbol is scored, eligible or not: the portfolio is a tilted
  // buy-and-hold, so weak names get a small weight rather than zero and the
  // bot never misses a broad rally while waiting for a perfect signal.
  const out: Candidate[] = [];
  for (const [symbol, s] of series) {
    if (s.closes.length < 2 || s.emaFast === null || s.emaSlow === null) continue;
    if (scoredBar < s.benchUntil) continue;
    const r6 = ret(s, Math.min(6, s.closes.length - 1)) ?? 0;
    const r12 = ret(s, Math.min(12, s.closes.length - 1)) ?? 0;
    const r24 = ret(s, Math.min(24, s.closes.length - 1)) ?? 0;
    const vol = volatility(s);
    const drift = 0.25 * r6 + 0.35 * r12 + 0.4 * r24;
    const emaSpread = s.emaFast / s.emaSlow - 1;
    out.push({ symbol, score: (drift + 0.5 * emaSpread) / (vol * 10), vol });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function setTargets(scoredBar: number, heldSymbols: Set<string>): void {
  void heldSymbols;
  const ranked = rank(scoredBar);
  targets.clear();
  if (ranked.length === 0) return;
  // Regime exposure from breadth (share of names above their slow EMA) and
  // SOL's own trend. With almost no history (a window with no warm-up) the
  // breadth reading is meaningless, so start near fully invested like the
  // baseline and let later re-ranks tilt and de-risk.
  const sol = series.get('SOL');
  const history = sol?.closes.length ?? 0;
  let above = 0;
  let counted = 0;
  for (const s of series.values()) {
    if (s.emaSlow === null || s.closes.length < 12) continue;
    counted++;
    if (s.closes[s.closes.length - 1] > s.emaSlow) above++;
  }
  const breadth = counted === 0 ? 0.5 : above / counted;
  const solClose = sol?.closes[sol.closes.length - 1];
  const solAbove = sol !== undefined && sol.emaSlow !== null && solClose !== undefined && solClose > sol.emaSlow;
  const solR24 = sol === undefined ? null : ret(sol, Math.min(24, sol.closes.length - 1));
  let exposure: number;
  if (history < 12) exposure = 0.97;
  else if (breadth >= 0.57 && solAbove) exposure = 0.97;
  else if (breadth >= 0.43) exposure = 0.85;
  else if (breadth >= 0.29) exposure = 0.62;
  else exposure = 0.38;
  if (solR24 !== null && solR24 < -0.05 && history >= 24) exposure = Math.min(exposure, 0.5);
  // Rebounds after a washout are fast in these names: a strong 6-bar SOL
  // bounce lifts exposure again without waiting for breadth to repair.
  const solR6 = sol === undefined ? null : ret(sol, Math.min(6, sol.closes.length - 1));
  if (solR6 !== null && solR6 > 0.01) exposure = Math.max(exposure, 0.85);
  // Half the exposure is an equal-weight core over every ranked name; the
  // other half follows positive momentum scores, inverse-volatility scaled.
  // The top name can therefore reach roughly double its equal weight while
  // the weakest still keeps a core stake in case it turns.
  const core = (exposure * 0.5) / ranked.length;
  let tiltSum = 0;
  const tiltRaw = new Map<string, number>();
  for (const c of ranked) {
    const raw = Math.max(c.score, 0) / c.vol;
    tiltRaw.set(c.symbol, raw);
    tiltSum += raw;
  }
  for (const c of ranked) {
    const tilt = tiltSum > 0 ? (exposure * 0.5 * (tiltRaw.get(c.symbol) ?? 0)) / tiltSum : core;
    targets.set(c.symbol, Math.min(core + tilt, MAX_WEIGHT));
  }
  void TOP_K;
}

await runBars({
  onBatch(state, batch) {
    const scaleOf = new Map(state.hello.symbols.map((s) => [s.symbol, s.price_scale]));
    for (const bar of batch.bars) pushBar(bar, scaleOf.get(bar.symbol) ?? 0);
    if (state.warmingUp) return [];
    const scoredBar = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (!(equity > 0)) return [];

    // Peak tracking and hard risk exits first; they bench the symbol.
    const sells: SellInput[] = [];
    const exiting = new Set<string>();
    for (const [symbol, held] of state.positions) {
      if (held.qty <= 0n) continue; // dust rows carry nothing to sell
      const s = getSeries(symbol);
      const close = s.closes[s.closes.length - 1];
      if (close !== undefined && close > s.peak) s.peak = close;
      const value = Number(state.value(symbol, held.qty));
      const cost = Number(held.cost);
      const broken =
        (cost > 0 && value < cost * STOP_LOSS) ||
        (s.peak > 0 && close !== undefined && close < s.peak * TRAIL) ||
        (s.emaSlow !== null && s.emaFast !== null && close !== undefined && close < s.emaSlow * 0.965 && s.emaFast < s.emaSlow);
      if (broken) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_BPS });
        exiting.add(symbol);
        targets.delete(symbol);
        s.benchUntil = scoredBar + BENCH_BARS;
        s.peak = 0;
      }
    }
    for (const symbol of series.keys()) {
      if (!state.positions.has(symbol)) getSeries(symbol).peak = 0;
    }

    const heldSymbols = new Set([...state.positions].filter(([, h]) => h.qty > 0n).map(([sym]) => sym));
    if (scoredBar % RERANK_EVERY === 0) setTargets(scoredBar, heldSymbols);
    // Late in the window, if too few trades have happened to clear the
    // minimum-trades guardrail, re-rank now so rotation can still occur.
    if (scoredBar === 48 && ordersSent < 8) setTargets(scoredBar, heldSymbols);

    // Move positions toward targets when the gap is worth paying fees for.
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const deadband = scoredBar >= 48 && ordersSent < 8 ? 0.02 : DEADBAND;
    let cash = Number(state.cash);
    const buys: BuyInput[] = [];
    const symbols = state.hello.symbols.map((s) => s.symbol).sort();
    for (const symbol of symbols) {
      if (exiting.has(symbol)) continue;
      const held = state.positions.get(symbol);
      const heldValue = held === undefined ? 0 : Number(state.value(symbol, held.qty));
      const targetValue = (targets.get(symbol) ?? 0) * equity;
      const gap = targetValue - heldValue;
      if (gap < -deadband * equity && held !== undefined && held.qty > 0n) {
        // Trim or exit: sell the excess fraction of the position.
        const frac = Math.min(1, -gap / Math.max(heldValue, 1));
        const qty = frac >= 0.999 ? held.qty : (held.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
        if (qty > 0n && -gap >= minNotional) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
          if (frac >= 0.999) getSeries(symbol).peak = 0;
        }
      } else if (gap > deadband * equity) {
        const room = Number(state.weightRoom(symbol));
        const spend = Math.min(gap, cash, room);
        if (spend >= Math.max(minNotional, 0.02 * equity)) {
          buys.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(spend)),
            max_slippage_bps: SLIPPAGE_BPS,
          });
          cash -= spend;
        }
      }
    }

    const cap = state.hello.caps.max_orders_per_bar;
    const orders = [...sells, ...buys].slice(0, cap);
    ordersSent += orders.length;
    void BPS;
    return orders;
  },
});
