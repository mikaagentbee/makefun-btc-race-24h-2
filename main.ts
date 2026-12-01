// Dip-ladder tranche scalper for the make.fun BTC 24h race (bars-replay/v1).
//
// Idea: cbBTC on 1-minute bars spends most of a day oscillating a few hundred bps
// around a slow drift. This bot buys the pullbacks and sells the recoveries, in
// fixed $200 tranches, never all-in on one print:
//
//   - Reference: the highest close of the last 120 bars (2 hours).
//   - Buy ladder: one $200 tranche each time the close dips a further step below
//     that high (30 / 60 / 100 / 150 / 220 bps), at most 5 tranches ($1,000).
//     A step only fires while no cheaper lot already covers it, so the book
//     pyramids down instead of doubling up at one price.
//   - Each lot exits on its own: a hard stop 400 bps under its fill, or, once
//     its peak is 200 bps over its fill, a 30 bps retracement from that peak.
//     Winners are therefore allowed to run while losers are cut.
//   - Trend-break exit: if the close falls 250 bps under the 120-bar high, the
//     whole book is flattened at once. No new buys until the close recovers
//     60 bps above the lowest print seen since that exit, so a falling market
//     cannot be bought all the way down.
//   - The first 30 bars only build history; nothing trades before that.
//
// Lot bookkeeping is exact: every sell order carries a deterministic client id
// naming the lot it closes, and a lot leaves the book only when its sell fill
// is reported. A rejected sell simply un-marks the lot, so the position can
// never be orphaned by an optimistic removal. A buy's lot is created from its
// fill, at the price the harness actually filled, never from an estimate.
//
// Costs: a $200 tranche pays about 17 bps a round trip (4 fee + 2 slippage +
// ~3 impact each way at the pool depths seen), so a lot must clear roughly
// 200 bps of peak before its trailing exit can fire. Orders fill at the next
// bar's open; max_slippage_bps 300 bounds the gap between decision and fill.
// All state is derived from the bars and fills the harness sends, so the two
// graded runs answer identically. No clock, no randomness, no environment.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;

// --- tunables (bps unless noted) -------------------------------------------
const WARMUP_BARS = 30; // bars of history before the first trade
const HIGH_WINDOW = 120; // trailing-high lookback, in bars
const TRANCHE_QUOTE = 200_000_000n; // $200 per tranche, in quote units (USDC 6dp)
const DIP_LEVELS = [30, 60, 100, 150, 220]; // bps below the trailing high
const MAX_LOTS = DIP_LEVELS.length;
const ARM_BPS = 200; // peak must clear the fill by this much before trailing
const TRAIL_BPS = 30; // retracement from the lot's peak that sells it
const STOP_BPS = 400; // hard stop under the lot's fill
const REGIME_DROP_BPS = 250; // close this far under the high flattens the book
const REBUY_BPS = 60; // recovery above the post-exit low that re-arms buying
const MAX_SLIPPAGE_BPS = 300; // bound on decision-close to fill-price move
const LEVEL_TOL_NUM = 1001n; // 0.1% tolerance when matching lots to dip levels
const LEVEL_TOL_DEN = 1000n;

interface Lot {
  id: number; // deterministic, assigned in fill order
  qty: bigint; // asset units at qty_scale
  cost: bigint; // fill price, at price_scale
  peak: bigint; // highest close seen since the fill, at price_scale
  exiting: boolean; // a sell for this lot is queued, fill not yet reported
}

const lots: Lot[] = [];
const closes: bigint[] = []; // closes of CBBTC, in arrival order
const pendingSells = new Map<string, number>(); // sell client_id -> lot id
let nextLotId = 1;
let regimeOut = false;
let postExitLow: bigint | null = null;

function bpsBelow(price: bigint, bps: number): bigint {
  return (price * BigInt(BPS - BigInt(bps))) / BPS;
}

function bpsAbove(price: bigint, bps: number): bigint {
  return (price * BigInt(BPS + BigInt(bps))) / BPS;
}

function trailingHigh(): bigint {
  let hi = 0n;
  const from = Math.max(0, closes.length - HIGH_WINDOW);
  for (let i = from; i < closes.length; i++) {
    if (closes[i]! > hi) hi = closes[i]!;
  }
  return hi;
}

function findLot(id: number): Lot | undefined {
  return lots.find((l) => l.id === id);
}

function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.side === 'buy' && fill.status === 'filled') {
      const qty = BigInt(fill.qty);
      const price = BigInt(fill.price);
      if (qty > 0n) lots.push({ id: nextLotId++, qty, cost: price, peak: price, exiting: false });
    } else if (fill.side === 'sell') {
      const lotId = pendingSells.get(fill.client_id);
      if (lotId === undefined) continue;
      pendingSells.delete(fill.client_id);
      const lot = findLot(lotId);
      if (lot === undefined) continue;
      if (fill.status === 'filled') {
        lots.splice(lots.indexOf(lot), 1);
      } else {
        // Rejected (e.g. max_slippage): the position is still held, re-arm it.
        lot.exiting = false;
      }
    }
  }
}

function sellLot(seq: number, lot: Lot): OrderInput {
  lot.exiting = true;
  const clientId = `s${seq}-${lot.id}`;
  pendingSells.set(clientId, lot.id);
  return { side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  applyFills(batch);
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return []; // gap minute: no new information, no orders
  const close = BigInt(bar.c);
  closes.push(close);

  const orders: OrderInput[] = [];
  if (state.seq < WARMUP_BARS) return orders;

  const hi = trailingHigh();
  const live = lots.filter((l) => !l.exiting);

  // Trend-break exit: flatten the whole book, then sit out until a recovery.
  if (live.length > 0 && close <= bpsBelow(hi, REGIME_DROP_BPS)) {
    for (const lot of live) orders.push(sellLot(state.seq, lot));
    regimeOut = true;
    postExitLow = close;
    return orders;
  }
  if (regimeOut) {
    if (postExitLow === null || close < postExitLow) postExitLow = close;
    if (close >= bpsAbove(postExitLow, REBUY_BPS)) {
      regimeOut = false;
      postExitLow = null;
    } else {
      return orders;
    }
  }

  // Per-lot exits: hard stop, then the trailing profit exit.
  for (const lot of live) {
    if (close > lot.peak) lot.peak = close;
    const stop = close <= bpsBelow(lot.cost, STOP_BPS);
    const armed = lot.peak >= bpsAbove(lot.cost, ARM_BPS);
    const trailed = armed && close <= bpsBelow(lot.peak, TRAIL_BPS);
    if (stop || trailed) orders.push(sellLot(state.seq, lot));
  }

  // Buy ladder: one tranche at the deepest unfilled dip step.
  const held = lots.filter((l) => !l.exiting).length;
  if (state.cash >= TRANCHE_QUOTE && held < MAX_LOTS) {
    for (let level = 0; level < DIP_LEVELS.length; level++) {
      const dip = DIP_LEVELS[level]!;
      const threshold = bpsBelow(hi, dip);
      if (close > threshold) continue;
      const tolThreshold = (threshold * LEVEL_TOL_NUM) / LEVEL_TOL_DEN;
      let covered = 0;
      for (const lot of lots) if (!lot.exiting && lot.cost <= tolThreshold) covered++;
      if (covered > level) continue;
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: TRANCHE_QUOTE,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `b${state.seq}`,
      });
      break;
    }
  }

  return orders;
}

await runBars({ onBatch });
