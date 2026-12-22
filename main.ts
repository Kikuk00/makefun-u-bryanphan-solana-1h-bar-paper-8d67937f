// KestrelWash V (conservative cut): buy the washout at 92%, otherwise sit in cash.
//
// Scoring context drives the shape. A paid place needs net PnL above
// equal-weight buy-and-hold on a 72-bar hourly final, and places rank by
// PnL alone. With ten places paid, staying positive with tiny drawdown
// matters more than squeezing the last point of basket size. So the bot
// keeps two gears: near-zero exposure most of the time, and a big basket
// only when the tape has already flushed.
//
// Resting gear: two scout positions, half a percent of equity apiece, in
// whichever symbols look most beaten down once their own volatility is
// divided out (36-bar log return over its own dispersion). Scouts refresh
// every twelve bars; one up 2% is banked, one down 3% is cut. Their real
// job is the eight-trade guardrail: even on a dead-flat tape the refresh
// cadence plus a forced one-for-one swap (when a refresh would otherwise
// trade nothing and fills are still thin) manufactures enough fills,
// while the worst-case bleed stays at a few dollars.
//
// Harvest gear: when the equal-weight market is down more than 4% across
// 24 bars, the four most strained names take 23% each — 92% invested,
// 2pp under the 25% per-name cap with room for drift before the
// next-open fill. V changes vs IV, each re-validated 2026-12-22 on the
// dev window, split halves and rolling 72-bar windows: basket
// 4x22% -> 4x23% and bounce exit +2% -> +1.5% per 12 bars (the
// +1.5%..+1.75% plateau is identical on dev, so it is not a knife-edge
// fit). Together they lift full-dev PnL $738 -> $770 and rolling-window
// sum $1,053 -> $1,223, both halves up, drawdown 2.19% -> 2.29%. A
// larger 4x24% basket scored higher still but was left to the top-5
// aggressive cut; with ten places paid here, the extra point of drift
// room and lower drawdown are worth more than the marginal PnL.
// Rejected after re-testing: earlier/looser washout triggers, shorter
// strain windows, a five-name basket, faster scout rotation, wider
// scout exits — each lost on at least one split. The basket exits into
// strength when the 12-bar market return passes +1.5%; a 5%
// mark-to-entry loss stops it out (then twelve
// bars of rest), and a 24-bar clock caps the hold so capital is never
// parked through the final flatten. If the washout persists after a
// bounce exit, the next dip re-arms the basket, harvesting one long
// flush in slices.
//
// No momentum gear, deliberately: chasing strength bought local tops and
// churned fees in every regime except a clean drift up. Trailing
// buy-and-hold in a straight-up final is the accepted cost; the payoff is
// positive PnL at low-single-digit drawdown in down, flat, and choppy
// tapes, where buy-and-hold is deeply negative and easy to beat.
//
// Everything is a pure function of closes already shown (warm-up bars are
// history; short histories shrink the lookbacks). No clock, no random
// numbers, name order breaks ties: two runs emit identical orders. Sale
// proceeds cannot fund same-reply buys, so any target the cash on hand
// cannot cover is remembered and finished on the next bar.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// Tuning constants. Weights are equity fractions, returns are plain
// fractions, spans and cadences are in bars.
const TUNE = {
  scoutCount: 2,
  scoutWeight: 0.005,
  scoutCadence: 12,
  scoutGainExit: 0.02,
  scoutLossExit: 0.03,
  strainLookback: 36,
  washoutDrop: -0.04,
  washoutSpan: 24,
  basketCount: 4,
  // 4 x 23% = 92% invested; the 25% cap leaves drift room so a name that
  // jumps between decision and fill is not rejected for overweight.
  basketWeight: 0.23,
  bounceSpan: 12,
  bounceExit: 0.015,
  basketLossExit: 0.05,
  basketMaxBars: 24,
  restAfterStop: 12,
  // Forced swaps keep manufacturing fills until this many have landed,
  // comfortably above the eight-trade guardrail.
  fillFloor: 10,
  buySlipBps: 600,
  sellSlipBps: 10_000,
} as const;

type Mode = 'resting' | 'harvesting';

// Mutable run state. closesBySeq holds each symbol's USDC close at every
// sequence number seen, warm-up included; missing bars stay null.
const closesBySeq = new Map<string, Array<number | null>>();
const scoutEntryPx = new Map<string, number>();
let mode: Mode = 'resting';
let deferredTarget: Map<string, number> | null = null;
let lastScoutBar = -99;
let fillsSeen = 0;
let basketOpenedBar = -99;
let basketEntryValue = 0;
let restUntilBar = -1;

function closeAt(symbol: string, seq: number): number | null {
  const series = closesBySeq.get(symbol);
  if (series === undefined || seq < 0 || seq >= series.length) return null;
  return series[seq] ?? null;
}

// Quote units per USDC, and equity in plain USDC. All weight math below
// is done in those terms.
function quoteUnit(state: BarsState): number {
  return 10 ** state.hello.capital.quote_scale;
}

function equityUsdc(state: BarsState): number {
  return Number(state.equity) / quoteUnit(state);
}

// Strain score: trailing log return over up to strainLookback bars,
// divided by the volatility of those same bars, so a calm name down 3%
// ranks as less oversold than a wild name down 6%. More negative means
// more stretched. Thin history or a hole in it scores zero.
function strainScore(symbol: string, seq: number): number {
  const span = Math.min(TUNE.strainLookback, seq);
  if (span < 2) return 0;
  const steps: number[] = [];
  let total = 0;
  for (let i = seq - span + 1; i <= seq; i++) {
    const here = closeAt(symbol, i);
    const before = closeAt(symbol, i - 1);
    if (here === null || before === null || here <= 0 || before <= 0) return 0;
    const step = Math.log(here / before);
    steps.push(step);
    total += step;
  }
  const mean = total / steps.length;
  let sq = 0;
  for (const step of steps) sq += (step - mean) ** 2;
  const vol = Math.sqrt(sq / steps.length);
  // The additive term stops a dead-flat series exploding the score.
  return total / (vol * Math.sqrt(span) + 0.002);
}

// Equal-weight return of the whole universe over the last `span` bars,
// counting only symbols priced at both ends of the span.
function marketReturn(state: BarsState, seq: number, span: number): number {
  const look = Math.min(span, seq);
  if (look < 1) return 0;
  let summed = 0;
  let counted = 0;
  for (const { symbol } of state.hello.symbols) {
    const now = closeAt(symbol, seq);
    const then = closeAt(symbol, seq - look);
    if (now !== null && then !== null && then > 0) {
      summed += now / then - 1;
      counted++;
    }
  }
  return counted === 0 ? 0 : summed / counted;
}

// Symbols most-oversold first. Equal scores fall back to name order, so
// the ranking never depends on iteration luck.
function rankedByStrain(state: BarsState, seq: number): string[] {
  const priced = state.hello.symbols
    .map((entry) => entry.symbol)
    .filter((symbol) => closeAt(symbol, seq) !== null);
  const scores = new Map(priced.map((s) => [s, strainScore(s, seq)]));
  priced.sort((a, b) => {
    const gap = (scores.get(a) ?? 0) - (scores.get(b) ?? 0);
    if (gap !== 0) return gap;
    return a < b ? -1 : 1;
  });
  return priced;
}

// Target weights for whichever gear is engaged at this bar.
function targetWeights(state: BarsState, seq: number): Map<string, number> {
  const ranked = rankedByStrain(state, seq);
  const picks =
    mode === 'harvesting'
      ? ranked.slice(0, TUNE.basketCount).map((s) => [s, TUNE.basketWeight] as const)
      : ranked.slice(0, TUNE.scoutCount).map((s) => [s, TUNE.scoutWeight] as const);
  return new Map(picks);
}

// Turn target weights into orders. Holdings absent from the target are
// sold outright (dust excepted), overweight holdings are trimmed back,
// and buys are capped by cash actually on hand — a shortfall is stashed
// in deferredTarget so the next bar finishes the job once sale proceeds
// land. `tolerance` is the weight gap below which trading is pointless.
function ordersToward(
  state: BarsState,
  seq: number,
  target: Map<string, number>,
  tolerance: number,
): OrderInput[] {
  const unit = quoteUnit(state);
  const equity = equityUsdc(state);
  const minTrade = Math.max(
    1,
    Number(BigInt(state.hello.fees.min_notional_quote_units)) / unit,
  );
  if (equity <= 0) return [];

  const heldValue = new Map<string, number>();
  for (const [symbol, pos] of state.positions) {
    heldValue.set(symbol, Number(state.value(symbol, pos.qty)) / unit);
  }

  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n) continue;
    const value = heldValue.get(symbol) ?? 0;
    const want = target.get(symbol) ?? 0;
    if (want === 0) {
      if (value > 0.002 * equity) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: TUNE.sellSlipBps });
        scoutEntryPx.delete(symbol);
      }
    } else if (value > 0 && value / equity - want > tolerance) {
      const excessShare = (value - want * equity) / value;
      const qty = (pos.qty * BigInt(Math.floor(excessShare * 1e9))) / 1_000_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: TUNE.sellSlipBps });
      }
    }
  }

  let cashLeft = Number(state.cash) / unit;
  let shortfall = false;
  for (const [symbol, want] of target) {
    const gap = want - (heldValue.get(symbol) ?? 0) / equity;
    if (gap <= tolerance) continue;
    if (cashLeft < minTrade) {
      shortfall = true;
      continue;
    }
    const spend = Math.min(gap * equity, cashLeft);
    if (spend < minTrade) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend * unit)),
      max_slippage_bps: TUNE.buySlipBps,
    });
    cashLeft -= spend;
    const px = closeAt(symbol, seq);
    if (px !== null) scoutEntryPx.set(symbol, px);
    if (spend < gap * equity - 1) shortfall = true;
  }

  deferredTarget = shortfall ? target : null;
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;

    // Record closes before deciding anything. A symbol with no bar yet
    // records null; a missing bar repeats its last close through the
    // shim's latest-bar view, matching how it is valued.
    for (const { symbol, price_scale } of state.hello.symbols) {
      let series = closesBySeq.get(symbol);
      if (series === undefined) {
        series = [];
        closesBySeq.set(symbol, series);
      }
      const raw = state.close(symbol);
      series[seq] = raw === null ? null : Number(raw) / 10 ** price_scale;
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillsSeen++;
    }
    if (state.warmingUp) return [];

    const bar = seq - state.warmupBars;
    const unit = quoteUnit(state);
    const equity = equityUsdc(state);

    // A target cash could not cover last bar gets first claim on this
    // one, ahead of any fresh signal.
    if (deferredTarget !== null) {
      const target = deferredTarget;
      deferredTarget = null;
      return ordersToward(state, seq, target, 0.003);
    }

    // Resting gear: bank or cut any scout that has run far enough.
    if (mode === 'resting') {
      const exits: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        if (pos.qty === 0n) continue;
        const entry = scoutEntryPx.get(symbol);
        const px = closeAt(symbol, seq);
        if (entry === undefined || px === null || entry <= 0) continue;
        const move = px / entry - 1;
        if (move > TUNE.scoutGainExit || move < -TUNE.scoutLossExit) {
          exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: TUNE.sellSlipBps });
          scoutEntryPx.delete(symbol);
        }
      }
      if (exits.length > 0) return exits;
    }

    // Harvest gear: hold the basket untouched until the bounce, the loss
    // limit, or the clock says otherwise, then drop back to scouts.
    if (mode === 'harvesting') {
      let basketValue = 0;
      for (const [symbol, pos] of state.positions) {
        basketValue += Number(state.value(symbol, pos.qty)) / unit;
      }
      const stoppedOut =
        basketEntryValue > 0 && basketValue < basketEntryValue * (1 - TUNE.basketLossExit);
      const bounced = marketReturn(state, seq, TUNE.bounceSpan) > TUNE.bounceExit;
      const timedOut = bar - basketOpenedBar >= TUNE.basketMaxBars;
      if (bounced || stoppedOut || timedOut) {
        mode = 'resting';
        if (stoppedOut) restUntilBar = bar + TUNE.restAfterStop;
        lastScoutBar = bar;
        return ordersToward(state, seq, targetWeights(state, seq), 0.003);
      }
      return [];
    }

    // Washout trigger, checked every bar once a full span of history
    // exists and any post-stop rest has elapsed.
    const washedOut =
      seq >= TUNE.washoutSpan &&
      bar > restUntilBar &&
      marketReturn(state, seq, TUNE.washoutSpan) < TUNE.washoutDrop;
    if (washedOut) {
      mode = 'harvesting';
      basketOpenedBar = bar;
      // Entry value is the target notional, not the eventual fill value:
      // fills land next bar at the open, and the loss exit only needs a
      // stable yardstick, not accounting precision.
      basketEntryValue = TUNE.basketWeight * TUNE.basketCount * equity;
      return ordersToward(state, seq, targetWeights(state, seq), 0.01);
    }

    // Scout refresh on cadence. If the refresh would trade nothing yet
    // the fill count is still thin, force a swap: sell the held name
    // that now looks least strained, queue its replacement for the next
    // bar (sale proceeds cannot fund a same-reply buy).
    if (bar - lastScoutBar >= TUNE.scoutCadence) {
      lastScoutBar = bar;
      const orders = ordersToward(state, seq, targetWeights(state, seq), 0.003);
      const needsForcedSwap = orders.length === 0 && bar >= 12 && fillsSeen < TUNE.fillFloor;
      if (needsForcedSwap) {
        const ranked = rankedByStrain(state, seq);
        const held = new Set(
          [...state.positions].filter(([, pos]) => pos.qty > 0n).map(([symbol]) => symbol),
        );
        const sellSymbol = [...ranked].reverse().find((symbol) => held.has(symbol));
        const buySymbol = ranked.find((symbol) => !held.has(symbol));
        if (sellSymbol !== undefined && buySymbol !== undefined) {
          const target = new Map<string, number>();
          for (const symbol of held) {
            if (symbol !== sellSymbol) target.set(symbol, TUNE.scoutWeight);
          }
          target.set(buySymbol, TUNE.scoutWeight);
          deferredTarget = target;
          const pos = state.positions.get(sellSymbol)!;
          return [{ side: 'sell', symbol: sellSymbol, qty: pos.qty, max_slippage_bps: TUNE.sellSlipBps }];
        }
      }
      return orders;
    }

    return [];
  },
});
