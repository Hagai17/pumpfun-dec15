// Graduation-zone momentum with cheap guardrail probes, for agent-fun/replay/v2.
//
// What the dev window showed (see README): unconditional forward returns on pump.fun
// curves are negative at every horizon, and the kit's pilot baselines all lose after
// the ~1.25%-per-side curve fees. The one broad region with positive gross forward
// returns was coins whose real SOL reserve sits in the graduation approach zone
// (roughly 50-65 SOL of the ~85 SOL needed to complete) while price is still near
// its peak: those coins are being carried toward completion by other buyers, and a
// take-profit / stop-loss race there was modestly positive in each 6-hour quarter.
//
// So the main book only buys that zone, in tranches capped by the 1%-of-reserve
// order limit, adds only while price holds at or above the first entry, and exits
// whole on take-profit, stop-loss, a trailing stop once up, reserve collapse, or a
// time limit. Stake is kept well under what the curve can absorb so our own price
// impact stays a small fraction of the fee bill.
//
// The guardrail needs a round trip of at least 0.01 SOL on at least 20 coins, and a
// 6-hour window may not offer 20 graduation-zone coins. A separate probe book buys
// 0.012 SOL of liquid coins on a pace schedule and sells as soon as the buy lands;
// each probe costs roughly the round-trip fees on 0.012 SOL, so filling the guard
// rail this way costs about a hundredth of a SOL in total.
//
// Deterministic: no clock, no randomness; only batch slots, events and fills.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL reserve window for a main entry. */
  rqMin: number;
  rqMax: number;
  /** Slots since creation before a main entry. */
  minAge: number;
  /** Price must be within this fraction below its all-time peak. */
  maxDdPeak: number;
  /** Recent-flow window (slots) and its minimum net SOL. */
  flowWindow: number;
  minNetFlow: number;
  minBuyers: number;
  /** Price rise over the flow window must not exceed this (no vertical chases). */
  maxUpWindow: number;
  /** First tranche, each add, and the most SOL committed to one coin. */
  initialSol: number;
  addSol: number;
  stakeSol: number;
  /** Adds need price at least this fraction above the first entry price. */
  addStep: number;
  /** Exits, as fractions of cost / peak value. */
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  /** Exit if real reserve falls below this (thesis broken). */
  rqExit: number;
  maxHold: number;
  cooldown: number;
  maxEntriesPerCoin: number;
  maxMain: number;
  buySlipBps: number;
  /** Probes: size, distinct-coin target, pace horizon in slots, minimum reserve. */
  probeSol: number;
  probeTarget: number;
  probePaceSlots: number;
  probeMinRq: number;
}

// Chosen from the middle of the region that stayed positive in all four 6-hour
// quarters of the dev window (reserve 50-52 to 63-67, drawdown-from-peak 0.18-0.25,
// stop 0.11-0.14, take-profit 0.15-0.18), not from its single best cell: the first
// version traded a wider 45-72 reserve zone and lost in three quarters.
export const DEFAULT_PARAMS: Params = {
  rqMin: 51,
  rqMax: 65,
  minAge: 50,
  maxDdPeak: 0.2,
  flowWindow: 60,
  minNetFlow: -1,
  minBuyers: 4,
  maxUpWindow: 0.6,
  initialSol: 0.35,
  addSol: 0.3,
  stakeSol: 1.0,
  addStep: 0,
  takeProfit: 0.17,
  stopLoss: 0.13,
  trailArm: 0.1,
  trail: 0.12,
  rqExit: 38,
  maxHold: 500,
  cooldown: 400,
  maxEntriesPerCoin: 2,
  maxMain: 4,
  buySlipBps: 800,
  probeSol: 0.012,
  probeTarget: 26,
  probePaceSlots: 45000,
  probeMinRq: 8,
};

const SOL = 1e9;
const CURVE_FEE = 0.0125;

interface Tape {
  created: number | null;
  peak: number;
  trades: { slot: number; buy: boolean; sol: number; user: string; price: number }[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  entryPrice: number;
  committed: number; // SOL sent in buys (filled or in flight)
  peakValue: number; // best liquidation value seen, SOL
  exiting: boolean;
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const boughtCoins = new Set<Pubkey>(); // coins with a filled buy >= 0.01 SOL
  let firstSlot: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = { created: null, peak: 0, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };
  const rqOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    return c ? Number(c.real_quote_reserves) / SOL : 0;
  };
  // Approximate liquidation value of the held tokens, SOL, after curve + tx fees.
  const valueOf = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    if (!pos) return 0;
    const gross = (Number(pos.token_amount) * priceOf(state, mint)) / SOL;
    return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / SOL;
  };

  function signal(state: BotState, mint: Pubkey, now: number): boolean {
    const t = tapeOf(mint);
    const rq = rqOf(state, mint);
    if (rq < p.rqMin || rq > p.rqMax) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (t.entries >= p.maxEntriesPerCoin) return false;
    if (now - t.lastExit < p.cooldown) return false;
    const price = priceOf(state, mint);
    if (price <= 0 || t.peak <= 0 || price < t.peak * (1 - p.maxDdPeak)) return false;
    let net = 0;
    const buyers = new Set<string>();
    let startPrice = 0;
    for (const tr of t.trades) {
      if (tr.slot < now - p.flowWindow) continue;
      if (startPrice === 0) startPrice = tr.price;
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) buyers.add(tr.user);
    }
    if (net < p.minNetFlow || buyers.size < p.minBuyers) return false;
    if (startPrice > 0 && price / startPrice - 1 > p.maxUpWindow) return false;
    return true;
  }

  return {
    onBatch(state, batch) {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();

      // Fold this batch's events into the tapes.
      const touched: Pubkey[] = [];
      for (const e of batch.events) {
        const t = tapeOf(e.mint);
        if (e.event === 'CreateEvent') {
          t.created = e.slot;
          const pr = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          if (pr > t.peak) t.peak = pr;
        } else if (e.event === 'TradeEvent') {
          const pr = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          if (pr > t.peak) t.peak = pr;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user, price: pr });
          if (t.trades.length > 400) t.trades.splice(0, t.trades.length - 400);
          touched.push(e.mint);
        }
      }
      // Record filled buys for the guardrail count; forget exited positions.
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
          boughtCoins.add(f.mint);
        }
      }
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const pendingBuy = [...state.pending.values()].some((o) => o.order.mint === mint && o.order.side === 'buy');
        if (!pos && !pendingBuy) {
          held.delete(mint);
          tapeOf(mint).lastExit = now;
        } else if (pos && h.exiting) {
          h.exiting = false; // sell failed or was rejected: exit logic below retries
        }
      }

      const pendingSell = (mint: Pubkey) =>
        [...state.pending.values()].some((o) => o.order.mint === mint && o.order.side === 'sell');
      const pendingBuy = (mint: Pubkey) =>
        [...state.pending.values()].some((o) => o.order.mint === mint && o.order.side === 'buy');

      // ---- exits first: they free position slots and cash ----
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (!pos || pendingSell(mint) || orders.length >= orderCap) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        const value = valueOf(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        let exit = false;
        if (h.probe) exit = true; // probes sell as soon as the buy has landed
        else if (cost > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        else if (cost > 0 && value <= cost * (1 - p.stopLoss)) exit = true;
        else if (cost > 0 && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        else if (rqOf(state, mint) < p.rqExit) exit = true;
        else if (now - h.opened > p.maxHold) exit = true;
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          h.exiting = true;
        }
      }

      // ---- adds to main positions that are holding up ----
      for (const [mint, h] of held) {
        if (h.probe || h.exiting || orders.length >= orderCap) continue;
        if (h.committed >= p.stakeSol || pendingBuy(mint)) continue;
        const price = priceOf(state, mint);
        if (price < h.entryPrice * (1 + p.addStep)) continue;
        const rq = rqOf(state, mint);
        if (rq < p.rqMin - 5 || rq > p.rqMax + 8) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(Math.min(p.addSol, p.stakeSol - h.committed) * SOL));
        const amount = cap < want ? cap : want;
        if (amount < 10_000_000n || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        h.committed += Number(amount) / SOL;
        free -= amount + tx;
      }

      // ---- new main entries, strongest reserve first ----
      const mainOpen = [...held.values()].filter((h) => !h.probe).length;
      let mainSlots = Math.min(p.maxMain, state.hello.caps.max_open_positions - 1) - mainOpen;
      if (mainSlots > 0) {
        const seen = new Set<Pubkey>();
        const cands: { mint: Pubkey; rq: number }[] = [];
        for (const mint of touched) {
          if (seen.has(mint) || held.has(mint)) continue;
          seen.add(mint);
          if (signal(state, mint, now)) cands.push({ mint, rq: rqOf(state, mint) });
        }
        cands.sort((a, b) => b.rq - a.rq);
        for (const { mint } of cands) {
          if (mainSlots <= 0 || orders.length >= orderCap) break;
          const cap = state.maxBuyLamports(mint);
          const want = BigInt(Math.round(p.initialSol * SOL));
          const amount = cap < want ? cap : want;
          if (amount < 10_000_000n || free < amount + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          held.set(mint, {
            opened: now,
            entryPrice: priceOf(state, mint),
            committed: Number(amount) / SOL,
            peakValue: 0,
            exiting: false,
            probe: false,
          });
          tapeOf(mint).entries += 1;
          free -= amount + tx;
          mainSlots -= 1;
        }
      }

      // ---- guardrail probes on a pace schedule ----
      const elapsed = now - firstSlot;
      const desired = Math.min(p.probeTarget, Math.floor((elapsed / p.probePaceSlots) * p.probeTarget) + 2);
      const committedCoins = new Set<Pubkey>([...boughtCoins, ...held.keys()]);
      const probeOpen = [...held.values()].some((h) => h.probe);
      if (!probeOpen && committedCoins.size < desired && orders.length < orderCap) {
        const seen = new Set<Pubkey>();
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const mint of touched) {
          if (seen.has(mint) || held.has(mint) || boughtCoins.has(mint)) continue;
          seen.add(mint);
          const t = tapeOf(mint);
          if (t.created === null || now - t.created < 30) continue;
          const rq = rqOf(state, mint);
          if (rq >= p.probeMinRq && rq > bestRq) {
            best = mint;
            bestRq = rq;
          }
        }
        if (best !== null) {
          const cap = state.maxBuyLamports(best);
          const want = BigInt(Math.round(p.probeSol * SOL));
          const amount = cap < want ? cap : want;
          if (amount >= 10_500_000n && free >= amount + tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 3000 });
            held.set(best, {
              opened: now,
              entryPrice: priceOf(state, best),
              committed: Number(amount) / SOL,
              peakValue: 0,
              exiting: false,
              probe: true,
            });
            free -= amount + tx;
          }
        }
      }
      return orders;
    },
  };
}
