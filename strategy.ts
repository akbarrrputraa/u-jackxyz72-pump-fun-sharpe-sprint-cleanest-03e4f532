// Clean Sharpe — a dip-scalping paper bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// The competition ranks by hourly Sharpe ratio on a 6-hour forward window, and a prize
// needs a net PnL above zero. So this bot is built for small, steady, diversified wins
// instead of one lucky moonshot: one fixed-size position per coin, quick exits, and a
// hard cap on how much any single coin can cost the account.
//
// Entry: buy the dip inside an uptrend. A curve qualifies when its price has pulled
// back at least `dip` from its window high while the tape underneath is still
// constructive — net SOL flowing in, several distinct buyers, buys outrunning sells,
// and the latest recorded trade a buy. Fresh curves are skipped (minAge): the first
// minutes of a curve are mostly the launch dump, and this bot does not catch it.
//
// Exit: the first of a take-profit, a hard stop, a trailing stop armed once the
// position is up, a fade exit when sell flow takes over, or a time limit. No
// pyramiding: a position is opened once at buySol and sold whole, so no coin can
// concentrate the account and every round trip costs the same fees.
//
// Guardrail lane: the entry needs a round trip of at least 0.01 SOL on 20 distinct
// mints. When the bot is short of 20 coins it opens a tiny probe on the busiest
// curve of the batch at the guardrail minimum size and sells it whole as soon as
// the buy lands, so the guardrail is secured in the first minutes and the fee is
// a one-time cost instead of a steady hourly bleed. Relaxed dip entries were
// tried for this lane and dropped: fired indiscriminately they lose more than
// the probe's fixed fee, so the lane stays dumb and cheap.
//
// Deterministic by construction: no clock, no environment, no randomness; iteration
// only over insertion-ordered maps fed by the batch stream, and every decision is a
// pure function of the replayed events plus the hello handshake.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback window, in slots. */
  window: number;
  /** Minimum pullback from the window high (fraction) to buy the dip. */
  dip: number;
  /** Minimum recovery off the window low (fraction): buy the bounce, not the fall. 0 = off. */
  bounce: number;
  /** Minimum net SOL inflow (buys minus sells) over the window. */
  minNetSol: number;
  /** Buys must outrun sells by at least this multiple over the window. */
  minBuySell: number;
  /** Minimum buy trades in the window. */
  minBuys: number;
  /** Minimum distinct buying wallets in the window. */
  minBuyers: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** SOL committed to one position (a single buy, never pyramided). */
  buySol: number;
  /** Slippage cap on buys in bps; sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Exit when value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: exit when value falls this far below its peak. */
  trail: number;
  /** The trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Outflow exit lookback, in slots. */
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeNetSol: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most main positions open at once (one slot is kept for the probe lane). */
  maxMain: number;
  /** Probe buy size in SOL (guardrail lane). */
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 60,
  dip: 0.2,
  bounce: 0.03,
  minNetSol: 1,
  minBuySell: 1.2,
  minBuys: 4,
  minBuyers: 4,
  minAge: 150,
  minRqSol: 1,
  maxRqSol: 60,
  buySol: 0.05,
  buySlipBps: 500,
  takeProfit: 0.4,
  stopLoss: 0.02,
  trail: 0.04,
  trailArm: 0.05,
  fadeWindow: 45,
  fadeNetSol: 1.5,
  maxHold: 150,
  holdIfUp: 0.08,
  cooldown: 600,
  maxEntries: 2,
  maxMain: 4,
  probeSol: 0.01,
};

const LAMPORTS_PER_SOL = 1_000_000_000n;
/** Curve fee share taken off a sell when valuing a position (protocol + creator). */
const SELL_FEE = 0.0125;
/** Distinct mints the entry needs a round trip on (the competition's guardrail is 20; two spare cover a failed or rejected probe buy). */
const GUARDRAIL_COINS = 22;

interface Trade {
  slot: number;
  price: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CurveTape {
  createdSlot: number | null;
  trades: Trade[];
}

interface PosBook {
  entrySlot: number;
  /** Best value / cost seen since entry. */
  peak: number;
}

interface MintMeta {
  entries: number;
  cooldownUntil: number;
}

function priceOf(curve: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint } | undefined): number {
  if (curve === undefined) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  return vq / vt;
}

export function createStrategy(params: Params): Bot {
  const tapes = new Map<Pubkey, CurveTape>();
  const pos = new Map<Pubkey, PosBook>();
  const meta = new Map<Pubkey, MintMeta>();
  const probes = new Set<Pubkey>();
  /** Fallback probes (busiest curve), sold whole as soon as the buy lands. */
  const quickProbes = new Set<Pubkey>();
  const coins = new Set<Pubkey>();

  const tapeFor = (mint: Pubkey): CurveTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, trades: [] };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Rolling tape stats over the last `lookback` slots ending at `now`. */
  function tapeStats(mint: Pubkey, now: number, lookback: number) {
    const tape = tapes.get(mint);
    let high = 0;
    let low = Number.POSITIVE_INFINITY;
    let netSol = 0;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let lastBuy = false;
    const buyers = new Set<string>();
    let lastPrice = 0;
    if (tape !== undefined) {
      for (const tr of tape.trades) {
        if (tr.slot <= now - lookback) continue;
        if (tr.price > high) high = tr.price;
        if (tr.price < low) low = tr.price;
        lastPrice = tr.price;
        lastBuy = tr.buy;
        if (tr.buy) {
          buySol += tr.sol;
          buys += 1;
          buyers.add(tr.user);
        } else {
          sellSol += tr.sol;
        }
      }
      netSol = buySol - sellSol;
    }
    return { high, low: low === Number.POSITIVE_INFINITY ? 0 : low, netSol, buySol, sellSol, buys, buyers: buyers.size, lastBuy, lastPrice };
  }

  /** Prune trades older than the longest lookback any rule uses. */
  function prune(mint: Pubkey, now: number) {
    const tape = tapes.get(mint);
    if (tape === undefined) return;
    const cutoff = now - Math.max(params.window, params.fadeWindow);
    while (tape.trades.length > 0 && tape.trades[0]!.slot <= cutoff) tape.trades.shift();
  }

  /** Mark-to-market value of a holding in SOL (sell fees included). */
  function valueOf(state: BotState, mint: Pubkey, tokens: bigint): number {
    const curve = state.curves.get(mint);
    const price = priceOf(curve);
    if (price <= 0) return 0;
    return (Number(tokens) * price * (1 - SELL_FEE)) / 1e9;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    // Fold this batch's events into the per-curve tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapeFor(e.mint).createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const tape = tapeFor(e.mint);
        tape.trades.push({
          slot: e.slot,
          price: priceOf({ virtual_token_reserves: BigInt(e.virtual_token_reserves), virtual_quote_reserves: BigInt(e.virtual_quote_reserves) }),
          buy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / 1e9,
          user: e.user,
        });
      }
    }
    // Coins the bot has traded, from this batch's fills.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') coins.add(f.mint);
    }
    // Register new positions and clean up closed ones (cooldown starts on exit).
    for (const mint of pos.keys()) {
      if (!state.positions.has(mint)) {
        pos.delete(mint);
        probes.delete(mint);
        quickProbes.delete(mint);
        const m = meta.get(mint) ?? { entries: 0, cooldownUntil: 0 };
        m.cooldownUntil = state.slot + params.cooldown;
        meta.set(mint, m);
      }
    }
    for (const [mint, holding] of state.positions) {
      if (!pos.has(mint)) {
        const value = valueOf(state, mint, holding.token_amount);
        const cost = Number(holding.cost_lamports) / 1e9;
        pos.set(mint, { entrySlot: state.slot, peak: cost > 0 ? value / cost : 0 });
      }
    }

    const orders: OrderInput[] = [];
    const buyLamports = BigInt(Math.round(params.buySol * 1e9));
    const probeLamports = BigInt(Math.round(params.probeSol * 1e9));
    const txFee = state.txFeeLamports();
    // A sell already in flight stays pending until its fill lands 2 slots later;
    // the position is still reported until then, so never send a second sell.
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);

    // --- Exits first: sells for every held position that trips a rule. ---
    for (const [mint, holding] of state.positions) {
      const book = pos.get(mint);
      if (book === undefined) continue;
      if (pendingSell.has(mint)) continue;
      const cost = Number(holding.cost_lamports) / 1e9;
      if (cost <= 0) continue;
      const value = valueOf(state, mint, holding.token_amount);
      const ratio = value / cost;
      if (ratio > book.peak) book.peak = ratio;
      const held = state.slot - book.entrySlot;
      let exit = false;
      if (ratio >= 1 + params.takeProfit) exit = true;
      else if (ratio <= 1 - params.stopLoss) exit = true;
      else if (book.peak >= 1 + params.trailArm && ratio <= book.peak * (1 - params.trail)) exit = true;
      else if (held >= params.maxHold && ratio < 1 + params.holdIfUp) exit = true;
      else {
        const fade = tapeStats(mint, state.slot, params.fadeWindow);
        if (fade.netSol < -params.fadeNetSol) exit = true;
      }
      if (exit) {
        prune(mint, state.slot);
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
      }
    }

    const pendingBuy = new Set<Pubkey>();
    for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
    const mainOpen = [...state.positions.keys()].filter((m) => !probes.has(m)).length;

    /** The dip-bounce entry test, at the given strictness: dip from the window high, a bounce off the window low, constructive tape. */
    function entryOk(mint: Pubkey, curve: { real_quote_reserves: bigint; complete: boolean }, dip: number, bounce: number, sizeLamports: bigint): boolean {
      if (curve.complete) return false;
      if (state.positions.has(mint) || pendingBuy.has(mint)) return false;
      if (probes.has(mint)) return false;
      const m = meta.get(mint);
      if (m !== undefined && (m.entries >= params.maxEntries || state.slot < m.cooldownUntil)) return false;
      const tape = tapes.get(mint);
      if (tape === undefined || tape.createdSlot === null) return false;
      if (state.slot - tape.createdSlot < params.minAge) return false;
      const rq = Number(curve.real_quote_reserves) / 1e9;
      if (rq < params.minRqSol || rq > params.maxRqSol) return false;
      if (state.maxBuyLamports(mint) < sizeLamports) return false;
      const stats = tapeStats(mint, state.slot, params.window);
      if (stats.high <= 0 || stats.lastPrice <= 0) return false;
      if (stats.lastPrice > stats.high * (1 - dip)) return false;
      if (bounce > 0 && stats.low > 0 && stats.lastPrice < stats.low * (1 + bounce)) return false;
      if (!stats.lastBuy) return false;
      if (stats.netSol < params.minNetSol) return false;
      if (stats.buys < params.minBuys) return false;
      if (stats.buyers < params.minBuyers) return false;
      if (stats.sellSol > 0 && stats.buySol < params.minBuySell * stats.sellSol) return false;
      return true;
    }

    // --- Entries: dip buys on curves whose tape is still constructive. ---
    if (mainOpen + pendingBuy.size < params.maxMain && state.freeCashLamports() >= buyLamports + txFee) {
      for (const [mint, curve] of state.curves) {
        if (orders.length >= 12) break;
        if (!entryOk(mint, curve, params.dip, params.bounce, buyLamports)) continue;
        prune(mint, state.slot);
        orders.push({ side: 'buy', mint, quote_lamports: buyLamports, max_slippage_bps: params.buySlipBps });
        pendingBuy.add(mint);
        const mm = meta.get(mint) ?? { entries: 0, cooldownUntil: 0 };
        mm.entries += 1;
        meta.set(mint, mm);
        if (mainOpen + pendingBuy.size >= params.maxMain) break;
      }
    }

    // --- Probe lane: meet the 20-coin guardrail early, then stop. ---
    // The main entry is deliberately selective, so on its own it would not reach
    // 20 distinct coins in a 6-hour window. The lane therefore buys the busiest
    // curve of the batch at the guardrail minimum size and sells it whole as soon
    // as the buy lands: a small, known fee for a coin that counts toward the
    // guardrail. It fires whenever the bot is short of 20 coins, with no probe
    // open or pending, so the guardrail is secured in the first minutes and the
    // fee is a one-time cost instead of a steady hourly bleed — a steady bleed
    // is what the hourly Sharpe ratio punishes most. Relaxed dip entries were
    // tried for this lane and dropped: fired indiscriminately they lose more
    // than this fixed fee, so the lane stays dumb and cheap on purpose.
    const probeOpen = [...state.positions.keys()].some((m) => probes.has(m));
    const probePending = [...pendingBuy].some((m) => probes.has(m));
    if (!probeOpen && !probePending && coins.size < GUARDRAIL_COINS && state.freeCashLamports() >= probeLamports + txFee && state.committedPositionCount() < 5) {
        let bestMint: Pubkey | null = null;
        let bestTrades = 0;
        const counts = new Map<Pubkey, number>();
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent') continue;
          counts.set(e.mint, (counts.get(e.mint) ?? 0) + 1);
        }
        for (const [mint, n] of counts) {
          if (n <= bestTrades) continue;
          // A probe only counts if it is a coin the bot has not traded yet.
          if (coins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          if (Number(curve.real_quote_reserves) / 1e9 < 1) continue;
          if (state.maxBuyLamports(mint) < probeLamports) continue;
          bestMint = mint;
          bestTrades = n;
        }
        if (bestMint !== null) {
          probes.add(bestMint);
          quickProbes.add(bestMint);
          pendingBuy.add(bestMint);
          orders.push({ side: 'buy', mint: bestMint, quote_lamports: probeLamports, max_slippage_bps: params.buySlipBps });
        }
    }

    // --- Quick-probe exits: a fallback probe is sold whole as soon as its buy lands. ---
    for (const [mint, holding] of state.positions) {
      if (!quickProbes.has(mint)) continue;
      if (pendingSell.has(mint)) continue;
      if (orders.some((o) => o.mint === mint && o.side === 'sell')) continue;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
    }

    return orders;
  }

  return { onBatch };
}
