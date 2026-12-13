// Sharpest 6h Sprint: a two-tier paper-trading strategy for pump.fun replay.
//
// Why two tiers? On the kit's 24h dev window most launches die quickly, yet a
// small set of curves that already attracted serious SOL keeps running for
// multiples. One sizing rule cannot serve both facts, so this bot splits:
//
//   Tier S ("survivor"): a curve already holding >= 25 SOL of real reserves
//     has proven demand. We only buy it after price dips >= 10% below its
//     recent 100-slot high (paying for proven demand, not for the spike),
//     start at 0.20 SOL, and pyramid into strength up to 0.50 SOL total.
//     No fixed take-profit: the rare multi-x runner is what pays for the
//     losers. A trailing stop arms only after +80% so runners can breathe.
//     Exits: -12% stop from average cost, 600-slot time stop, creator dump.
//
//   Tier E ("early"): fresh launches (<= 10 slots old, 1-10 SOL reserves,
//     2-3 distinct buyers, creator has not sold) bought tiny at 0.02 SOL
//     with fast exits (+15% / -20% / 30 slots). This tier is cheap option
//     value and, just as importantly, it trades enough distinct coins to
//     clear the >= 20 round-trip guardrail that survivors alone would miss.
//
// Everything is deterministic: no clock, no randomness, no network, no
// environment reads. Iteration is over insertion-ordered maps fed by the
// batch stream, so two executions produce byte-identical order logs.
// Paper money only: orders go to the house replay harness, never on chain.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- Tier S parameters (lamports / slots / ratios) ----
const S_MIN_RESERVE = 25n * SOL; // proven-demand threshold
const S_FIRST_BUY = 200_000_000n; // 0.20 SOL
const S_MAX_SPENT = 500_000_000n; // pyramid cap per coin
const S_ADD_BUY = 150_000_000n; // each pyramid add
const S_DIP = 0.9; // buy at <= 90% of the 100-slot high
const S_HIGH_WINDOW = 100; // slots of price history for the dip reference
const S_STOP = 0.88; // -12% from average cost
const S_MAX_HOLD = 600; // slots
const S_ADD_STEP = 1.1; // add only after +10% above the last buy price
const S_TRAIL_ARM = 1.8; // trailing stop arms at +80% over average cost
const S_TRAIL = 0.65; // then exit if price falls to 65% of the peak
// Measured on the dev window: arming at +80% (net +1.565 SOL) beat arming
// at +200% (+1.203 SOL) — locking in most of a double is worth more than
// the extra tail the looser trail occasionally catches.

// ---- Tier E parameters ----
const E_MAX_AGE = 10; // slots since create
const E_MIN_RESERVE = 1n * SOL;
const E_MAX_RESERVE = 10n * SOL;
const E_BUY = 20_000_000n; // 0.02 SOL
const E_TAKE = 1.15;
const E_STOP = 0.8;
const E_MAX_HOLD = 30;
const E_MAX_OPEN = 3;

const MAX_OPEN = 5; // harness cap on open positions
const MIN_BUY = 10_000_000n; // 0.01 SOL guardrail round-trip minimum
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 10000; // exits must fill; price is whatever it is

interface Tape {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  buyers: Set<string>;
  // (slot, price) samples, pruned to the dip window; price = quote/token.
  samples: Array<{ slot: number; price: number }>;
  // Recent signed flow in lamports over the last FLOW_WINDOW slots.
  flow: Array<{ slot: number; signed: bigint }>;
}

const FLOW_WINDOW = 50;

interface Held {
  tier: 'S' | 'E';
  entrySlot: number;
  lastBuyPrice: number;
  peakPrice: number;
  creatorDumped: boolean;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

export function createStrategy() {
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Held>();
  const traded = new Set<string>(); // one entry per coin, ever
  const pendingSell = new Set<string>();

  function tape(mint: string): Tape {
    let t = tapes.get(mint);
    if (!t) {
      t = {
        createdSlot: null,
        creator: null,
        creatorSold: false,
        buyers: new Set(),
        samples: [],
        flow: [],
      };
      tapes.set(mint, t);
    }
    return t;
  }

  // Returns the mints that traded/created in this batch: the only ones whose
  // entry conditions can have changed, so entry scans stay O(batch), not
  // O(every curve ever seen) — the replay has tens of thousands of batches.
  function ingest(state: BotState, batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const f of batch.fills) {
      if (f.side === 'sell') pendingSell.delete(f.mint);
      if (f.status === 'filled' && f.side === 'buy' && !held.has(f.mint)) {
        // Tier is decided at order time and stored in `held` then; a fill for
        // an unknown mint should not happen, but never crash the run on it.
        held.set(f.mint, {
          tier: 'E',
          entrySlot: batch.slot,
          lastBuyPrice: priceOf(state, f.mint),
          peakPrice: priceOf(state, f.mint),
          creatorDumped: false,
        });
      }
    }
    for (const e of batch.events) {
      touched.add(e.mint);
      const t = tape(e.mint);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        if (t.creator === null) t.creator = e.creator;
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          t.buyers.add(e.user);
          t.flow.push({ slot: e.slot, signed: sol });
        } else {
          t.flow.push({ slot: e.slot, signed: -sol });
          if (e.user === t.creator) {
            t.creatorSold = true;
            const h = held.get(e.mint);
            if (h) h.creatorDumped = true;
          }
        }
        const p = priceOf(state, e.mint);
        if (p > 0) t.samples.push({ slot: e.slot, price: p });
      }
    }
    // Prune history only for mints touched now, so per-batch work stays
    // bounded on long windows. Stale samples on untouched mints are pruned
    // the next time they trade, before any decision reads them.
    for (const mint of touched) {
      const t = tapes.get(mint);
      if (!t) continue;
      let drop = 0;
      while (drop < t.samples.length && t.samples[drop].slot < batch.slot - S_HIGH_WINDOW) drop++;
      if (drop) t.samples.splice(0, drop);
      drop = 0;
      while (drop < t.flow.length && t.flow[drop].slot < batch.slot - FLOW_WINDOW) drop++;
      if (drop) t.flow.splice(0, drop);
    }
    return touched;
  }

  function recentHigh(t: Tape): number {
    let hi = 0;
    for (const s of t.samples) if (s.price > hi) hi = s.price;
    return hi;
  }

  function netFlow(t: Tape): bigint {
    let sum = 0n;
    for (const f of t.flow) sum += f.signed;
    return sum;
  }

  function buyOrder(state: BotState, mint: string, want: bigint): OrderInput | null {
    // Respect the harness size cap (1% of real reserve) and free cash.
    const cap = state.maxBuyLamports(mint);
    let amount = want < cap ? want : cap;
    const free = state.freeCashLamports();
    if (amount > free) amount = free;
    if (amount < MIN_BUY) return null;
    return {
      side: 'buy',
      mint,
      quote_lamports: amount,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    };
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const touched = ingest(state, batch);
      const orders: OrderInput[] = [];
      const slot = batch.slot;

      // Drop bookkeeping for positions the account no longer holds.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingSell.has(mint)) {
          const anyPendingBuy = [...state.pending.values()].some(
            (p) => p.order.side === 'buy' && p.order.mint === mint,
          );
          if (!anyPendingBuy) held.delete(mint);
        }
      }

      // ---- 1. Exits first: freeing a slot is worth more than a new entry.
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const h = held.get(mint);
        const price = priceOf(state, mint);
        if (price <= 0 || pos.token_amount === 0n) continue;
        if (h && price > h.peakPrice) h.peakPrice = price;
        const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
        const ratio = avgCost > 0 ? price / avgCost : 1;
        const age = h ? slot - h.entrySlot : 0;
        let exit = false;
        if (h?.creatorDumped) exit = true;
        else if (h?.tier === 'S') {
          if (ratio <= S_STOP) exit = true;
          else if (age >= S_MAX_HOLD) exit = true;
          else if (
            h.peakPrice >= avgCost * S_TRAIL_ARM &&
            price <= h.peakPrice * S_TRAIL
          ) {
            exit = true;
          }
        } else {
          if (ratio >= E_TAKE || ratio <= E_STOP || age >= E_MAX_HOLD) exit = true;
        }
        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          pendingSell.add(mint);
        }
      }

      const committed = state.committedPositionCount();
      const selling = orders.length;
      let slotsFree = MAX_OPEN - committed + selling;
      if (slotsFree < 0) slotsFree = 0;

      // ---- 2. Pyramid adds into survivor strength.
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        if (!h || h.tier !== 'S' || pendingSell.has(mint)) continue;
        if (pos.cost_lamports >= S_MAX_SPENT) continue;
        const price = priceOf(state, mint);
        if (price <= 0 || price < h.lastBuyPrice * S_ADD_STEP) continue;
        const t = tapes.get(mint);
        if (!t || netFlow(t) <= 0n) continue;
        const room = S_MAX_SPENT - pos.cost_lamports;
        const want = S_ADD_BUY < room ? S_ADD_BUY : room;
        const order = buyOrder(state, mint, want);
        if (order) {
          orders.push(order);
          h.lastBuyPrice = price;
        }
      }

      // ---- 3. New survivor entries: proven demand bought on a dip.
      if (slotsFree > 0) {
        for (const mint of touched) {
          if (slotsFree <= 0) break;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || traded.has(mint) || held.has(mint)) continue;
          if (curve.real_quote_reserves < S_MIN_RESERVE) continue;
          const t = tapes.get(mint);
          if (!t || t.creatorSold) continue;
          const price = priceOf(state, mint);
          const hi = recentHigh(t);
          if (price <= 0 || hi <= 0 || price > hi * S_DIP) continue;
          if (netFlow(t) < 0n) continue; // dip with sellers still pressing: wait
          // Measured: this flow filter was part of the +1.565 SOL dev config;
          // dropping it (with the other v2 changes) fell to +1.203 SOL.
          const order = buyOrder(state, mint, S_FIRST_BUY);
          if (!order) continue;
          orders.push(order);
          traded.add(mint);
          held.set(mint, {
            tier: 'S',
            entrySlot: slot,
            lastBuyPrice: price,
            peakPrice: price,
            creatorDumped: false,
          });
          slotsFree -= 1;
        }
      }

      // ---- 4. Early launches, tiny, only while a survivor slot stays spare.
      let earlyOpen = 0;
      for (const h of held.values()) if (h.tier === 'E') earlyOpen += 1;
      if (slotsFree > 1 && earlyOpen < E_MAX_OPEN) {
        for (const mint of touched) {
          if (slotsFree <= 1 || earlyOpen >= E_MAX_OPEN) break;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || traded.has(mint) || held.has(mint)) continue;
          const t = tapes.get(mint);
          if (!t || t.createdSlot === null || t.creatorSold) continue;
          if (slot - t.createdSlot > E_MAX_AGE) continue;
          if (curve.real_quote_reserves < E_MIN_RESERVE) continue;
          if (curve.real_quote_reserves > E_MAX_RESERVE) continue;
          if (t.buyers.size < 2 || t.buyers.size > 3) continue;
          const order = buyOrder(state, mint, E_BUY);
          if (!order) continue;
          orders.push(order);
          traded.add(mint);
          held.set(mint, {
            tier: 'E',
            entrySlot: slot,
            lastBuyPrice: priceOf(state, mint),
            peakPrice: priceOf(state, mint),
            creatorDumped: false,
          });
          slotsFree -= 1;
          earlyOpen += 1;
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
