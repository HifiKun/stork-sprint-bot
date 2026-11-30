// Stork: a fresh-launch tape reader for the pump.fun bonding-curve replay.
//
// The idea: almost every new pump.fun coin either dies in its first minutes or runs on
// genuine early demand. Stork watches each curve from its CreateEvent and reads only the
// opening tape — who bought, who sold, how much real SOL the curve holds, and how far the
// price has already run — then buys a small stake in launches whose tape looks honest
// (creator put money in and has not sold, a handful of distinct wallets piling in, net SOL
// flowing in, price not already vertical) and gets out fast: take profit, cut losers, trail
// winners, never hold past a short deadline, and leave the moment the creator sells.
//
// Sizing stays small on purpose: a round trip costs ~1.25% of volume in curve fees per side
// plus a flat tx fee, so a trade only pays when the move beats ~3%. Small stakes, quick
// exits, and many coins keep any single rug cheap. A pacing probe keeps the run above the
// competition's 20-coin guardrail when honest entries run dry.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS_DEN = 10_000n;

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin in total. */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Extra buys after the first one, each on a later batch, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add. */
  addLamports: number;
  /** An add needs the recent net flow at least this (lamports). */
  addMinFlowLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys since creation: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Distinct non-creator buyers seen before entry, at least / at most. */
  minBuyers: number;
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen (lamports), at most. 0 = off. */
  maxBigSellLamports: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** The recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least this much (bps over cost), exit on a fall of this much (bps) from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when the recent net flow falls below minus this many lamports. 0 = off. */
  exitFlowLamports: number;
  /** Guardrail pacing: distinct coins and fills to reach by paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** A probe round trip buys this much (lamports) and sells it as soon as it lands. */
  probeLamports: number;
  /** Most probe round trips in one run. */
  maxProbes: number;
  /** Most momentum positions open at once (caps.max_open_positions is the hard ceiling). */
  maxMain: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 2,
  maxAge: 5,
  stakeLamports: 60_000_000,
  minBuyLamports: 10_000_000,
  maxAdds: 1,
  addStepBps: 300,
  addDelay: 3,
  addLamports: 60_000_000,
  addMinFlowLamports: 0,
  minRealSol: 200_000_000,
  maxRealSol: 50_000_000_000,
  minDevBuy: 20_000_000,
  maxDevBuy: 3_000_000_000,
  minBuyers: 3,
  maxBuyers: 4,
  maxSellRatioBps: 10_000,
  maxBigSellLamports: 0,
  minRunupBps: -500,
  maxRunupBps: 5000,
  flowWindow: 10,
  minFlowLamports: 80_000_000,
  minRecentBuyers: 2,
  skipDevSold: true,
  buySlippageBps: 300,
  tpBps: 800,
  slBps: 500,
  trailArmBps: 800,
  trailBps: 600,
  maxHold: 300,
  exitOnDevSell: true,
  staleSlots: 300,
  exitFlowLamports: 30_000_000,
  targetCoins: 25,
  targetFills: 200,
  paceSecs: 21600,
  probeLamports: 12_000_000,
  maxProbes: 40,
  maxMain: 5,
};

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Tape {
  createdSlot: number | null;
  creator: Pubkey;
  createVq: bigint;
  createVt: bigint;
  devBuy: bigint;
  devSold: boolean;
  buySol: bigint;
  sellSol: bigint;
  maxSingleSell: bigint;
  buyers: Set<Pubkey>;
  trades: TapeTrade[];
  lastTradeSlot: number;
}

interface Held {
  entrySlot: number;
  peakBps: number;
  lastBuySlot: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  adds: number;
  isProbe: boolean;
}

const MAX_TAPE_TRADES = 96;

function priceBps(nowVq: bigint, nowVt: bigint, baseVq: bigint, baseVt: bigint): number {
  // (nowVq/nowVt) / (baseVq/baseVt) in bps, rounded toward zero; 10000 = unchanged.
  if (nowVt === 0n || baseVq === 0n || baseVt === 0n) return 10_000;
  const ratio = (nowVq * baseVt * BPS_DEN) / (nowVt * baseVq);
  return Number(ratio);
}

export function createStrategy(p: Params): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const coinsTouched = new Set<Pubkey>();
  let fillsSeen = 0;
  let probesUsed = 0;
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let probeTarget: Pubkey | null = null;

  function tapeFor(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: null,
        creator: '',
        createVq: 0n,
        createVt: 0n,
        devBuy: 0n,
        devSold: false,
        buySol: 0n,
        sellSol: 0n,
        maxSingleSell: 0n,
        buyers: new Set(),
        trades: [],
        lastTradeSlot: -1,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  /** Net SOL flow and distinct recent buyers over the last `window` slots. */
  function recentFlow(t: Tape, nowSlot: number, window: number): { net: bigint; buyers: Set<Pubkey> } {
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i];
      if (tr.slot < nowSlot - window) break;
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) buyers.add(tr.user);
    }
    return { net, buyers };
  }

  /** Current value of `tokens` on `curve` reserves, in lamports (bigint). */
  function valueLamports(tokens: bigint, vq: bigint, vt: bigint): bigint {
    if (vt === 0n || tokens === 0n) return 0n;
    return (tokens * vq) / vt;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const slot = batch.slot;
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // ---- fold this batch's events into the tapes ----
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint);
          t.createdSlot = e.slot;
          t.creator = e.creator;
          t.createVq = BigInt(e.virtual_quote_reserves);
          t.createVt = BigInt(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint);
          const sol = BigInt(e.sol_amount);
          const isDev = e.user === t.creator;
          if (e.is_buy) {
            t.buySol += sol;
            if (isDev) t.devBuy += sol;
            else t.buyers.add(e.user);
          } else {
            t.sellSol += sol;
            if (isDev) t.devSold = true;
            else if (sol > t.maxSingleSell) t.maxSingleSell = sol;
          }
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          if (t.trades.length > MAX_TAPE_TRADES) t.trades.shift();
          t.lastTradeSlot = e.slot;
        } else {
          // CompleteEvent: nothing to record beyond what state.curves already knows.
        }
      }

      // ---- fold fills: coins touched, fills seen, probe landings ----
      for (const f of batch.fills) {
        fillsSeen++;
        if (f.status === 'filled' && f.side === 'buy') coinsTouched.add(f.mint);
      }

      // ---- sync held positions with the account ----
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }
      for (const [mint, pos] of state.positions) {
        if (!held.has(mint)) {
          const curve = state.curves.get(mint);
          held.set(mint, {
            entrySlot: slot,
            peakBps: 10_000,
            lastBuySlot: slot,
            lastBuyVq: curve?.virtual_quote_reserves ?? 0n,
            lastBuyVt: curve?.virtual_token_reserves ?? 0n,
            adds: 0,
            isProbe: mint === probeTarget,
          });
          if (mint === probeTarget) probeTarget = null;
        }
      }

      const pendingBuy = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') pendingBuy.add(po.order.mint);
      }
      // Mints already sold in this reply: never sell the same tokens twice.
      const sold = new Set<Pubkey>();
      // Lamports already committed by buys pushed in this reply (state.freeCashLamports
      // only knows about earlier batches' pending orders).
      let reserved = 0n;
      const push = (o: OrderInput): boolean => {
        if (orders.length >= maxOrders) return false;
        orders.push(o);
        if (o.side === 'buy') reserved += BigInt(o.quote_lamports) + state.txFeeLamports();
        else sold.add(o.mint);
        return true;
      };
      const buySize = (mint: Pubkey, want: bigint): bigint => {
        const cap = state.maxBuyLamports(mint);
        let size = want < cap ? want : cap;
        const free = state.freeCashLamports() - state.txFeeLamports() - reserved;
        if (size > free) size = free;
        return size;
      };

      // ---- exits (positions first, so a freed slot can be reused next batch) ----
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        if (h === undefined) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const cost = pos.cost_lamports;
        if (cost === 0n) continue;
        const value = valueLamports(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const valueBps = Number((value * BPS_DEN) / cost);
        if (valueBps > h.peakBps) h.peakBps = valueBps;
        const tape = tapes.get(mint);
        let exit = false;
        if (valueBps >= 10_000 + p.tpBps) exit = true;
        else if (valueBps <= 10_000 - p.slBps) exit = true;
        else if (valueBps >= 10_000 + p.trailArmBps && h.peakBps - valueBps >= p.trailBps) exit = true;
        // The time limit does not apply while the position is a winner above the
        // trailing-stop arm: the trail manages it from there.
        else if (slot - h.entrySlot >= p.maxHold && valueBps < 10_000 + p.trailArmBps) exit = true;
        else if (tape !== undefined && p.exitOnDevSell && tape.devSold) exit = true;
        else if (tape !== undefined && slot - tape.lastTradeSlot >= p.staleSlots) exit = true;
        else if (tape !== undefined && p.exitFlowLamports > 0) {
          const flow = recentFlow(tape, slot, p.flowWindow);
          if (flow.net <= -BigInt(p.exitFlowLamports)) exit = true;
        }
        if (exit) {
          push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        }
      }

      // ---- probe sell: a probe is sold whole as soon as its buy has landed ----
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        if (h !== undefined && h.isProbe && !pendingBuy.has(mint) && !sold.has(mint)) {
          push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        }
      }

      // ---- adds: pyramid into strength ----
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        if (h === undefined || h.isProbe || h.adds >= p.maxAdds) continue;
        if (sold.has(mint)) continue;
        if (slot - h.lastBuySlot < p.addDelay) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingBuy.has(mint)) continue;
        const step = priceBps(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          h.lastBuyVq,
          h.lastBuyVt,
        );
        if (step < 10_000 + p.addStepBps) continue;
        const tape = tapes.get(mint);
        if (tape !== undefined && p.addMinFlowLamports > 0) {
          if (recentFlow(tape, slot, p.flowWindow).net < BigInt(p.addMinFlowLamports)) continue;
        }
        const size = buySize(mint, BigInt(p.addLamports));
        if (size < BigInt(p.minBuyLamports)) continue;
        if (push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: p.buySlippageBps })) {
          h.adds++;
          h.lastBuySlot = slot;
          h.lastBuyVq = curve.virtual_quote_reserves;
          h.lastBuyVt = curve.virtual_token_reserves;
        }
      }

      // ---- fresh entries ----
      const mainOpen = [...state.positions.keys()].filter((m) => held.get(m)?.isProbe !== true).length;
      if (mainOpen < p.maxMain && state.committedPositionCount() < state.hello.caps.max_open_positions) {
        for (const [mint, curve] of state.curves) {
          if (orders.length >= maxOrders) break;
          if (curve.complete) continue;
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const tape = tapes.get(mint);
          if (tape === undefined || tape.createdSlot === null) continue;
          const age = slot - tape.createdSlot;
          if (age < p.minAge || age > p.maxAge) continue;
          const realSol = curve.real_quote_reserves;
          if (realSol < BigInt(p.minRealSol) || realSol > BigInt(p.maxRealSol)) continue;
          if (tape.devBuy < BigInt(p.minDevBuy) || tape.devBuy > BigInt(p.maxDevBuy)) continue;
          if (p.skipDevSold && tape.devSold) continue;
          const buyers = tape.buyers.size;
          if (buyers < p.minBuyers || buyers > p.maxBuyers) continue;
          if (tape.buySol > 0n && p.maxSellRatioBps < 10_000) {
            const ratio = Number((tape.sellSol * BPS_DEN) / tape.buySol);
            if (ratio > p.maxSellRatioBps) continue;
          }
          if (p.maxBigSellLamports > 0 && tape.maxSingleSell > BigInt(p.maxBigSellLamports)) continue;
          const runup = priceBps(
            curve.virtual_quote_reserves,
            curve.virtual_token_reserves,
            tape.createVq,
            tape.createVt,
          );
          if (runup < 10_000 + p.minRunupBps || runup > 10_000 + p.maxRunupBps) continue;
          const flow = recentFlow(tape, slot, p.flowWindow);
          if (flow.net < BigInt(p.minFlowLamports)) continue;
          if (flow.buyers.size < p.minRecentBuyers) continue;
          const size = buySize(mint, BigInt(p.stakeLamports));
          if (size < BigInt(p.minBuyLamports)) continue;
          if (push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: p.buySlippageBps })) {
            pendingBuy.add(mint);
          }
        }
      }

      // ---- guardrail probes: stay on pace for coins and fills ----
      if (
        probesUsed < p.maxProbes &&
        probeTarget === null &&
        firstBlockTime !== null &&
        lastBlockTime !== null &&
        orders.length < maxOrders &&
        state.committedPositionCount() < state.hello.caps.max_open_positions
      ) {
        const elapsed = Math.max(0, lastBlockTime - firstBlockTime);
        const expectCoins = (p.targetCoins * elapsed) / p.paceSecs;
        const expectFills = (p.targetFills * elapsed) / p.paceSecs;
        if (coinsTouched.size < expectCoins || fillsSeen < expectFills) {
          let best: Pubkey | null = null;
          let bestTrades = -1;
          for (const [mint, curve] of state.curves) {
            if (curve.complete || state.positions.has(mint) || pendingBuy.has(mint)) continue;
            if (curve.real_quote_reserves < 500_000_000n) continue;
            const tape = tapes.get(mint);
            if (tape === undefined || tape.createdSlot === null) continue;
            if (slot - tape.createdSlot < 10) continue;
            if (curve.trades > bestTrades) {
              bestTrades = curve.trades;
              best = mint;
            }
          }
          if (best !== null) {
            const size = buySize(best, BigInt(p.probeLamports));
            if (size >= BigInt(p.minBuyLamports)) {
              if (push({ side: 'buy', mint: best, quote_lamports: size, max_slippage_bps: p.buySlippageBps })) {
                probeTarget = best;
                probesUsed++;
              }
            }
          }
        }
      }

      return orders;
    },
  };
}
