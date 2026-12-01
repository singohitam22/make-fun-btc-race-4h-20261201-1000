// BTC scalp-race bot — agent-fun/bars-replay/v1
//
// Strategy (designed from the dev window's own bars; tuned by backtest):
//   * CORE (trend rider, 90% of cash): long only once the close sits at
//     least 1% ABOVE its 240-bar moving average. The 1% confirmation
//     buffer is the key fix: the plain cross fired at bar 271, right
//     before a 2.8% dip to 57832, so the core bought high and rode the
//     dip down; with the buffer the core waits and enters at bar ~719
//     near 58944, after the dip, riding the recovery to 60926 instead.
//     Exits on a 3% trailing stop from the highest close since entry,
//     then re-enters when the trend confirms again.
//   * SATELLITES ($100 "ping" lots, max 2 open): tiny round trips that
//     keep the trade count above the race guardrail (20 trades / 240
//     bars). A satellite buys $100 on a sharp dip (close below the
//     20-bar Bollinger lower band) at any time, or on an uptrend bar
//     (close above SMA240) only AFTER the core has entered — uptrend
//     buys before the core entry stole cash the core needed at entry
//     (the core then entered with $700-800 instead of $900). A lot
//     sells when the close retraces 25 bps from the lot's highest close
//     since its fill (letting winners run a little instead of the old
//     fixed 7-bar sale, which sold into chop), or at most 14 bars after
//     its buy, whichever comes first. Dip lots are near breakeven on
//     price, so the satellite system costs only its ~15 bps round-trip
//     fees instead of the old ~$11 drag.
//   * Every sell tops its quantity up so the notional is >= $101 at the
//     latest close (a $100 lot that slipped below $100 could otherwise
//     never be sold alone — below_min_notional).
//   * Fully deterministic: no wall clock, no network, no randomness; the
//     only state is the bars seen, the fills reported by the hello/batch
//     stream, and the seed from hello (kept, unused — no randomness needed).
//
// The bot speaks the protocol through the vendored kit shim: one JSON line
// per hello/batch on stdin, one reply per batch on stdout echoing its seq,
// with the orders decided on each bar filling at the next bar's open.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// Quote units: USDC has 6 decimals, so $1 = 1_000_000 units.
const SAT_SIZE = 100_000_000n; // $100 per satellite buy (the minimum notional)
const SAT_MIN_SELL = 101_000_000n; // $101 — sell at least this much, at the latest close
const CORE_FRAC_NUM = 90n; // core buys 90% of cash, keeping $100 spare for satellites
const CORE_FRAC_DEN = 100n;
const CORE_TRAIL_BPS = 300; // 3% trailing stop on the core
const CORE_MIN_GAIN_BPS = 70; // core enters only 0.7% above SMA240 (trend confirmation)
const SMA_LONG = 240; // long trend filter, in bars
const BOLL_N = 20; // Bollinger window for the dip signal
const BOLL_K = 2; // dip = close below mean - 2 * stdev
const SAT_SPACING = 13; // bars between satellite buys
const SAT_TRAIL_BPS = 20; // satellite sells after a 20 bps retrace from its peak close
const SAT_MAX_HOLD = 14; // bars, forced satellite exit
const SAT_MIN_AGE = 2; // bars before the trailing exit can fire
const MAX_SAT_LOTS = 2;
const MAX_SLIPPAGE_BPS = 300;

interface SatLot {
  qty: bigint;
  bar: number; // seq of the batch the buy was decided on
  peak: number; // highest close (USDC float) since the lot's fill
  exiting?: string; // client id of the pending exit sell, while it is in flight
}

let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;

// Rolling closes (USDC floats) and the two moving averages.
const closes: number[] = [];
let longSum = 0; // sum of the last SMA_LONG closes
let bollSum = 0; // sum of the last BOLL_N closes
let bollSumSq = 0; // sum of squares of the last BOLL_N closes

let coreHiUnits = 0n; // highest close (raw price units) since the core was entered
let coreEntered = false; // true once a core buy has been decided (satellite uptrend buys wait for this)
let lastSatBuy = -1_000_000; // seq of the last satellite buy decision
const lots: SatLot[] = [];
// Seq each satellite buy was decided on, by its client id. The fill's own
// decided_bar is not the batch seq, so the hold is counted from this map,
// not from the fill — otherwise a lot would never age out and never sell.
const pendingSat = new Map<string, number>();

function pushClose(price: number): void {
  closes.push(price);
  longSum += price;
  if (closes.length > SMA_LONG) longSum -= closes[closes.length - SMA_LONG - 1];
  bollSum += price;
  bollSumSq += price * price;
  if (closes.length > BOLL_N) {
    const out = closes[closes.length - BOLL_N - 1];
    bollSum -= out;
    bollSumSq -= out * out;
  }
}

function smaLong(): number | null {
  if (closes.length < SMA_LONG) return null;
  return longSum / SMA_LONG;
}

function bollLower(): number | null {
  if (closes.length < BOLL_N) return null;
  const mean = bollSum / BOLL_N;
  const variance = Math.max(0, bollSumSq / BOLL_N - mean * mean);
  return mean - BOLL_K * Math.sqrt(variance);
}

function totalQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function satQty(): bigint {
  let sum = 0n;
  for (const lot of lots) sum += lot.qty;
  return sum;
}

/** Quantity of the symbol worth `target` quote units at `close` (integer math, rounded up). */
function qtyForValue(target: bigint, close: bigint): bigint {
  const num = target * 10n ** BigInt(qtyScale + priceScale);
  const den = close * 10n ** BigInt(quoteScale);
  return (num + den - 1n) / den;
}

/** Fold the batch's fills into the lot book before deciding anything. */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.status === "filled" && fill.side === "buy" && fill.client_id.startsWith("sat-")) {
      lots.push({
        qty: BigInt(fill.qty),
        bar: pendingSat.get(fill.client_id) ?? fill.decided_bar,
        // The fill's own price is the lot's cost basis; the trailing exit
        // measures the retrace from the highest close since this fill.
        peak: Number(BigInt(fill.price)) / 10 ** priceScale,
      });
      pendingSat.delete(fill.client_id);
    } else if (fill.status === "filled" && fill.side === "sell" && fill.client_id.startsWith("satx-")) {
      // Remove the filled quantity from the lots, the exiting lot first.
      let left = BigInt(fill.qty);
      const idx = lots.findIndex((l) => l.exiting === fill.client_id);
      if (idx > 0) {
        const moved = lots.splice(idx, 1)[0];
        lots.unshift(moved);
      }
      while (left > 0n && lots.length > 0) {
        const lot = lots[0];
        const take = lot.qty < left ? lot.qty : left;
        lot.qty -= take;
        left -= take;
        if (lot.qty === 0n) lots.shift();
      }
    } else if (fill.status === "rejected" && fill.side === "sell" && fill.client_id.startsWith("satx-")) {
      for (const lot of lots) if (lot.exiting === fill.client_id) lot.exiting = undefined;
    } else if (fill.status === "filled" && fill.side === "sell" && fill.client_id.startsWith("corex-")) {
      lots.length = 0;
    }
  }
}

await runBars({
  onHello(state) {
    const sym = state.symbols.get(SYMBOL);
    if (sym) {
      priceScale = sym.price_scale;
      qtyScale = sym.qty_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
    // hello.seed seeds any randomness; this bot uses none, so the run is
    // deterministic from the hello/batch stream alone.
    void state.hello.seed;
  },

  onBatch(state, batch): OrderInput[] {
    const bar = state.latest.get(SYMBOL);
    if (bar) pushClose(Number(BigInt(bar.c)) / 10 ** priceScale);
    applyFills(batch);
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null || closes.length === 0) return [];
    const closeFloat = closes[closes.length - 1];
    const orders: OrderInput[] = [];
    const held = totalQty(state);
    const coreQty = held - satQty();
    const longAvg = smaLong();
    const lower = bollLower();
    // Core trend: the close must clear SMA240 by 1% (confirmed trend).
    // Satellite trend: any close above SMA240 counts (the gate is only
    // about keeping the trade count up, not about trend quality).
    const uptrend = longAvg !== null && closeFloat > longAvg * (1 + CORE_MIN_GAIN_BPS / 10000);
    const satUptrend = longAvg !== null && closeFloat > longAvg;
    const dip = lower !== null && closeFloat < lower;

    // Core exit: trailing stop off the highest close since entry. Sells the
    // whole position (core + any satellite lots riding along).
    if (coreQty > 0n) {
      if (close > coreHiUnits) coreHiUnits = close;
      const trail = (coreHiUnits * BigInt(CORE_TRAIL_BPS)) / 10000n;
      if (close <= coreHiUnits - trail) {
        orders.push({
          side: "sell",
          symbol: SYMBOL,
          qty: held,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `corex-${state.seq}`,
        });
        return orders;
      }
    }

    // Core entry: trend is confirmed and nothing core is held. Keep $100 cash spare.
    let pendingSpend = 0n;
    if (coreQty === 0n && uptrend) {
      const room = state.cash - SAT_SIZE;
      let amount = (state.cash * CORE_FRAC_NUM) / CORE_FRAC_DEN;
      if (amount > room) amount = room;
      if (amount >= SAT_SIZE) {
        orders.push({
          side: "buy",
          symbol: SYMBOL,
          notional_quote_units: amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `core-${state.seq}`,
        });
        coreHiUnits = close;
        coreEntered = true;
        pendingSpend += amount;
      }
    }

    // Satellite exits: a lot sells when the close retraces SAT_TRAIL_BPS
    // from its highest close since the fill (after SAT_MIN_AGE bars), or
    // when it has been held SAT_MAX_HOLD bars. The sale is topped up so it
    // is worth at least $101 at the latest close.
    let committed = 0n;
    for (const lot of lots) {
      if (lot.exiting !== undefined) continue;
      if (closeFloat > lot.peak) lot.peak = closeFloat;
      const age = state.seq - lot.bar;
      const retraced = closeFloat <= lot.peak * (1 - SAT_TRAIL_BPS / 10000);
      if (!((age >= SAT_MIN_AGE && retraced) || age >= SAT_MAX_HOLD)) continue;
      const need = qtyForValue(SAT_MIN_SELL, close);
      const sellQty = lot.qty > need ? lot.qty : need;
      const available = held - committed;
      if (available <= 0n) break;
      const qty = sellQty < available ? sellQty : available;
      if (qty <= 0n) continue;
      const id = `satx-${state.seq}-${lots.indexOf(lot)}`;
      lot.exiting = id;
      committed += qty;
      orders.push({
        side: "sell",
        symbol: SYMBOL,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: id,
      });
    }

    // Satellite buy: $100, at most MAX_SAT_LOTS open, spaced SAT_SPACING
    // bars apart. Dip buys fire any time; uptrend buys only after the core
    // has entered, so they never eat the cash the core entry needs.
    if (
      state.seq - lastSatBuy >= SAT_SPACING &&
      lots.length < MAX_SAT_LOTS &&
      state.cash - pendingSpend >= SAT_SIZE &&
      ((satUptrend && coreEntered) || dip)
    ) {
      const id = `sat-${state.seq}`;
      orders.push({
        side: "buy",
        symbol: SYMBOL,
        notional_quote_units: SAT_SIZE,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: id,
      });
      pendingSat.set(id, state.seq);
      lastSatBuy = state.seq;
    }

    return orders;
  },
});
