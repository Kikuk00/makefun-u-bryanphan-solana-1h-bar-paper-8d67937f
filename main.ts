// Two-gear washout bot for hourly Solana bars (agent-fun/bars-replay/v1,
// spoken through the vendored shim: hello, then batch/orders per bar).
//
// Gear one is patience: cash, plus two half-percent scout longs in the
// names sitting furthest below their recent highs for their volatility.
// Gear two is the flush: when the equal-weight tape drops 4% in a day, the
// four most strained names are bought at 23% each and held for the bounce,
// a 5% basket stop, or a 24-bar clock, whichever comes first. No clock, no
// dice, no network: identical bars in, identical orders out.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const CFG = {
  scoutNames: 2,
  scoutBps: 50, // 0.5% of equity apiece
  scoutRotateEvery: 12, // bars between scout refreshes
  scoutTakeProfit: 0.02,
  scoutStopLoss: -0.03,
  strainWindow: 36, // bars of history behind the strain score
  basketNames: 4,
  basketBps: 2300, // 23% apiece, 92% invested, drift room under the cap
  flushWindow: 24,
  flushTrigger: -0.04, // mean log move that counts as a washout
  bounceWindow: 12,
  bounceTrigger: 0.015, // mean log move that counts as the bounce
  basketStop: -0.05,
  basketClock: 24, // bars before time alone closes the basket
  stopRest: 12, // bars sat out after a stopped basket
  slipCapBps: 1000,
  minBars: 6,
} as const;

// Close history, oldest first, warm-up bars included.
const history = new Map<string, number[]>();

function record(state: BarsState, bars: readonly { symbol: string; c: string }[]): void {
  for (const bar of bars) {
    const meta = state.symbols.get(bar.symbol);
    if (meta === undefined) continue;
    const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
    if (close <= 0) continue;
    const series = history.get(bar.symbol) ?? [];
    series.push(close);
    history.set(bar.symbol, series);
  }
}

// Average log return over `span` bars across the names that can answer.
function tapeMove(span: number): number | null {
  let total = 0;
  let counted = 0;
  for (const series of history.values()) {
    const last = series.length - 1;
    if (last >= span) {
      total += Math.log(series[last]! / series[last - span]!);
      counted += 1;
    }
  }
  return counted >= 4 ? total / counted : null;
}

// Rank names by downside strain: log distance below the window high,
// normalised by hourly volatility over the window. Most strained first;
// alphabetical order settles exact ties. A name whose latest bar is more
// than one interval old is skipped: its strain would be measured against
// a stale close while fresher names have already moved.
function strainedFirst(state: BarsState): string[] {
  const rows: Array<[string, number]> = [];
  for (const [symbol, series] of history) {
    const latest = state.latest.get(symbol);
    if (latest === undefined || state.t - latest.t > 3_600_000) continue;
    const span = Math.min(CFG.strainWindow, series.length - 1);
    if (span < CFG.minBars) continue;
    const tail = series.slice(series.length - 1 - span);
    const high = Math.max(...tail);
    const hourly: number[] = [];
    for (let i = 1; i < tail.length; i++) hourly.push(Math.log(tail[i]! / tail[i - 1]!));
    const avg = hourly.reduce((x, y) => x + y, 0) / hourly.length;
    const sd = Math.sqrt(hourly.reduce((x, y) => x + (y - avg) ** 2, 0) / hourly.length);
    const belowHigh = Math.log(series[series.length - 1]! / high);
    rows.push([symbol, belowHigh / (sd * Math.sqrt(span) + 1e-9)]);
  }
  rows.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  return rows.map(([symbol]) => symbol);
}

function buyOrder(state: BarsState, symbol: string, bps: number): OrderInput | null {
  const wanted = (state.equity * BigInt(bps)) / 10000n;
  const capped = wanted < state.weightRoom(symbol) ? wanted : state.weightRoom(symbol);
  const notional = capped < state.cash ? capped : state.cash;
  if (notional <= 0n) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: CFG.slipCapBps };
}

function exitOrder(state: BarsState, symbol: string): OrderInput | null {
  const position = state.positions.get(symbol);
  if (position === undefined || position.qty <= 0n) return null;
  return { side: 'sell', symbol, qty: position.qty, max_slippage_bps: CFG.slipCapBps };
}

// Mark-to-cost return of one position, or of a named group as a whole.
function markReturn(state: BarsState, symbols: readonly string[]): number | null {
  let marked = 0n;
  let spent = 0n;
  for (const symbol of symbols) {
    const position = state.positions.get(symbol);
    if (position !== undefined && position.qty > 0n) {
      marked += state.value(symbol, position.qty);
      spent += position.cost;
    }
  }
  return spent > 0n ? Number(marked) / Number(spent) - 1 : null;
}

const book = {
  scouts: new Set<string>(),
  basket: null as { names: string[]; openedSeq: number } | null,
  restThroughSeq: -1,
};

await runBars({
  onBatch(state, batch) {
    record(state, batch.bars);
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const push = (order: OrderInput | null): void => {
      if (order !== null) orders.push(order);
    };

    // Basket on: only its three exits matter until it closes.
    if (book.basket !== null) {
      const { names, openedSeq } = book.basket;
      if (state.seq <= openedSeq) return []; // decided last bar, fills now
      const ret = markReturn(state, names);
      const bounce = tapeMove(CFG.bounceWindow);
      const stoppedOut = ret !== null && ret <= CFG.basketStop;
      const bounced = bounce !== null && bounce > CFG.bounceTrigger;
      const timedOut = state.seq - openedSeq >= CFG.basketClock;
      if (!stoppedOut && !bounced && !timedOut) return [];
      names.forEach((name) => push(exitOrder(state, name)));
      if (stoppedOut) book.restThroughSeq = state.seq + CFG.stopRest;
      book.basket = null;
      book.scouts.clear();
      return orders;
    }

    // Washout: swap the scout book for a full basket of the most strained.
    // A bounce exit leaves the trigger live, so a flush that persists into
    // the next bar simply re-opens the basket; only a stop forces a rest.
    const flush = tapeMove(CFG.flushWindow);
    if (flush !== null && flush < CFG.flushTrigger && state.seq > book.restThroughSeq) {
      const ranked = strainedFirst(state);
      if (ranked.length >= CFG.basketNames) {
        const names = ranked.slice(0, CFG.basketNames);
        for (const held of state.positions.keys()) {
          if (!names.includes(held)) push(exitOrder(state, held));
        }
        names.forEach((name) => push(buyOrder(state, name, CFG.basketBps)));
        book.basket = { names, openedSeq: state.seq };
        book.scouts.clear();
        return orders;
      }
    }

    // Resting gear: bank or cut scouts that have moved enough.
    for (const name of [...book.scouts]) {
      const ret = markReturn(state, [name]);
      if (ret !== null && (ret >= CFG.scoutTakeProfit || ret <= CFG.scoutStopLoss)) {
        push(exitOrder(state, name));
        book.scouts.delete(name);
      }
    }

    // Every twelfth bar, rotate the scouts onto today's most strained pair.
    const elapsed = state.seq - state.warmupBars;
    if (elapsed % CFG.scoutRotateEvery !== 0) return orders;
    const ranked = strainedFirst(state);
    const wanted = ranked.slice(0, CFG.scoutNames);
    if (wanted.length === 0) return orders;
    let changed = false;
    for (const name of [...book.scouts]) {
      if (!wanted.includes(name)) {
        push(exitOrder(state, name));
        book.scouts.delete(name);
        changed = true;
      }
    }
    for (const name of wanted) {
      if (book.scouts.has(name) || state.positions.has(name)) {
        book.scouts.add(name);
      } else {
        const order = buyOrder(state, name, CFG.scoutBps);
        if (order !== null) {
          orders.push(order);
          book.scouts.add(name);
          changed = true;
        }
      }
    }
    // Flat tape, same pair on top, nothing traded: force a one-for-one
    // swap with the next name down so fills keep coming for the guardrail.
    if (!changed && orders.length === 0 && ranked.length > CFG.scoutNames) {
      const leaving = wanted[wanted.length - 1]!;
      const arriving = ranked.find((name) => !book.scouts.has(name));
      if (arriving !== undefined) {
        const sell = exitOrder(state, leaving);
        const buy = buyOrder(state, arriving, CFG.scoutBps);
        if (sell !== null && buy !== null) {
          orders.push(sell, buy);
          book.scouts.delete(leaving);
          book.scouts.add(arriving);
        }
      }
    }
    return orders;
  },
});
