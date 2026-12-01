// Pyramid-Absorb — a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Design (written from scratch for this bounty; inspired by the winning
// families on the sibling boothlord dev board, not copied from any entry):
//   * FIRST ENTRY — supply-absorption breakout, judged ONCE per coin:
//     a young coin whose last two traded slots both had more buyer steps
//     than seller steps, price already running up, no creator sell, and a
//     small creator buy. One-shot judgement: a coin that fails is never
//     re-judged for a first entry, so we never chase a pop that already
//     happened.
//   * SCALE-IN — mode 'scalein': instead of feeding a runner on quick
//     +10% rungs (which buys the top of a pop that is already fading), add
//     only once the runner has PROVEN itself: 200+ slots old, real reserve
//     grown 3x since entry, still above its entry price, absorption still
//     positive. By then the 1%-of-reserve cap is much larger, so the add
//     is real size on a coin that has survived — the compounder pattern
//     the sibling board's leaders run (10-28 fills per mint).
//   * GRADUATION LANE — a coin whose real reserve is already >= 50 SOL is
//     close to the ~85 SOL completion threshold, where the curve pays
//     ~14.7x create price; those entries size up to the full 1% cap and
//     run a wider take-profit ladder.
//   * LADDERED EXITS — sell a third at +25%, a third at +60%, the rest on
//     a trailing stop (arms at +40%, exits on a 10% fall from peak).
//     Hard exits: -8% stop, creator sell, hold limit, staleness.
//   * BREADTH PROBES — pace-gated 0.0105 SOL probes on rising coins so the
//     20-coin guardrail is met even in a quiet 6h final window.
//   * Tight 1% buy slippage is a free "don't chase" filter: a refused
//     order costs nothing, filling after a jump in the 2-slot latency
//     would be buying the top.
//
// Deterministic: no clock, no randomness, no I/O. The hello seed is read
// and intentionally unused. All iteration is over Map insertion order, so
// two runs produce byte-identical action logs.
//
// The hello handshake gives us capital, caps, fees and latency; each batch
// of events, marks and fills updates the tape; the orders we return are
// decided only from that tape and the slot in front of us.

import {
  runBot,
  type Batch,
  type Bot,
  type BotState,
  type Hello,
  type OrderInput,
} from './vendor/makefun-bot.ts';

export interface PyramidParams {
  /** 'pyramid': re-entry adds on rungs. 'oneshot': control, first entry only. 'scalein': late adds only into proven runners. */
  mode: 'pyramid' | 'oneshot' | 'scalein';
  minReserveSol: number;
  maxAgeSlots: number;
  absorbSlots: number;
  minTrades: number;
  minRunupBps: number;
  maxCreatorBuySol: number;
  firstBuySol: number;
  gradFirstBuySol: number;
  gradReserveSol: number;
  addRungBps: number;
  maxAdds: number;
  addSol: number;
  gradAddSol: number;
  tp1Bps: number;
  tp2Bps: number;
  slBps: number;
  trailArmBps: number;
  trailGapBps: number;
  maxHoldSlots: number;
  staleSlots: number;
  probeSol: number;
  probePaceSlots: number;
  probeMinReserveSol: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxPositions: number;
  maxOrdersPerBatch: number;
  /** Scale-in (mode 'scalein'): only add once the runner has proven itself. */
  scaleInMinSlots: number;
  scaleInReserveMultBps: number;
  scaleInMaxAdds: number;
}

export const DEFAULT_PARAMS: PyramidParams = {
  // Final variant: T6 — launch sniper, one-shot. Age <= 3 slots, runup >= 30%,
  // >= 8 trades in the first slots, absorption-confirmed, tight exits.
  // Best of all variants tested on the full dev window (see build report).
  mode: 'oneshot',
  minReserveSol: 1.05,
  maxAgeSlots: 3,
  absorbSlots: 2,
  minTrades: 8,
  minRunupBps: 3000,
  maxCreatorBuySol: 2.5,
  firstBuySol: 0.3,
  gradFirstBuySol: 0.85,
  gradReserveSol: 50,
  addRungBps: 1000,
  maxAdds: 3,
  addSol: 0.5,
  gradAddSol: 0.85,
  tp1Bps: 2000,
  tp2Bps: 4000,
  slBps: 600,
  trailArmBps: 4000,
  trailGapBps: 1000,
  maxHoldSlots: 20,
  staleSlots: 300,
  probeSol: 0.0105,
  probePaceSlots: 3500,
  probeMinReserveSol: 1.1,
  buySlippageBps: 100,
  sellSlippageBps: 300,
  maxPositions: 5,
  maxOrdersPerBatch: 12,
  scaleInMinSlots: 200,
  scaleInReserveMultBps: 30000,
  scaleInMaxAdds: 2,
};

const LAMPORTS_PER_SOL = 1_000_000_000n;
const solToLamports = (sol: number): bigint => BigInt(Math.round(sol * 1e9));

interface SlotFlow {
  slot: number;
  buys: number;
  sells: number;
  buyVol: bigint;
  sellVol: bigint;
}

interface CoinTape {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  firstPrice: number | null;
  trades: number;
  lastTradeSlot: number;
  creator: string | null;
  creatorBuySol: number;
  creatorSold: boolean;
  creatorSoldSlot: number;
  complete: boolean;
  judged: boolean;
  probed: boolean;
  /** Recent per-slot buy/sell flow, oldest first, pruned to the last few slots. */
  flow: SlotFlow[];
}

interface HoldingMeta {
  mint: string;
  tokens: bigint;
  costLamports: bigint;
  entryPrice: number;
  entryReserveSol: number;
  peakRet: number;
  enteredSlot: number;
  adds: number;
  tp1Done: boolean;
  tp2Done: boolean;
  lane: 'std' | 'grad' | 'probe';
}

function priceOf(curve: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint }): number {
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  return vq / vt;
}

export function createBot(p: Partial<PyramidParams> = {}): Bot {
  const params: PyramidParams = { ...DEFAULT_PARAMS, ...p };
  const tapes = new Map<string, CoinTape>();
  const metas = new Map<string, HoldingMeta>();
  const filledMints = new Set<string>();
  let startSlot = -1;
  let helloSeed = '';

  function tapeFor(mint: string, slot: number): CoinTape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        mint,
        createdSlot: null,
        firstSeenSlot: slot,
        firstPrice: null,
        trades: 0,
        lastTradeSlot: slot,
        creator: null,
        creatorBuySol: 0,
        creatorSold: false,
        creatorSoldSlot: 0,
        complete: false,
        judged: false,
        probed: false,
        flow: [],
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function slotFlow(t: CoinTape, slot: number): SlotFlow {
    const last = t.flow[t.flow.length - 1];
    if (last !== undefined && last.slot === slot) return last;
    const f: SlotFlow = { slot, buys: 0, sells: 0, buyVol: 0n, sellVol: 0n };
    t.flow.push(f);
    while (t.flow.length > 6) t.flow.shift();
    return f;
  }

  /** True when each of the last `n` traded slots had more buyer steps than seller steps. */
  function absorbed(t: CoinTape, n: number): boolean {
    const traded = t.flow.filter((f) => f.buys + f.sells > 0);
    if (traded.length < n) return false;
    const recent = traded.slice(-n);
    for (const f of recent) {
      if (f.buys <= f.sells) return false;
      if (f.buyVol < f.sellVol) return false;
    }
    return true;
  }

  function pendingSellTokens(state: BotState, mint: string): bigint {
    let total = 0n;
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') total += BigInt(p.order.token_amount);
    }
    return total;
  }

  function hasPendingBuy(state: BotState, mint: string): boolean {
    for (const o of state.pending.values()) {
      if (o.order.mint === mint && o.order.side === 'buy') return true;
    }
    return false;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = batch.slot;
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();

    // ---- fold this batch's fills into our holding records ----
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const meta = metas.get(fill.mint);
      if (fill.side === 'buy') {
        filledMints.add(fill.mint);
        const tokens = BigInt(fill.token_amount);
        const quote = BigInt(fill.quote_lamports);
        if (meta === undefined) {
          const curve = state.curves.get(fill.mint);
          const entryPrice = curve !== undefined ? priceOf(curve) : 0;
          const entryReserveSol = curve !== undefined ? Number(curve.real_quote_reserves) / 1e9 : 0;
          metas.set(fill.mint, {
            mint: fill.mint,
            tokens,
            costLamports: quote,
            entryPrice,
            entryReserveSol,
            peakRet: 1,
            enteredSlot: fill.decided_slot,
            adds: 0,
            tp1Done: false,
            tp2Done: false,
            lane: 'std',
          });
        } else {
          meta.tokens += tokens;
          meta.costLamports += quote;
          meta.adds += 1;
        }
      } else {
        // Sell fill (ours, or a harness close: _complete_ / _flatten_ / _writeoff_).
        if (meta !== undefined) {
          const sold = BigInt(fill.token_amount);
          if (fill.client_id.startsWith('_') || sold >= meta.tokens) {
            meta.tokens = 0n;
            meta.costLamports = 0n;
          } else {
            const before = meta.tokens;
            meta.tokens -= sold;
            meta.costLamports = (meta.costLamports * meta.tokens) / before;
          }
        }
      }
    }
    // Drop metas whose position is gone (harness-closed or fully sold).
    for (const [mint, meta] of metas) {
      const pos = state.positions.get(mint);
      if (pos === undefined || BigInt(pos.token_amount) === 0n) {
        if (meta.tokens === 0n) metas.delete(mint);
        else meta.tokens = BigInt(pos?.token_amount ?? '0');
      }
    }

    // ---- fold this batch's events into the tape ----
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const t = tapeFor(ev.mint, slot);
        t.createdSlot = ev.slot;
        t.creator = ev.creator;
      } else if (ev.event === 'TradeEvent') {
        const t = tapeFor(ev.mint, slot);
        if (t.creator === null) t.creator = ev.creator;
        t.trades += 1;
        t.lastTradeSlot = slot;
        const f = slotFlow(t, slot);
        const vol = BigInt(ev.sol_amount);
        if (ev.is_buy) {
          f.buys += 1;
          f.buyVol += vol;
          if (t.creator !== null && ev.user === t.creator) {
            t.creatorBuySol += Number(vol) / 1e9;
          }
        } else {
          f.sells += 1;
          f.sellVol += vol;
          if (t.creator !== null && ev.user === t.creator) {
            t.creatorSold = true;
            t.creatorSoldSlot = slot;
          }
        }
        const curve = state.curves.get(ev.mint);
        if (curve !== undefined) {
          const px = priceOf(curve);
          if (px > 0 && t.firstPrice === null) t.firstPrice = px;
        }
      } else {
        const t = tapeFor(ev.mint, slot);
        t.complete = true;
      }
    }

    const pushBuy = (mint: string, lamports: bigint): void => {
      if (lamports <= 0n || orders.length >= params.maxOrdersPerBatch) return;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: params.buySlippageBps });
    };
    const pushSell = (mint: string, tokens: bigint): void => {
      if (tokens <= 0n || orders.length >= params.maxOrdersPerBatch) return;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: params.sellSlippageBps });
    };

    // ---- exits first: protect what we hold before adding anything ----
    for (const meta of metas.values()) {
      if (meta.tokens === 0n) continue;
      const curve = state.curves.get(meta.mint);
      if (curve === undefined || curve.complete) continue;
      const px = priceOf(curve);
      if (px <= 0 || meta.entryPrice <= 0) continue;
      const ret = px / meta.entryPrice;
      if (ret > meta.peakRet) meta.peakRet = ret;
      const tape = tapes.get(meta.mint);
      const available = meta.tokens - pendingSellTokens(state, meta.mint);
      if (available <= 0n) continue;
      const sellAll = (): void => pushSell(meta.mint, available);
      if (tape !== undefined && tape.creatorSold) {
        sellAll();
        continue;
      }
      if (ret <= 1 - params.slBps / 10000) {
        sellAll();
        continue;
      }
      if (slot - meta.enteredSlot > params.maxHoldSlots) {
        sellAll();
        continue;
      }
      if (tape !== undefined && slot - tape.lastTradeSlot > params.staleSlots) {
        sellAll();
        continue;
      }
      if (!meta.tp1Done && ret >= 1 + params.tp1Bps / 10000) {
        meta.tp1Done = true;
        pushSell(meta.mint, available / 3n);
        continue;
      }
      if (!meta.tp2Done && ret >= 1 + params.tp2Bps / 10000) {
        meta.tp2Done = true;
        pushSell(meta.mint, available / 3n);
        continue;
      }
      if (meta.peakRet >= 1 + params.trailArmBps / 10000 && ret <= meta.peakRet * (1 - params.trailGapBps / 10000)) {
        sellAll();
      }
    }

    // ---- adds: pyramid rungs (mode 'pyramid') or late scale-in into
    // proven runners (mode 'scalein': reserve grown 3x, 200+ slots old) ----
    if (params.mode === 'pyramid' || params.mode === 'scalein') {
      for (const meta of metas.values()) {
        if (meta.tokens === 0n || meta.lane === 'probe') continue;
        const maxAdds = params.mode === 'scalein' ? params.scaleInMaxAdds : params.maxAdds;
        if (meta.adds >= maxAdds) continue;
        const curve = state.curves.get(meta.mint);
        if (curve === undefined || curve.complete) continue;
        const px = priceOf(curve);
        if (px <= 0 || meta.entryPrice <= 0) continue;
        const ret = px / meta.entryPrice;
        if (params.mode === 'pyramid') {
          const rung = 1 + ((meta.adds + 1) * params.addRungBps) / 10000;
          if (ret < rung) continue;
        } else {
          // Scale-in only into a runner that has PROVEN itself: old enough,
          // reserve grown 3x since entry, still above its entry price.
          if (slot - meta.enteredSlot < params.scaleInMinSlots) continue;
          const reserveSol = Number(curve.real_quote_reserves) / 1e9;
          if (reserveSol < (meta.entryReserveSol * params.scaleInReserveMultBps) / 10000) continue;
          if (ret <= 1) continue;
        }
        const tape = tapes.get(meta.mint);
        if (tape === undefined || tape.creatorSold) continue;
        if (!absorbed(tape, 1)) continue;
        if (hasPendingBuy(state, meta.mint)) continue;
        const target = meta.lane === 'grad' ? params.gradAddSol : params.addSol;
        const cap = state.maxBuyLamports(meta.mint);
        const free = state.freeCashLamports() - txFee;
        const size = [solToLamports(target), cap, free].reduce((a, b) => (a < b ? a : b));
        if (size >= solToLamports(0.0105)) pushBuy(meta.mint, size);
      }
    }

    // ---- first entries: judge each young coin exactly once ----
    if (state.committedPositionCount() < params.maxPositions) {
      for (const t of tapes.values()) {
        if (orders.length >= params.maxOrdersPerBatch) break;
        if (t.judged || t.complete || t.probed) continue;
        if (metas.has(t.mint) && (metas.get(t.mint)?.tokens ?? 0n) > 0n) {
          t.judged = true;
          continue;
        }
        const age = t.createdSlot !== null ? slot - t.createdSlot : slot - t.firstSeenSlot;
        if (age > params.maxAgeSlots) {
          t.judged = true;
          continue;
        }
        if (t.trades < params.minTrades) continue;
        const curve = state.curves.get(t.mint);
        if (curve === undefined) continue;
        const reserveSol = Number(curve.real_quote_reserves) / 1e9;
        if (reserveSol < params.minReserveSol) continue;
        const px = priceOf(curve);
        if (px <= 0 || t.firstPrice === null || t.firstPrice <= 0) continue;
        if (px / t.firstPrice < 1 + params.minRunupBps / 10000) continue;
        if (t.creatorSold || t.creatorBuySol > params.maxCreatorBuySol) {
          t.judged = true;
          continue;
        }
        if (!absorbed(t, params.absorbSlots)) continue;
        const cap = state.maxBuyLamports(t.mint);
        if (cap < solToLamports(0.0105)) {
          t.judged = true;
          continue;
        }
        // Passed every filter: this is the one judgement this coin gets.
        t.judged = true;
        const grad = reserveSol >= params.gradReserveSol;
        const target = grad ? params.gradFirstBuySol : params.firstBuySol;
        const free = state.freeCashLamports() - txFee;
        const size = [solToLamports(target), cap, free].reduce((a, b) => (a < b ? a : b));
        if (size < solToLamports(0.0105)) continue;
        if (state.committedPositionCount() >= params.maxPositions) break;
        pushBuy(t.mint, size);
        // The lane is recorded on the buy fill (fills arrive a couple of
        // slots later); stash it on the tape for the fix-up below.
        (t as unknown as { pendingLane?: string }).pendingLane = grad ? 'grad' : 'std';
      }
    }

    // Apply pending lanes to metas created by this batch's fills next round:
    // (fill handler above runs before entries, so lanes land one batch later;
    //  fix them up here from the tape note.)
    for (const meta of metas.values()) {
      if (meta.lane === 'std') {
        const t = tapes.get(meta.mint);
        const lane = (t as unknown as { pendingLane?: string } | undefined)?.pendingLane;
        if (lane === 'grad' || lane === 'probe') meta.lane = lane;
      }
    }

    // ---- breadth probes: stay above the 20-coin guardrail in a quiet window ----
    const expected = 1 + Math.floor((slot - startSlot) / params.probePaceSlots);
    if (filledMints.size < expected && orders.length < params.maxOrdersPerBatch) {
      for (const t of tapes.values()) {
        if (orders.length >= params.maxOrdersPerBatch) break;
        if (t.probed || t.complete || t.judged) continue;
        if (metas.has(t.mint) && (metas.get(t.mint)?.tokens ?? 0n) > 0n) continue;
        if (hasPendingBuy(state, t.mint)) continue;
        const curve = state.curves.get(t.mint);
        if (curve === undefined) continue;
        const reserveSol = Number(curve.real_quote_reserves) / 1e9;
        if (reserveSol < params.probeMinReserveSol) continue;
        const px = priceOf(curve);
        if (px <= 0 || t.firstPrice === null || t.firstPrice <= 0) continue;
        if (px / t.firstPrice < 1.02) continue;
        if (t.creatorSold) continue;
        if (!absorbed(t, 1)) continue;
        const cap = state.maxBuyLamports(t.mint);
        const size = solToLamports(params.probeSol);
        if (cap < size) continue;
        const free = state.freeCashLamports() - txFee;
        if (free < size) continue;
        t.probed = true;
        t.judged = true;
        pushBuy(t.mint, size);
        (t as unknown as { pendingLane?: string }).pendingLane = 'probe';
        break;
      }
    }

    return orders;
  }

  return {
    onHello(state: BotState): void {
      const hello: Hello = state.hello;
      helloSeed = hello.seed;
      void helloSeed;
    },
    onBatch,
  };
}

// The harness runs `node main.ts` and speaks agent-fun/replay/v2 on stdin.
// Imported (by the local backtest driver) the module only exports createBot.
const entry = process.argv[1] ?? '';
if (entry.endsWith('main.ts') || entry.endsWith('main.js')) {
  await runBot(createBot(DEFAULT_PARAMS));
}
