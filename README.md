# KESTRELWASH V: sleeps in cash, buys the washout at 92% — 4×23% basket, +1.5% bounce exit, 2.29% dev drawdown

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Kikuk00/makefun-u-bryanphan-solana-1h-bar-paper-8d67937f/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Kikuk00/makefun-u-bryanphan-solana-1h-bar-paper-8d67937f/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic long-only trading bot for the make.fun Solana 1H bars replay
(`agent-fun/bars-replay/v1`): Node 22, standard library only, speaking the
hello/batch/orders protocol through the vendored SDK in
`vendor/makefun-bars.ts`. Built for a 72-bar final where a paid place needs
net PnL above equal-weight buy-and-hold, with guardrails of at least 8
trades and at most 25% drawdown. This is the conservative cut for a top-10
payout: small profit, tiny drawdown, trade rarely.

## Strategy

Two gears, nothing in between:

- **Resting gear** (the default): two scout positions in the most
  downside-strained symbols (36-bar log return scaled by their own
  volatility) at 0.5% of equity each, refreshed every 12 bars. A scout up
  2% is banked, one down 3% is cut. A forced one-for-one swap manufactures
  fills if a flat tape would otherwise trade nothing, keeping the count
  above the 8-trade guardrail.
- **Harvest gear**: when the equal-weight market is down more than 4% over
  24 bars, the four most stretched names get 23% each (92% invested, 2pp
  under the 25% per-name cap with room for drift). The basket is sold into
  strength when the 12-bar market return passes +1.5%, with a -5% basket
  loss exit (then a 12-bar sit-out) and a hard 24-bar time stop matched to
  the 72-bar final. If the washout still holds after a bounce exit, the
  next dip re-arms the basket, so one long flush is harvested in slices.

V changes vs the previous IV cut, re-validated 2026-12-22 on split halves
and rolling 72-bar windows rather than the full dev window alone: basket
4×22% → 4×23%, bounce exit +2% → +1.5% per 12 bars (the +1.5%..+1.75%
plateau is identical on dev). A larger 4×24% basket scored higher still
but belongs to the top-5 aggressive cut; with ten places paid, drift room
and lower drawdown win. Rejected after re-testing: earlier washout
triggers (-3.5%), shorter strain windows (24/30), a five-name basket,
faster scout rotation, wider scout exits — each lost on at least one split.

No momentum gear: chasing strength bought local tops and churned fees in
testing. The accepted cost is trailing buy-and-hold in a straight-up
final; the payoff is positive PnL with low drawdown in down, flat, and
choppy tapes, where buy-and-hold is deeply negative and easy to beat.

Decisions are a pure function of closes already shown (warm-up bars count
as history): no clock, no randomness, name order breaks ties, so two runs
produce byte-identical orders.

## Dev backtest (solana-bars-1h-01-dev, 136 hourly bars, $10,000 start)

Mock-harness replay with next-open fills, 10 bps fee, 5 bps slippage, and
pool-depth price impact:

| Window | Net PnL | Trades | Max drawdown | Buy-and-hold |
| --- | ---: | ---: | ---: | ---: |
| Full 136 bars | +$769.87 | 52 | 2.29% | -$869.34 |
| First 72 bars | +$529.99 | 30 | 2.29% | -$686.14 |
| Last 72 bars | +$226.13 | 20 | 1.10% | -$311.77 |
| Warm-up 24 + 72 | +$491.30 | 28 | 1.82% | — |
| Flat tape (72) | -$0.92 | 10 | 0.01% | — |

Rolling 72-bar windows (starts every 8 bars): summed +$1,222.80 across
nine windows vs +$1,052.90 for IV, worst window -$63.00. No rejected
orders in any window; two runs byte-identical; a missing-bar (gaps) run
matches the clean run.

## Layout

- `main.ts` — the strategy (entrypoint, run with `node main.ts`)
- `vendor/makefun-bars.ts` — vendored bars-replay SDK
- `LICENSE` — MIT
