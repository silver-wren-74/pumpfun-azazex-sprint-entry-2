// Second-wave breadth strategy for the pump.fun replay (agent-fun/replay/v2).
//
// Idea: do not snipe the launch slot. Wait until a coin has proven breadth —
// many distinct buyers, real SOL in the curve, the dev still holding, and
// fresh buy flow — but before the price has run too far from launch. Stake
// modestly (capped well inside the harness order cap), then exit fast:
// take-profit, stop-loss, a trailing stop once in profit, a hard time stop,
// and an immediate exit if the dev sells. A late "probe" mode relaxes the
// entry filters so the guardrail (>=20 coins round-tripped at >=0.01 SOL)
// is met even in a quiet window.
//
// The bot speaks hello/batch/orders: onBatch is called once per slot batch
// and returns the orders decided on that slot. Parameters were swept on the
// kit's dev dataset with a local port of the replay model and confirmed with
// grade-local (see README).

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  minBuyers: number;
  maxAgeSlots: number;
  maxRunup: number;
  minRunup: number;
  minRealReserveSol: number;
  flowWindowSlots: number;
  minFlowSol: number;
  stakeSol: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailGiveback: number;
  maxHoldSlots: number;
  maxNewPerBatch: number;
  probeAfterSlots: number;
}

// Swept on this kit's dev dataset (local replay port, 4 failure seeds):
// breadth of 45 buyers beat 20 by a wide margin, age 130 slots and a quick
// +20% take-profit sat in flat regions, and a trailing stop armed below the
// take-profit only cut winners. Dev result: about +0.24 SOL mean over the
// failure seeds, 37 coins round-tripped, drawdown under 1%.
export const DEFAULT_PARAMS: Params = {
  minBuyers: 45,
  maxAgeSlots: 130,
  maxRunup: 2.2,
  minRunup: 0.7,
  minRealReserveSol: 3,
  flowWindowSlots: 30,
  minFlowSol: 0,
  stakeSol: 0.16,
  takeProfit: 1.2,
  stopLoss: 0.9,
  trailArm: 1.3,
  trailGiveback: 0.88,
  maxHoldSlots: 100,
  maxNewPerBatch: 2,
  probeAfterSlots: 4_000,
};

const ORDER_CAP_SHARE_BPS = 9_500n; // use at most 95% of the harness cap
const PROBE_MIN_BUYERS = 8;
const PROBE_MAX_AGE_SLOTS = 600;
const PROBE_MAX_RUNUP = 3.0;
const PROBE_MIN_REAL_RESERVE = 1_200_000_000n; // 1.2 SOL -> cap allows >=0.012
const PROBE_STAKE_LAMPORTS = 30_000_000n; // 0.03 SOL
const GUARDRAIL_COINS = 20;

interface Coin {
  creator: string | null;
  createdSlot: number | null;
  firstPrice: number | null;
  buyers: Set<string>;
  devSold: boolean;
  flow: { slot: number; signedSol: number }[];
  lastTradeSlot: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number((virtualQuote * 1_000_000n) / virtualToken);
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const traded = new Set<string>();
  const pendingSell = new Set<string>();
  let firstSlot: number | null = null;

  function coinFor(mint: string): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = {
        creator: null,
        createdSlot: null,
        firstPrice: null,
        buyers: new Set(),
        devSold: false,
        flow: [],
        lastTradeSlot: -1,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function ingest(batch: Batch): Set<string> {
    const tradedNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint);
        c.creator = e.creator;
        c.createdSlot = e.slot;
        c.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        tradedNow.add(e.mint);
        const c = coinFor(e.mint);
        if (c.creator === null) c.creator = e.creator;
        if (c.firstPrice === null) {
          c.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        }
        c.lastTradeSlot = e.slot;
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        if (e.is_buy) {
          c.buyers.add(e.user);
          c.flow.push({ slot: e.slot, signedSol: sol });
        } else {
          c.flow.push({ slot: e.slot, signedSol: -sol });
          if (e.user === c.creator) c.devSold = true;
        }
        const cutoff = e.slot - p.flowWindowSlots;
        while (c.flow.length > 0 && c.flow[0].slot < cutoff) c.flow.shift();
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'sell') pendingSell.delete(f.mint);
      if (f.status === 'filled' && f.side === 'buy') traded.add(f.mint);
    }
    return tradedNow;
  }

  function recentFlow(c: Coin, slot: number): number {
    let sum = 0;
    for (const f of c.flow) if (f.slot >= slot - p.flowWindowSlots) sum += f.signedSol;
    return sum;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    const tradedNow = ingest(batch);
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // --- Exits first: free up position slots before considering entries. ---
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      let h = held.get(mint);
      if (!h) {
        h = { entrySlot: slot, entryPrice: price, peakPrice: price };
        held.set(mint, h);
      }
      if (price > h.peakPrice) h.peakPrice = price;
      const c = coins.get(mint);
      const ratio = h.entryPrice > 0 ? price / h.entryPrice : 1;
      const devDumped = c?.devSold === true;
      const trailing =
        h.entryPrice > 0 &&
        h.peakPrice / h.entryPrice >= p.trailArm &&
        price <= h.peakPrice * p.trailGiveback;
      if (
        ratio >= p.takeProfit ||
        ratio <= p.stopLoss ||
        trailing ||
        devDumped ||
        slot - h.entrySlot >= p.maxHoldSlots
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 2_000,
        });
        pendingSell.add(mint);
        held.delete(mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // --- Entries. ---
    const elapsed = slot - (firstSlot ?? slot);
    const probe = elapsed >= p.probeAfterSlots && traded.size < GUARDRAIL_COINS;
    const freeSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots <= 0) return orders;

    interface Cand {
      mint: string;
      score: number;
      stake: bigint;
      price: number;
    }
    const cands: Cand[] = [];
    // Only coins that just traded can newly qualify; scanning every curve
    // each slot is wasted work in a 6-hour replay.
    for (const mint of tradedNow) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      if (curve.complete || traded.has(mint) || state.positions.has(mint)) continue;
      const c = coins.get(mint);
      if (!c || c.devSold) continue;
      const created = c.createdSlot ?? curve.created_slot;
      if (created === null) continue;
      const age = slot - created;
      const minBuyers = probe ? PROBE_MIN_BUYERS : p.minBuyers;
      const maxAge = probe ? PROBE_MAX_AGE_SLOTS : p.maxAgeSlots;
      const maxRunup = probe ? PROBE_MAX_RUNUP : p.maxRunup;
      const minReserve = probe
        ? PROBE_MIN_REAL_RESERVE
        : BigInt(Math.round(p.minRealReserveSol * 1e9));
      if (c.buyers.size < minBuyers) continue;
      if (age < 2 || age > maxAge) continue;
      if (curve.real_quote_reserves < minReserve) continue;
      if (slot - c.lastTradeSlot > 10) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!c.firstPrice || c.firstPrice <= 0) continue;
      const runup = price / c.firstPrice;
      if (runup > maxRunup || runup < p.minRunup) continue;
      const flow = recentFlow(c, slot);
      if (!probe && flow <= p.minFlowSol) continue;
      const cap = (state.maxBuyLamports(mint) * ORDER_CAP_SHARE_BPS) / 10_000n;
      const target = probe
        ? PROBE_STAKE_LAMPORTS
        : BigInt(Math.round(p.stakeSol * 1e9));
      const stake = cap < target ? cap : target;
      if (stake < 12_000_000n) continue;
      if (stake + state.txFeeLamports() > state.freeCashLamports()) continue;
      const reserveSol = Number(curve.real_quote_reserves) / 1e9;
      const score =
        c.buyers.size + (flow / Math.max(reserveSol, 1)) * 40 - (runup - 1) * 8;
      cands.push({ mint, score, stake, price });
    }
    cands.sort((a, b) => b.score - a.score);

    const maxNew = Math.min(freeSlots, probe ? 3 : p.maxNewPerBatch);
    for (const cand of cands.slice(0, maxNew)) {
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: cand.stake,
        max_slippage_bps: 800,
      });
      traded.add(cand.mint);
      held.set(cand.mint, {
        entrySlot: slot,
        entryPrice: cand.price,
        peakPrice: cand.price,
      });
    }
    return orders;
  }

  return { onBatch };
}

const defaultStrategy = createStrategy();
export const onBatch = defaultStrategy.onBatch;
