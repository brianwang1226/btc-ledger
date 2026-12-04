// BTC Ledger bot — momentum with two tranches and a drawdown guard.
//
// What it does, per asset (ETH, SOL, RAY quoted in BTC, 15-minute candles):
//   * 6-bar (90-minute) momentum. Tranche 1 buys 20% of total holdings when
//     the 6-bar return tops +1.50%; tranche 2 buys another 20% when it tops
//     +2.00%. A second buy only fires after the first has filled.
//   * Exit: when the 6-bar return falls under -3.00%, sell the whole position.
//   * Portfolio stop: when total holdings fall 3.00% below their peak, unwind
//     every position. The score is final BTC x (1 - worst drawdown), so a
//     slow bleed that never trips one asset's exit still has to be stopped.
//   * Nothing else trades. No scalping: at 0.3% a trade the round trip costs
//     0.6%, so the bot makes a handful of trades per 72-hour window.
//
// Why this shape (all numbers from the official grader, grade-local
// --driver process, on the kit's dev window 2026-12-01T00:15Z-2026-12-04T00:00Z):
//   * Dev score 1.04797 BTC (final 1.06659 BTC, worst drawdown 1.75%),
//     4 trades (ETH 1, SOL 1, RAY 2), 0 rejected, fees 0.0050 BTC.
//   * The 1-candle momentum baseline scores 0.6209 BTC with 440 trades:
//     it churns away 0.232 BTC in fees. Fewer, bigger, confirmed moves win.
//   * Buy-and-hold (buy 20% of each asset at the first uptick, never sell)
//     scores 1.0352 BTC: the two tranches plus the exits are worth +1.2%.
//   * The exit and the portfolio stop never fired on the dev window (a
//     straight up-trend); they exist for the final window, whose regime is
//     unknown. A tighter exit (-2.00%) was tried and cost 0.7% through extra
//     trades, so -3.00% stands.
//
// This adapts the validated BTC 24h-race strategy v2 (45-minute momentum,
// two tranches, no scalping, +$15.73 / +$27.70 on the official grader) to
// 15-minute bars: the lookback is 6 bars (90 minutes) and the thresholds are
// widened to match the noisier 15-minute ratio moves (6-bar return sd is
// roughly 0.7-1.0% per asset on the dev window).
//
// Deterministic: closes only, exact BigInt math, no clock, no randomness,
// no network, no files. The bot tracks its own BTC balance and positions
// with the same integer formulas the rules use, so it knows what filled.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle line in per asset per
// step, exactly one JSON decision line out per line in:
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// with N a whole number 20-100 (percent of total holdings).

const STEP_MS = 15 * 60_000;
const BPS = 10_000n;
const START_BTC = 1_000_000_000_000n; // pBTC in 1 BTC

// --- strategy parameters (frozen; chosen on the dev window, see above) ---
const LOOKBACK = 6; // bars back for the momentum read (90 minutes)
const IN1_BPS = 150; // +1.50% over 6 bars: first tranche, 20% of holdings
const IN2_BPS = 200; // +2.00% over 6 bars: second tranche, another 20%
const EXIT_BPS = 300; // -3.00% over 6 bars: sell the whole position
const STOP_BPS = 300; // -3.00% of equity below its peak: unwind everything
const BUY_PCT = 20;
const HOLD = { action: 'hold' } as const;

interface Pending { side: 'buy' | 'sell'; tranche: 0 | 1 | 2; spend: bigint; qty: bigint; t: number; }
interface AssetView {
  closes: bigint[]; pos: bigint; tranches: 0 | 1 | 2;
  pending: Pending | null; lastClose: bigint;
}
const views = new Map<string, AssetView>();
let balance = START_BTC;
let peakE = START_BTC;

function view(asset: string): AssetView {
  let v = views.get(asset);
  if (!v) { v = { closes: [], pos: 0n, tranches: 0, pending: null, lastClose: 0n }; views.set(asset, v); }
  return v;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function totalE(): bigint {
  let e = balance;
  for (const v of views.values()) if (v.pos > 0n && v.lastClose > 0n) e += (v.pos * v.lastClose) / 1_000_000_000_000n;
  return e;
}

/** Spend already committed by buys waiting to fill (they still count). */
function pendingBuySpend(): bigint {
  let s = 0n;
  for (const v of views.values()) if (v.pending && v.pending.side === 'buy') s += v.pending.spend;
  return s;
}

function roseOver(now: bigint, then: bigint, bps: number): boolean { return now * BPS > then * (BPS + BigInt(bps)); }
function fellOver(now: bigint, then: bigint, bps: number): boolean { return now * BPS < then * (BPS - BigInt(bps)); }

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try { c = JSON.parse(line); } catch { return HOLD; }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' ||
      !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const a = asset as string; const tt = t as number;
  const o = BigInt(open); const k = BigInt(close);
  const v = view(a);
  // Apply (or drop) the order decided on this asset's previous line. It
  // filled at this candle's open only when this is the very next step;
  // otherwise the asset had no candle at the next step and it was rejected.
  // Tranche state only advances on an observed fill: a buy that never fills
  // must not count as a tranche held.
  if (v.pending !== null) {
    const p = v.pending; v.pending = null;
    if (tt === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const qty = ((p.spend * 9970n) / 10000n) * 1_000_000_000_000n / o;
        if (qty > 0n) { balance -= p.spend; v.pos += qty; v.tranches = p.tranche; }
      } else {
        const q = p.qty > v.pos ? v.pos : p.qty;
        if (q > 0n) { const proceeds = ((q * o) / 1_000_000_000_000n) * 9970n / 10000n; balance += proceeds; v.pos -= q; }
      }
    }
  }
  if (v.pos === 0n) v.tranches = 0;
  v.closes.push(k); v.lastClose = k;
  const E = totalE();
  if (E > peakE) peakE = E;
  const n = v.closes.length;
  if (n <= LOOKBACK) return HOLD;
  const now = k; const then = v.closes[n - 1 - LOOKBACK];
  // Portfolio stop: equity STOP_BPS below its peak -> unwind this asset.
  if (STOP_BPS > 0 && v.pos > 0n && E * BPS < peakE * (BPS - BigInt(STOP_BPS))) {
    v.pending = { side: 'sell', tranche: 0, spend: 0n, qty: v.pos, t: tt };
    v.tranches = 0;
    return { action: 'sell', pct: 100 };
  }
  // Exit first: momentum broke down, sell the whole position.
  if (v.pos > 0n && fellOver(now, then, EXIT_BPS)) {
    v.pending = { side: 'sell', tranche: 0, spend: 0n, qty: v.pos, t: tt };
    v.tranches = 0;
    return { action: 'sell', pct: 100 };
  }
  // Entries: one buy per line at most. Tranche 2 only after tranche 1 filled.
  const hasPendingBuy = v.pending !== null && v.pending.side === 'buy';
  if (!hasPendingBuy && v.tranches === 0 && v.pos === 0n && roseOver(now, then, IN1_BPS)) {
    const spend = (E * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= balance - pendingBuySpend()) {
      v.pending = { side: 'buy', tranche: 1, spend, qty: 0n, t: tt };
      return { action: 'buy', pct: BUY_PCT };
    }
    return HOLD;
  }
  if (!hasPendingBuy && v.tranches === 1 && v.pos > 0n && roseOver(now, then, IN2_BPS)) {
    const spend = (E * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= balance - pendingBuySpend()) {
      v.pending = { side: 'buy', tranche: 2, spend, qty: 0n, t: tt };
      return { action: 'buy', pct: BUY_PCT };
    }
    return HOLD;
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
