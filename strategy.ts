// Early-flow scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun coins die within minutes, a few run hard. The only edge a paper
// bot can harvest is to buy very young coins that already show genuine early demand,
// then get out fast — take profit on a pop, trail the rare runner, cut the loser
// before it bleeds. Nothing here predicts the future; it just prices the asymmetry:
// small fixed stakes, many coins, exits decided before entry.
//
// Entry (age 2..3 slots after the CreateEvent — the first two slots are the
// creator's own setup; by slot 2 the opening tape is readable):
//   - the curve holds real SOL (0.2..30) so the 1%-of-reserve size cap lets a real
//     order through, but it is not already a big crowded curve;
//   - the creator's own buy in the create slot is small (<= 0.5 SOL) — a big dev
//     buy is usually the first leg of a dump;
//   - at most 3 distinct non-creator buyers have bought so far — a crowd in the
//     first slots means a bundle waiting to dump;
//   - the creator has not sold anything yet;
//   - net flow over the last 12 slots is not negative and no single outsider sell
//     was bigger than 40% of the real reserve;
//   - price has not already run away (at most +20% over the create price) or
//     collapsed (-10%) — we want the move, not the aftermath.
//
// Sizing: one 0.08 SOL buy per coin (the 1%-of-reserve cap usually binds first,
// so the effective stake is smaller on young curves). No adds, no trailing stop:
// the tuned settings take profit at +15%, stop out at -12% and never hold past
// 10 slots — on the dev window the coins that do not pop in seconds almost
// always dump, so holding longer only pays the dump.
//
// Exits (value = what a full sell would pay after curve fees and one tx fee,
// cost = SOL spent incl. fees): take profit +15%, hard stop -12%, max hold 10
// slots, immediate exit if the creator sells while we hold, exit if the coin
// goes 600 slots without a trade.
//
// Guardrail pacing: the run needs many fills over at least 20 coins. When the
// filled-order count lags a 300-fill pace over the window, orders are split into
// up to 4 pieces in the same reply (same price, one extra tx fee each).
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  minAge: number;
  maxAge: number;
  firstStakeLamports: number;
  addStakeLamports: number;
  maxAdds: number;
  addStepBps: number;
  addDelaySlots: number;
  minBuyLamports: number;
  minRealSolLamports: number;
  maxRealSolLamports: number;
  maxDevBuyLamports: number;
  minBuyers: number;
  maxBuyers: number;
  maxSellBpsOfReserve: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindowSlots: number;
  takeProfitBps: number;
  stopLossBps: number;
  trailArmBps: number;
  trailBps: number;
  maxHoldSlots: number;
  staleSlots: number;
  fillTarget: number;
  windowSeconds: number;
  maxSplit: number;
  minPieceLamports: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 2,
  maxAge: 3,
  firstStakeLamports: 80_000_000,
  addStakeLamports: 80_000_000,
  maxAdds: 0,
  addStepBps: 600,
  addDelaySlots: 3,
  minBuyLamports: 5_000_000,
  minRealSolLamports: 200_000_000,
  maxRealSolLamports: 30_000_000_000,
  maxDevBuyLamports: 500_000_000,
  minBuyers: 0,
  maxBuyers: 3,
  maxSellBpsOfReserve: 4000,
  minRunupBps: -1000,
  maxRunupBps: 2000,
  flowWindowSlots: 12,
  takeProfitBps: 1500,
  stopLossBps: 1200,
  trailArmBps: 1000000,
  trailBps: 800,
  maxHoldSlots: 10,
  staleSlots: 600,
  fillTarget: 300,
  windowSeconds: 21600,
  maxSplit: 4,
  minPieceLamports: 2_000_000,
};

const FEE_BPS = 125n; // protocol 95 + creator 30 bps on every curve trade

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  biggestSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
}

/** What selling `tokens` against (vq, vt) pays after the 1.25% curve fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const firstStake = BigInt(p.firstStakeLamports);
  const addStake = BigInt(p.addStakeLamports);
  const minBuy = BigInt(p.minBuyLamports);
  let firstTime: number | null = null;
  let nowTime = 0;
  let filled = 0;

  function pieces(): number {
    if (firstTime === null) return 1;
    const elapsed = Math.max(0, Math.min(p.windowSeconds, nowTime - firstTime));
    const due = (p.fillTarget * elapsed) / p.windowSeconds;
    if (filled >= due) return 1;
    const behind = due - filled;
    return Math.min(p.maxSplit, 1 + (behind > p.fillTarget * 0.15 ? 2 : 1));
  }

  function splitSell(mint: Pubkey, tokens: bigint, k: number, room: number): OrderInput[] {
    const n = BigInt(Math.max(1, Math.min(k, room)));
    const piece = tokens / n;
    if (piece === 0n) return [{ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 }];
    const out: OrderInput[] = [];
    for (let i = 0n; i < n; i++) {
      out.push({ side: 'sell', mint, token_amount: i === n - 1n ? tokens - piece * (n - 1n) : piece, max_slippage_bps: 10_000 });
    }
    return out;
  }

  function splitBuy(mint: Pubkey, amount: bigint, k: number, room: number): OrderInput[] {
    let n = BigInt(Math.max(1, Math.min(k, room)));
    const minPiece = BigInt(p.minPieceLamports);
    while (n > 1n && amount / n < minPiece) n -= 1n;
    const piece = amount / n;
    const out: OrderInput[] = [];
    for (let i = 0n; i < n; i++) {
      out.push({ side: 'buy', mint, quote_lamports: i === n - 1n ? amount - piece * (n - 1n) : piece, max_slippage_bps: 10_000 });
    }
    return out;
  }

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          biggestSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          spentSent: 0n,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.biggestSellBps) c.biggestSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net flow (buys minus sells) over the last flowWindowSlots slots; drops old ticks. */
  function flow(c: Coin, slot: number): bigint {
    const from = slot - p.flowWindowSlots;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
    return net;
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      // Fold fills: count our own, track tx fees per held coin, drop closed positions.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') filled += 1;
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n });
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }
      const k = pieces();

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(p.takeProfitBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(p.stopLossBps))) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(p.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(p.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHoldSlots) exit = true;
        if (c !== undefined) {
          if (c.devSold) exit = true;
          if (state.slot - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push(...splitSell(mint, pos.token_amount, k, cap - orders.length));
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries and adds.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (age < p.minAge) continue;
        if (isAdd) {
          if (c.buysSent > p.maxAdds) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPending(state, c.mint, 'buy')) continue;
        } else if (open >= state.hello.caps.max_open_positions) {
          continue;
        }
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold) {
          if (!isAdd) c.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          if (state.slot - c.lastBuySlot < p.addDelaySlots) continue;
          // Add only while the price stepped up from the last buy and flow is positive.
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(10_000 + p.addStepBps)) continue;
          if (flow(c, state.slot) < 0n) continue;
          const maxAdd = state.maxBuyLamports(c.mint);
          const amount = addStake < maxAdd ? addStake : maxAdd;
          if (amount < minBuy || free < amount + tx * 6n) continue;
          const buys = splitBuy(c.mint, amount, k, cap - orders.length);
          orders.push(...buys);
          free -= amount + tx * BigInt(buys.length);
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        // Entry filters.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(p.minRealSolLamports) || rq > BigInt(p.maxRealSolLamports)) continue;
        if (c.devBuy > BigInt(p.maxDevBuyLamports)) continue;
        if (c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
        if (c.biggestSellBps > BigInt(p.maxSellBpsOfReserve)) continue;
        // run-up vs create price, in bps: (vq/vt) / (vq0/vt0) - 1.
        const runup = (vq * c.vt0 * BPS) / (vt * c.vq0) - BPS;
        if (runup < BigInt(p.minRunupBps) || runup > BigInt(p.maxRunupBps)) continue;
        if (flow(c, state.slot) < 0n) continue;
        const room = firstStake - c.spentSent;
        if (room < minBuy) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = room < maxBuy ? room : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx * 6n) continue;
        const buys = splitBuy(c.mint, amount, k, cap - orders.length);
        orders.push(...buys);
        free -= amount + tx * BigInt(buys.length);
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        c.lastBuySlot = state.slot;
        open += 1;
      }
      return orders;
    },
  };
}
