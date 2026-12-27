// Solluna27 — Six-Bar Washout Ladder (hourly SOL/USDC paper trading).
//
// Idea, from the dev window and its mirror image: a shallow 1-3 bar dip keeps
// falling, but a deep six-bar washout (about -2% or more) tends to bounce over
// the following hours. So the bot never chases strength and never buys the
// first dip. It waits for the washout, then builds a position in tranches:
//
//   - First tranche: trailing 6-bar return <= -2%, buy 8% of equity; a deep
//     washout (<= -3.5%, where the historical bounce is strongest) opens at
//     12% instead, still leaving ladder room under the cap.
//   - Add tranche: price falls another 0.6% below the last tranche's fill
//     price, buy another 8% of equity, up to a 22% per-symbol cap (inside the
//     25% weight cap, leaving room for equity drift between decision and fill).
//   - Take profit per tranche: sell a tranche whole once the close is 1.3%
//     above its fill price (about 4x the 30 bps round-trip cost, so each
//     harvested bounce pays its fees several times over).
//   - Catastrophe stop: if a position's average cost is 6% underwater, sell it
//     all; the ladder is for bounces, not for riding a collapse.
//   - Candidates compete for cash deepest-washout first; sells are never
//     counted as funding same-bar buys (the harness fills buys from cash on
//     hand), and buy orders carry a 100 bps slippage cap so a gap-up open is
//     skipped instead of chased. Sell orders are uncapped so exits always fill.
//
// Tranches are booked from actual fills (batch.fills), never from intentions:
// a rejected buy creates no tranche and a rejected sell removes none, so the
// book always matches the account. Everything is a pure function of the bars
// received — no clock, no randomness, no environment — so the two grading
// runs produce byte-identical action logs.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 6; // bars in the washout window
const WASHOUT = -0.02; // trailing return that opens a ladder
const STEP = 0.006; // further fall below last fill that adds a tranche
const TAKE_PROFIT = 0.013; // rise above a tranche's fill that sells it
const TRANCHE_BPS = 800n; // 8% of equity per tranche
const DEEP_WASHOUT = -0.035; // washout deep enough to open larger
const DEEP_TRANCHE_BPS = 1200n; // 12% of equity for a deep first tranche
const CAP_BPS = 2200n; // 22% of equity per symbol at most
const STOP = -0.06; // average-cost drawdown that abandons a position
const MIN_TRADE = 20_000_000n; // $20: below this, fees eat the bounce
const BUY_MAX_SLIPPAGE_BPS = 100;
const SELL_MAX_SLIPPAGE_BPS = 10_000;

interface Tranche {
  qty: bigint;
  price: bigint; // fill price, at the symbol's price_scale
}

const closes = new Map<string, bigint[]>();
const tranches = new Map<string, Tranche[]>();

function ratio(now: bigint, then: bigint): number {
  // Prices are far below 2^53 at their scales, so this is exact enough for a
  // threshold comparison and identical on every run.
  return Number(now) / Number(then) - 1;
}

await runBars({
  onBatch(state, batch) {
    // Book fills first: the tranche ledger must mirror the account.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const list = tranches.get(fill.symbol) ?? [];
      if (fill.side === 'buy') {
        list.push({ qty: BigInt(fill.qty), price: BigInt(fill.price) });
      } else {
        // Remove sold quantity newest-first (the tranches take-profit sells).
        let remaining = BigInt(fill.qty);
        for (let i = list.length - 1; i >= 0 && remaining > 0n; i--) {
          const take = list[i]!.qty < remaining ? list[i]!.qty : remaining;
          list[i]!.qty -= take;
          remaining -= take;
        }
        for (let i = list.length - 1; i >= 0; i--) if (list[i]!.qty === 0n) list.splice(i, 1);
      }
      tranches.set(fill.symbol, list);
    }
    for (const { symbol } of state.hello.symbols) {
      const history = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      if (close !== null) history.push(close);
      closes.set(symbol, history);
      // A position flattened or sold outside the ledger leaves no tranches.
      if (!state.positions.has(symbol)) tranches.set(symbol, []);
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Exits: catastrophe stop first, then per-tranche take-profit.
    for (const { symbol } of state.hello.symbols) {
      const position = state.positions.get(symbol);
      const close = state.close(symbol);
      if (position === undefined || close === null) continue;
      const list = tranches.get(symbol) ?? [];
      const avgCost = Number(position.cost) / Number(state.value(symbol, position.qty, close) || 1n);
      // value at close vs cost: pnl = value/cost - 1, computed as 1/avgCost - 1
      const pnl = avgCost > 0 ? 1 / avgCost - 1 : 0;
      if (pnl <= STOP) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        continue;
      }
      let sellQty = 0n;
      for (const tranche of list) {
        if (ratio(close, tranche.price) >= TAKE_PROFIT) sellQty += tranche.qty;
      }
      if (sellQty > position.qty) sellQty = position.qty;
      if (sellQty > 0n && state.value(symbol, sellQty, close) >= MIN_TRADE) {
        orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SELL_MAX_SLIPPAGE_BPS });
        selling.add(symbol);
      }
    }

    // Entries: deepest washout first, cash permitting.
    const candidates: { symbol: string; ret: number; sizeBps: bigint }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (selling.has(symbol)) continue;
      const history = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      if (close === null || history.length <= LOOKBACK) continue;
      const ret = ratio(close, history[history.length - 1 - LOOKBACK]!);
      const list = tranches.get(symbol) ?? [];
      if (list.length === 0) {
        if (ret <= WASHOUT) {
          candidates.push({ symbol, ret, sizeBps: ret <= DEEP_WASHOUT ? DEEP_TRANCHE_BPS : TRANCHE_BPS });
        }
      } else {
        const last = list[list.length - 1]!;
        if (ratio(close, last.price) <= -STEP) candidates.push({ symbol, ret, sizeBps: TRANCHE_BPS });
      }
    }
    candidates.sort((a, b) => a.ret - b.ret || (a.symbol < b.symbol ? -1 : 1));

    let cash = state.cash;
    for (const { symbol, sizeBps } of candidates) {
      const trancheSize = (state.equity * sizeBps) / 10_000n;
      const held = state.positions.get(symbol);
      const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
      const capRoom = (state.equity * CAP_BPS) / 10_000n - heldValue;
      let amount = trancheSize;
      if (amount > capRoom) amount = capRoom;
      if (amount > cash) amount = cash;
      const weightRoom = state.weightRoom(symbol);
      if (amount > weightRoom) amount = weightRoom;
      if (amount < MIN_TRADE) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_MAX_SLIPPAGE_BPS });
      cash -= amount;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
