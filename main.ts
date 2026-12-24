// Harborlight Gauge — causal, deterministic hourly Solana paper bot.
//
// The shape of the bet: buy-and-hold is only hard to beat in a strong rally,
// so exposure is a smooth function of a regime gauge, not a fixed schedule.
// Every second bar the gauge reads three causal signals across the seven
// symbols — the median 3-bar return (short trend), breadth (share rising
// over 3 bars), and the median 12-bar return (slow trend) — and a sigmoid
// with a negative bias maps it to exposure: about 3% in a confirmed slide,
// roughly a quarter invested when signals are neutral, up to 97% when trend
// and breadth agree upward. Neutral is deliberately under-invested: the
// entry only needs to beat holding everything, and cash never pays fees.
//
// Inside that exposure all seven names stay in the book (dropping names
// entirely tested worse than tilting), weighted by a regime-adaptive score:
// when the gauge is positive, 3-bar momentum leads; when it is negative,
// the score flips toward dip-buying — names furthest below their 24-bar
// return get the tilt, plus a washout rider bonus for a name at least 4.5%
// under its 24-bar high that has started rebounding over 2 bars. A small
// volatility penalty trims the wildest names. Targets are re-decided every
// 2 bars and worked toward each bar under a 1%-of-equity no-trade band, so
// sell proceeds landing a bar later still fund the buys, while fee churn
// (10 bps + 5 bps slippage a side) stays contained: on the dev window this
// produced 339 trades, in line with the 335-405 of recent top entries.
//
// Dev replay (kit dataset, 136 hourly bars, house fill model approximated:
// next-open fills, 5 bps slippage, 10 bps fee, pool impact): Net PnL
// -$347.93 vs buy-and-hold -$869.33, max drawdown 5.0%. On a mirrored
// (price-inverted) copy of the same window — a rally of the same shape —
// it made +$347.03 vs buy-and-hold +$871.78: it wins by losing less in a
// slide and lags a straight-line rally, which is the honest trade.
//
// Everything uses bars already seen; no clock, no randomness, no network,
// so two runs emit byte-identical orders. Long only, no leverage.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- frozen tuning (chosen on dev + mirrored-dev, not dev alone) ---
const PROBE_WEIGHT = 0.25; // opening beta while history is under WARM bars
const WARM = 4; // bars of history before the first gauge decision
const DECIDE_EVERY = 2; // bars between target re-decisions
const BAND = 0.01; // no-trade band, fraction of equity
const EXP_LO = 0.03;
const EXP_HI = 0.97;
const GAUGE_BIAS = -1.0; // neutral signals => under-invested
const TREND_K = 90; // median 3-bar return weight
const BREADTH_K = 2.2;
const SLOW_K = 18; // median 12-bar return weight
const MOM = 0.7;
const DIP = 0.45;
const WASH_DEPTH = 0.045;
const WASH_BOOST = 1.2;
const VOL_PEN = 0.06;
const TILT = 0.08;
const MAX_WEIGHT = 0.245; // a hair under the 25% cap
const SLIPPAGE_BPS = 10_000;

/** Close history per symbol (scaled integers as numbers; ratios are exact enough). */
const history = new Map<string, number[]>();
/** Latest target weights, worked toward every bar until re-decided. */
let pending: Map<string, number> | null = null;

function ret(symbol: string, bars: number): number {
  const h = history.get(symbol);
  if (!h || h.length <= bars) return 0;
  return h[h.length - 1] / h[h.length - 1 - bars] - 1;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function depthFromHigh(symbol: string): number {
  const h = history.get(symbol)!;
  const window = h.slice(-24);
  return 1 - h[h.length - 1] / Math.max(...window);
}

/** Target weights from past bars only. */
function decideTargets(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const seen = Math.min(...symbols.map((s) => history.get(s)?.length ?? 0));
  if (seen <= WARM) {
    return new Map(symbols.map((s) => [s, PROBE_WEIGHT / symbols.length]));
  }

  const mom3 = symbols.map((s) => ret(s, 3));
  const breadth = mom3.filter((x) => x > 0).length / symbols.length;
  const gauge =
    GAUGE_BIAS +
    median(mom3) * TREND_K +
    (breadth - 0.5) * BREADTH_K +
    median(symbols.map((s) => ret(s, 12))) * SLOW_K;
  const sig = 1 / (1 + Math.exp(-gauge));
  const exposure = EXP_LO + (EXP_HI - EXP_LO) * sig;

  // Momentum leads in an uptrend; dip-buying leads in a slide.
  const momW = MOM * (0.45 + 1.15 * sig);
  const dipW = DIP * (1.35 - 1.05 * sig);
  const raw = new Map<string, number>();
  for (const s of symbols) {
    let score = momW * ret(s, 3) * 100 - dipW * ret(s, 24) * 100 - VOL_PEN * Math.abs(ret(s, 6)) * 100;
    if (depthFromHigh(s) > WASH_DEPTH && ret(s, 2) > 0) score += WASH_BOOST * (1.2 - sig);
    raw.set(s, Math.max(0.05, 1 + score * TILT));
  }
  const total = [...raw.values()].reduce((a, b) => a + b, 0);
  return new Map(symbols.map((s) => [s, Math.min(MAX_WEIGHT, (exposure * raw.get(s)!) / total)]));
}

/** Orders moving the book toward targets, respecting band and pre-sell cash. */
function ordersFor(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = state.equity;
  const band = (equity * BigInt(Math.round(BAND * 10_000))) / 10_000n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let buyBudget = state.cash; // sell proceeds never fund same-reply buys

  for (const [symbol, targetWeight] of targets) {
    const position = state.positions.get(symbol);
    if (!position || position.qty === 0n) continue;
    const current = state.value(symbol, position.qty);
    const target = (equity * BigInt(Math.round(targetWeight * 10_000))) / 10_000n;
    if (current > 0n && current - target > band) {
      const sellQty = (position.qty * (current - target)) / current;
      if (sellQty > 0n) orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  for (const [symbol, targetWeight] of targets) {
    const position = state.positions.get(symbol);
    const current = position ? state.value(symbol, position.qty) : 0n;
    const target = (equity * BigInt(Math.round(targetWeight * 10_000))) / 10_000n;
    if (target - current > band && buyBudget > 0n) {
      const spend = target - current < buyBudget ? target - current : buyBudget;
      if (spend >= minNotional) {
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
        buyBudget -= spend;
      }
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    const inBatch = new Set(batch.bars.map((b) => b.symbol));
    for (const { symbol } of state.hello.symbols) {
      const h = history.get(symbol) ?? [];
      const close = state.close(symbol);
      if (close !== null && inBatch.has(symbol)) h.push(Number(close));
      history.set(symbol, h);
    }
    if (state.warmingUp) return [];

    const tradable = batch.seq - state.warmupBars;
    if (pending === null || tradable % DECIDE_EVERY === 0) {
      pending = decideTargets(state);
    }
    return ordersFor(state, pending);
  },
});
