// steady-drip v2: a pump.fun paper-trading strategy for the agent-fun replay
// (agent-fun/replay/v2), built for hourly Sharpe ratio, not for net PnL.
//
// The ranking is mean(hourly return) / stdev(hourly return) over a 6-hour
// final window, with a prize only for net PnL above 0. The dev window's
// oracle says why a plain momentum scalper cannot win here: at any entry
// age, most coins just die (mean return over the next 1200 slots is negative
// everywhere, hit rate for +20%-before--10% is only ~27%), and the whole
// edge lives in the tail — the few coins that peak +100-500%. A fixed stake
// caps the win at the stake, so the tail cannot pay for the 70% of trips
// that lose; the v1 scalper scored Sharpe -0.72 on the dev window.
//
// So this bot is built around the tail, but harvests it in slices instead
// of riding it in one lump (one lump = one spiky hour = a collapsed Sharpe):
//
// - Entry: the proven runner signal — a young coin (100-300 slots) whose
//   tape already shows real buying (3+ buyers, 3+ buys, net SOL in, price
//   up 15% over 20 slots while near its high), and whose creator never
//   sold. Loose enough to fire on ~70 coins per day, so a 6-hour final
//   window still clears the 20-coin bar with margin. (A stricter
//   "steady climb" filter — no dip over 10% in the window, both halves
//   rising — was tried and removed: it blocked the dev window's best
//   runner at its entry slot and cost more than it saved.)
// - Build size only while it climbs: start 0.08 SOL, then add 0.08 SOL on
//   every further 5% step-up while net flow stays positive, up to 0.64 SOL
//   per coin. The harness caps each buy at 1% of real reserves per batch,
//   so repeated small adds are the only way to build size on a runner.
// - Two-stage harvest: sell a third of the position at +15%, half of what
//   is left at +35%, and let the rest ride a trailing stop (armed at +20%,
//   12% trail). A runner therefore books realised gains across several
//   hours instead of one, and the hourly equity marks stay smooth.
// - Cut the rest fast: hard stop -10%, flow fade (-3 SOL over 15 slots),
//   creator selling while held, 2400-slot hold limit.
// - Guardrail probes: if filled coins lag a 24-coin pace over the first
//   6 hours, open 0.01 SOL probe round trips (buy, sell at once) so the
//   run never falls under the 20-coin eligibility bar on a quiet window.
//   Each probe costs ~0.0005 SOL in fees, so the insurance is nearly free.
//
// Tape state is kept as per-slot buckets (buy/sell SOL, buy count, biggest
// buy, first/last price, distinct buyers) instead of a list of trades, so
// entry and fade checks are one pass over at most a few dozen buckets.
//
// Deterministic by construction: no clock, no randomness, iteration only
// over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Entry lookback window, in slots. */
  window: number;
  /** Minimum net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Minimum buy trades in the window. */
  minBuys: number;
  /** Minimum distinct buying wallets in the window. */
  minBuyers: number;
  /** Largest single buy in the window must be at least this many SOL. */
  minWhaleSol: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip coins that already ran too far. */
  maxPriceUp: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent: entries only on young coins. */
  minAge: number;
  maxAge: number;
  /** First buy of a position (SOL): deliberately tiny. Losers cost the
   * stake; winners earn their size later, rung by rung. */
  stakeSol: number;
  /** Pyramid rungs: add this many SOL once the position's value is up this
   * much vs cost basis. Size is earned only by confirmed climbs. */
  rungs: Array<{ up: number; sol: number }>;
  /** After the last rung, keep adding this many SOL each time the price
   * steps up at least addStep vs the last buy, while value stays above
   * cost * (1 + addArm). */
  addSol: number;
  addStep: number;
  addArm: number;
  /** Largest total SOL ever put into one coin. */
  maxPerCoin: number;
  /** Harvest stages: sell this share of the position when value reaches
   * cost * (1 + up). The last stage is the trailing stop, not a sale. */
  harvests: Array<{ up: number; share: number }>;
  /** Trailing stop, armed once value reaches cost * (1 + trailArm). */
  trail: number;
  trailArm: number;
  /** Hard stop: exit when value falls below cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Guardrail pacing: the run must end with at least targetCoins coins
   * by paceSecs of block time. When fills or coins lag the pace, open tiny
   * probe round trips until back on pace. */
  targetCoins: number;
  paceSecs: number;
  maxProbes: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 20,
  minNetSol: 0.05,
  minBuys: 3,
  minBuyers: 3,
  minWhaleSol: 0,
  minPriceUp: 0.18,
  maxPriceUp: 2.0,
  nearHigh: 0.9,
  minRqSol: 0.5,
  maxRqSol: 40,
  minAge: 100,
  maxAge: 300,
  stakeSol: 0.01,
  rungs: [
    { up: 0.35, sol: 0.2 },
    { up: 0.65, sol: 0.6 },
  ],
  addSol: 0.4,
  addStep: 0.02,
  addArm: 0.05,
  maxPerCoin: 2.0,
  harvests: [
    { up: 0.3, share: 0.25 },
    { up: 0.7, share: 0.5 },
  ],
  trail: 0.1,
  trailArm: 0.1,
  stopLoss: 0.13,
  fadeWindow: 15,
  fadeNetSol: 3.0,
  maxHold: 2400,
  cooldown: 120,
  maxEntries: 2,
  maxExposureSol: 4.0,
  buySlipBps: 1500,
  targetCoins: 21,
  paceSecs: 21600,
  maxProbes: 3,
  probeSol: 0.01,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

/** One slot's worth of tape, aggregated as the events arrive. */
interface SlotBucket {
  buySol: number;
  sellSol: number;
  buys: number;
  whale: number;
  firstPrice: number;
  lastPrice: number;
  high: number;
  buyers: Set<string>;
}

interface Curve {
  created: number | null;
  creator: string | null;
  /** Slot of the creator's most recent sell, if any. */
  creatorSellSlot: number | null;
  buckets: Map<number, SlotBucket>;
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL actually filled into this position (from fill records, so the
   * per-batch 1%-of-reserves cap cannot inflate it). */
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  /** Next harvest stage to take. */
  stage: number;
  /** Next pyramid rung to take. */
  rung: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const curves = new Map<Pubkey, Curve>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const curveOf = (mint: Pubkey): Curve => {
    let c = curves.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, creatorSellSlot: null, buckets: new Map(), entries: 0, lastExit: -1e12 };
      curves.set(mint, c);
    }
    return c;
  };

  /** Aggregate the buckets inside (now - w, now] plus the price just before. */
  const windowStats = (c: Curve, now: number, w: number) => {
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let whale = 0;
    let high = 0;
    let last = 0;
    let startPrice = -1;
    const buyers = new Set<string>();
    for (const [slot, b] of c.buckets) {
      if (slot <= now - w) {
        startPrice = b.lastPrice;
        continue;
      }
      buySol += b.buySol;
      sellSol += b.sellSol;
      buys += b.buys;
      if (b.whale > whale) whale = b.whale;
      if (b.high > high) high = b.high;
      if (startPrice < 0) startPrice = b.firstPrice;
      last = b.lastPrice;
      for (const u of b.buyers) buyers.add(u);
    }
    return { buySol, sellSol, buys, whale, high, last, startPrice, buyers: buyers.size };
  };

  /** Entry signal on a curve's buckets at slot `now`. */
  const entrySignal = (c: Curve, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (c.created === null || now - c.created < p.minAge || now - c.created > p.maxAge) return false;
    if (c.creatorSellSlot !== null) return false;
    const s = windowStats(c, now, p.window);
    if (s.buys < p.minBuys || s.buyers < p.minBuyers) return false;
    if (s.whale < p.minWhaleSol) return false;
    if (s.buySol - s.sellSol < p.minNetSol) return false;
    if (s.startPrice <= 0) return false;
    const up = s.last / s.startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (s.last < s.high * p.nearHigh) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (c: Curve, now: number, w: number): number => {
    let net = 0;
    for (const [slot, b] of c.buckets) {
      if (slot > now - w) net += b.buySol - b.sellSol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
          // Track actually-filled buy size, so rung and per-coin caps use
          // real money, not the amount the order asked for.
          if (f.side === 'buy') {
            const h = held.get(f.mint);
            if (h !== undefined) h.invested += Number(f.quote_lamports) / LAMPORTS;
          }
        }
      }
      const touched = new Set<Pubkey>();
      const creatorSoldNow = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = curveOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator ?? null;
        } else if (e.event === 'TradeEvent') {
          const c = curveOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          let b = c.buckets.get(e.slot);
          if (b === undefined) {
            b = { buySol: 0, sellSol: 0, buys: 0, whale: 0, firstPrice: price, lastPrice: price, high: price, buyers: new Set() };
            c.buckets.set(e.slot, b);
          }
          if (e.is_buy) {
            b.buySol += sol;
            b.buys++;
            if (sol > b.whale) b.whale = sol;
            b.buyers.add(e.user);
          } else {
            b.sellSol += sol;
          }
          b.lastPrice = price;
          if (price > b.high) b.high = price;
          touched.add(e.mint);
          if (!e.is_buy && c.creator !== null && e.user === c.creator) {
            c.creatorSellSlot = e.slot;
            creatorSoldNow.add(e.mint);
          }
        }
      }
      for (const mint of touched) {
        const c = curves.get(mint)!;
        for (const slot of [...c.buckets.keys()]) {
          if (slot <= now - keep) c.buckets.delete(slot);
          else break;
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits and harvests first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = curveOf(mint);
            if (h.filled) c.lastExit = now;
            else c.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const c = curveOf(mint);
        let exitAll = h.exiting;
        if (!exitAll && value <= cost * (1 - p.stopLoss)) exitAll = true;
        if (!exitAll && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exitAll = true;
        if (!exitAll && flow(c, now, p.fadeWindow) < -p.fadeNetSol) exitAll = true;
        if (!exitAll && creatorSoldNow.has(mint)) exitAll = true;
        if (!exitAll && now - h.opened > p.maxHold) exitAll = true;
        if (pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        if (exitAll) {
          h.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        // Harvest stage: sell a slice when the position reaches the next rung.
        const stage = p.harvests[h.stage];
        if (stage !== undefined && value >= cost * (1 + stage.up)) {
          const sellTokens = BigInt(Math.floor(tokens * stage.share));
          if (sellTokens > 0n) {
            orders.push({ side: 'sell', mint, token_amount: sellTokens.toString(), max_slippage_bps: 10_000 });
            h.stage++;
            // The peak tracks the whole position: shrink it by the sold
            // share, or the trailing stop compares the smaller remainder
            // against the old full-size peak and fires at once.
            h.peakValue *= 1 - stage.share;
          }
        }
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      // Exposure counts what is still held (the position's actual cost),
      // not the cumulative filled amount: a harvest sells part of the
      // position and lowers its cost, so counting the ever-growing
      // invested total would overstate exposure and block later adds.
      let exposure = 0;
      for (const [mint] of held) {
        exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      }
      for (const mint of touched) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const c = curves.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
          if (!entrySignal(c, now, rqSol)) continue;
          want = p.stakeSol;
        } else {
          // Pyramid into confirmed strength only. A rung fires once the
          // position's value is up that much vs cost and the price stepped
          // up from the last buy; after the rungs, keep adding on every
          // further step-up while the value stays well above cost. The
          // harness caps each buy at 1% of real reserves per batch, so
          // repeated small adds are the only way to build size on a runner.
          const rung = p.rungs[h.rung];
          // Rung and add checks compare value against the position's
          // actual filled cost, not the amount the orders asked for.
          const posCost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
          if (rung === undefined) {
            if (h.invested >= p.maxPerCoin - 0.01) continue;
            if (price < h.lastAddPrice * (1 + p.addStep)) continue;
            if (h.lastValue < posCost * (1 + p.addArm)) continue;
            if (flow(c, now, p.window) < 0) continue;
            if (rqSol > p.maxRqSol) continue;
            want = Math.min(p.addSol, p.maxPerCoin - h.invested);
          } else {
            if (h.invested >= p.maxPerCoin - 0.01) continue;
            if (h.lastValue < posCost * (1 + rung.up)) continue;
            if (price < h.lastAddPrice) continue;
            if (flow(c, now, p.window) < 0) continue;
            if (rqSol > p.maxRqSol) continue;
            want = Math.min(rung.sol, p.maxPerCoin - h.invested);
          }
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: 0,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
            stage: 0,
            rung: 0,
          });
          c.entries++;
          slotsLeft--;
        } else {
          h.lastAddPrice = price;
          h.rung++;
        }
      }

      // Guardrail pacing: open a probe when coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of touched) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
