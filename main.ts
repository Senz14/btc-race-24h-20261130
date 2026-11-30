// DipLadder — a dip-buying mean-reversion bot for cbBTC 1-minute bars.
//
// Idea: on this market the 1-minute price spends most of its time chopping inside a
// few-percent range, and a full-size round trip costs roughly 40 bps (4 bps fee each
// way, 2 bps slippage each way, ~15 bps of pool impact each way at $1,000 against
// ~$650k of depth). Fast trend-following therefore bleeds on costs: every
// EMA-cross / momentum variant I backtested on the dev window lost money. The only
// family that cleared costs was buying sizeable dips and selling the recovery:
//
//   * Reference: the highest close of the last 120 bars.
//   * Rung 1: when the close falls 75 bps under that high, buy with 50% of cash.
//   * Rung 2: when it falls 150 bps under the high, spend the rest of the cash —
//     the deeper dip is the cheaper price, so the second tranche goes all in and
//     the average entry drops further below the first dip.
//   * Exit: sell everything when the close is 200 bps above the volume-weighted
//     average fill price (about +180 bps after the sell leg's costs), or 200 bps
//     below it as a hard stop. A position held 360 bars (~6h) without resolving
//     is sold too, so capital is never stuck in one dead dip for the whole race.
//     No new entries in the final 30 bars.
//
// The ladder buys in tranches instead of all at once, so each order is smaller and
// pays less impact, and the average entry sits below the first dip. The stop caps
// any one episode at roughly 2% of equity, far inside the 25% drawdown guardrail.
// The strategy is a pure function of the closes it has seen: no clock, no
// environment, no randomness, so two runs produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// How far back the reference high looks (bars).
const REF_BARS = 120;
// Dip thresholds, in basis points under the rolling high, one per rung.
const RUNG_DROPS_BPS = [75n, 150n];
// Fraction of current cash each rung spends (basis points of cash). The second
// rung spends everything left: the deeper dip is the better price.
const RUNG_SIZE_BPS = [5000n, 10_000n];
// Take profit / stop loss, in basis points around the average fill price.
const TAKE_PROFIT_BPS = 200n;
const STOP_LOSS_BPS = 200n;
// A position held this long without hitting either exit is sold: stale capital
// is freed for the next dip instead of sitting in one dead episode all day.
const MAX_HOLD_BARS = 360;
// Scored window length (bars) and the no-new-entries tail. The seq counts any
// warm-up batches too, so with a warm-up this simply stops entries a little early.
const TOTAL_BARS = 1440;
// Do not open a new position this close to the end of the window.
const NO_NEW_LAST_BARS = 30;
// Generous slippage cap: 1-minute moves here are well under 1%, so 5% never
// binds in practice but stops an absurd fill from executing.
const MAX_SLIPPAGE_BPS = 500;

const BPS = 10_000n;

interface Ladder {
  // Closes seen so far, as raw price units (price_scale).
  closes: bigint[];
  // Number of rungs filled in the current episode (0 when flat).
  rung: number;
  // Volume-weighted average fill price of the open position (raw price units).
  avgPrice: bigint;
  // Total notional spent and total quantity received in this episode.
  spent: bigint;
  qty: bigint;
  // Bars since the current episode's first fill.
  heldBars: number;
}

const ladder: Ladder = { closes: [], rung: 0, avgPrice: 0n, spent: 0n, qty: 0n, heldBars: 0 };

function rollingHigh(closes: bigint[], lookback: number): bigint {
  let high = 0n;
  const start = closes.length - lookback;
  for (let i = start; i < closes.length; i++) {
    if (closes[i]! > high) high = closes[i]!;
  }
  return high;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Reconcile fills first: they are the ground truth for what we hold.
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      ladder.spent += BigInt(fill.notional_quote_units);
      ladder.qty += BigInt(fill.qty);
      if (ladder.qty > 0n) {
        const s = state.symbols.get(SYMBOL);
        if (s !== undefined) {
          // avgPrice = spent * 10^(qty_scale + price_scale) / (qty * 10^quote_scale)
          ladder.avgPrice =
            (ladder.spent * 10n ** BigInt(s.qty_scale + s.price_scale)) /
            (ladder.qty * 10n ** BigInt(state.hello.capital.quote_scale));
        }
      }
      ladder.rung += 1;
    } else {
      // A sell flattens the whole position: the episode is over.
      ladder.rung = 0;
      ladder.avgPrice = 0n;
      ladder.spent = 0n;
      ladder.qty = 0n;
      ladder.heldBars = 0;
    }
  }

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const close = BigInt(bar.c);
  ladder.closes.push(close);

  if (state.warmingUp) return [];
  if (ladder.closes.length <= REF_BARS) return [];

  const held = state.positions.get(SYMBOL);
  const holding = held !== undefined && held.qty > 0n;
  if (holding) ladder.heldBars += 1;

  if (!holding) {
    // Flat: only a fresh dip entry can start an episode.
    if (batch.seq >= TOTAL_BARS - NO_NEW_LAST_BARS) return [];
    const high = rollingHigh(ladder.closes, REF_BARS);
    const drop = RUNG_DROPS_BPS[0]!;
    if (close * BPS < high * (BPS - drop)) {
      const room = state.weightRoom(SYMBOL);
      const spend = (state.cash * RUNG_SIZE_BPS[0]!) / BPS;
      const notional = spend < room ? spend : room;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // Holding: maybe add the second rung, else check the exits.
  const high = rollingHigh(ladder.closes, REF_BARS);
  if (ladder.rung < RUNG_DROPS_BPS.length) {
    const drop = RUNG_DROPS_BPS[ladder.rung]!;
    if (close * BPS < high * (BPS - drop)) {
      const room = state.weightRoom(SYMBOL);
      const spend = (state.cash * RUNG_SIZE_BPS[ladder.rung]!) / BPS;
      const notional = spend < room ? spend : room;
      if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
  }

  // Exits are measured against the true average fill price.
  if (ladder.avgPrice > 0n) {
    if (close * BPS >= ladder.avgPrice * (BPS + TAKE_PROFIT_BPS)) {
      return [{ side: 'sell', symbol: SYMBOL, qty: held!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (close * BPS <= ladder.avgPrice * (BPS - STOP_LOSS_BPS)) {
      return [{ side: 'sell', symbol: SYMBOL, qty: held!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (ladder.heldBars >= MAX_HOLD_BARS) {
      return [{ side: 'sell', symbol: SYMBOL, qty: held!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  return [];
}

await runBars({ onBatch });
