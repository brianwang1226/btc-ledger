# STRATEGY.md — BTC Ledger bot

## The idea in one line

Buy confirmed 90-minute momentum in ETH, SOL and RAY against BTC in two
small tranches, sell the whole position when momentum breaks down, and unwind
everything if total equity falls 3% below its peak — because the score is
final BTC × (1 − worst drawdown), so a shallow drawdown is worth as much as
a big gain.

## The rules it plays by

- Starts with 1 BTC of paper money. Each 15-minute step sends one candle
  line per asset (ETH, SOL, RAY, in that order); the bot answers each line
  with exactly one decision: hold, or buy/sell a whole percent (20–100) of
  total holdings. Orders fill at the next candle's open with a 0.3% fee.
- At least one filled trade is required to take a prize; a bot that never
  trades ranks below every entry that did.

## How it decides

Per asset, on that asset's line, using closes only and exact integer math:

1. **Momentum read.** Compare the latest close with the close 6 bars
   (90 minutes) earlier.
2. **Tranche 1.** If it holds none of the asset and the 6-bar return tops
   **+1.50%**, buy **20%** of total holdings.
3. **Tranche 2.** If it already holds the asset (tranche 1 filled) and the
   6-bar return tops **+2.00%**, buy another **20%**.
4. **Exit.** If it holds the asset and the 6-bar return falls under
   **−3.00%**, sell the whole position.
5. **Portfolio stop.** If total holdings fall **3.00%** below their peak,
   unwind every position. This catches a slow bleed that no single asset's
   exit would trip.
6. **Otherwise hold.** At most one order per line; a buy is only sent when
   the BTC balance can cover it after buys already waiting to fill.

It never goes all-in on one signal, never scalps (a round trip costs 0.6%
in fees), and never trades on a single candle's direction.

## Why this shape

Adapted from the validated BTC 24h-race strategy v2 (45-minute momentum,
two tranches, no scalping), widened for noisier 15-minute ratio moves. The
kit's 1-candle momentum baseline scores 0.6209 BTC with 440 trades — it
churns away 0.232 BTC in fees. Buy-and-hold scores 1.0352 BTC. This bot
scores **1.0480 BTC** on the dev window (final 1.06659 BTC, worst drawdown
1.75%, 4 trades, 0 rejected, fees 0.0050 BTC), verified with the official
grader (`grade-local --driver process`, two executions identical).

The exit and the portfolio stop never fired on the dev window, which was a
straight up-trend; they are there for the final window, whose regime is
unknown. A tighter exit (−2.00%) was tried and cost 0.7% through extra
trades, so −3.00% stands. Parameters are frozen at the values above.

## Determinism

Closes only, BigInt math, no clock, no randomness, no network, no files.
The bot tracks its own BTC balance and positions with the same integer
formulas the rules use, so it always knows what filled. Two runs on the
same candles give byte-identical decisions.
