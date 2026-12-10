// Pump.fun 6h Paper Sprint bot — deterministic paper trading on a bonding-curve replay.
//
// STRATEGY (written from scratch from the dev-dataset measurements; see README for the numbers):
//   The dev window shows pump.fun coins are a burst-then-fade market: the median coin peaks at
//   trade #4 and ends -6% from its first trade, and 27 of the 35 coins that complete the curve do
//   it in the same slot as their big burst, so they are unbuyable at any profit. Every entry rule
//   tested loses money per trade in expectation (about -5% after the 125 bps curve fees, the
//   105k-lamport tx fee and the 2-slot fill latency), and the loss grows with the number of trades,
//   so the bot trades FEW coins, sizes them at 0.05 SOL, and lets its winners pay for the losers:
//     * BUY a coin once, as soon as it is buyable: real SOL reserve >= 1 SOL (so the 1%-of-real-
//       reserve size cap allows the 0.01 SOL minimum round trip), within its first 12 trades as
//       seen by the bot, and only while its price has not already run up more than +100% from the
//       price the bot first saw. Size is min(0.05 SOL, the size cap); one buy per coin, ever.
//     * SELL the whole position when the price is +50% over the entry unit cost (take profit),
//       or -20% under it (stop loss). A coin whose curve completes is closed by the harness.
//     * SELL a position whose coin has had no trade for 30,000 slots (~3.3 h): a dead coin only
//       blocks one of the 5 position slots. The 30,000-slot threshold is the churn control the
//       backtests settled on: shorter thresholds trade 100+ coins per 6 h window and lose ~0.2
//       SOL to the per-trade drag; 30,000 keeps it to ~25-35 coins per 6 h window, which clears
//       the 20-coin guardrail while staying near breakeven (dev 6 h slices: +0.012, -0.155,
//       -0.027, +0.034 SOL; mean -0.034; 2 of 4 slices positive). v1 had no dead exit and its
//       5 slots stayed blocked by dead coins, so it traded only 7-12 coins per 6 h slice and
//       missed the 20-coin guardrail; widening the age window 6 -> 12 trades (measured better
//       in the same sweep) adds the remaining coins.
//   All decisions use BigInt cross-multiplication on the curve reserves only: no floats, no
//   clock, no randomness, no network, so two runs produce byte-identical action logs.
//
// TUNED CONSTANTS (v2 revision, chosen by the offline sweep in the build notes, not by hunch):
//   stake 0.05 SOL, take-profit +50%, stop-loss -20%, dead-coin exit 30,000 slots,
//   buy slippage 10% (tighter slippage was measured worse: it rejects the buys that keep
//   rising after the decision, i.e. it rejects the winners), sell slippage 50%.

import { runBot, type Batch, type Bot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';
import { pathToFileURL } from 'node:url';

const BPS = 10_000n;
const TX_FEE_LAMPORTS = 105_000n; // base 5,000 + priority 100,000, per order
const STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL per buy
const MIN_BUY_LAMPORTS = 10_000_000n; // guardrail round-trip minimum (0.01 SOL)
const MIN_REAL_LAMPORTS = 1_000_000_000n; // 1 SOL real reserve before a buy is considered
const MAX_AGE_TRADES = 12; // only coins within their first 12 trades as seen by the bot
const MAX_RUNUP_BPS = 10_000; // skip a buy when the price already ran +100% from first sight
const TAKE_PROFIT_BPS = 5_000; // sell at +50% over entry unit cost
const STOP_LOSS_BPS = 2_000; // sell at -20% under entry unit cost
const DEAD_SLOTS = 30_000; // sell when the coin has had no trade for this many slots
const BUY_SLIPPAGE_BPS = 1_000; // 10%
const SELL_SLIPPAGE_BPS = 5_000; // 50%: exits must execute, even into a dump
const MAX_OPEN_POSITIONS = 5;

interface Price {
  vq: bigint;
  vt: bigint;
}

interface Track {
  first: Price; // price at first sight (create or first trade)
  trades: number; // trades seen on this mint
  lastTradeSlot: number; // slot of the latest TradeEvent seen on this mint
  done: boolean; // already bought this mint once; one shot per mint
}

/** price a >= price b * (10000 + bps) / 10000, all BigInt cross-multiplication. */
function priceUpBy(a: Price, b: Price, bps: number): boolean {
  return a.vq * b.vt * BPS >= b.vq * a.vt * (BPS + BigInt(bps));
}

/** price a <= price b * (10000 - bps) / 10000, all BigInt cross-multiplication. */
function priceDownBy(a: Price, b: Price, bps: number): boolean {
  return a.vq * b.vt * BPS <= b.vq * a.vt * (BPS - BigInt(bps));
}

export function createBot(): Bot {
  const tracks = new Map<string, Track>();

  function track(mint: string): Track {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = { first: { vq: 0n, vt: 1n }, trades: 0, lastTradeSlot: -1, done: false };
      tracks.set(mint, t);
    }
    return t;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];

      // 1. Fold this batch's events into per-mint tracks.
      for (const e of batch.events) {
        const t = track(e.mint);
        if (e.event === 'CreateEvent') {
          if (t.trades === 0) t.first = { vq: BigInt(e.virtual_sol_reserves), vt: BigInt(e.virtual_token_reserves) };
        } else if (e.event === 'TradeEvent') {
          const pr: Price = { vq: BigInt(e.virtual_sol_reserves), vt: BigInt(e.virtual_token_reserves) };
          if (t.trades === 0) t.first = pr;
          t.trades += 1;
          t.lastTradeSlot = e.slot;
        }
      }

      // 2. Exits first: full-position sells on take-profit, stop-loss, or a dead coin.
      // A sell already in flight is not sent twice.
      const pendingSellMints = new Set<string>();
      for (const po of state.pending.values()) if (po.order.side === 'sell') pendingSellMints.add(po.order.mint);
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        const t = tracks.get(mint);
        if (curve === undefined || curve.complete || t === undefined) continue;
        if (pendingSellMints.has(mint)) continue;
        if (pos.token_amount <= 0n || pos.cost_lamports <= 0n) continue;
        const now: Price = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        if (now.vt === 0n || now.vq === 0n) continue;
        // Entry unit cost = cost_lamports / token_amount (SOL per token, fees included).
        const entry: Price = { vq: pos.cost_lamports, vt: pos.token_amount };
        let exit = false;
        if (priceUpBy(now, entry, TAKE_PROFIT_BPS)) exit = true; // +50% take profit
        if (!exit && priceDownBy(now, entry, STOP_LOSS_BPS)) exit = true; // -20% stop loss
        if (!exit && DEAD_SLOTS > 0 && t.lastTradeSlot >= 0 && state.slot - t.lastTradeSlot >= DEAD_SLOTS) exit = true; // dead coin
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }

      // 3. Entries, in first-seen curve order (deterministic). One buy per mint, ever.
      const selling = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.mint));
      const pendingBuyMints = new Set<string>();
      for (const po of state.pending.values()) if (po.order.side === 'buy') pendingBuyMints.add(po.order.mint);
      let reserved = 0n; // cash committed by buys decided in this batch (freeCash ignores them)
      for (const [mint, curve] of state.curves) {
        if (orders.length >= 16) break;
        if (curve.complete) continue;
        if (state.positions.has(mint) || selling.has(mint)) continue;
        if (pendingBuyMints.has(mint)) continue;
        const t = tracks.get(mint);
        if (t === undefined || t.done) continue;
        if (t.trades === 0) continue; // never traded: no price signal yet
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= MAX_OPEN_POSITIONS) break;
        const now: Price = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        if (now.vt === 0n || now.vq === 0n) continue;
        if (curve.real_quote_reserves < MIN_REAL_LAMPORTS) continue;
        if (t.trades > MAX_AGE_TRADES) continue; // too old: the early move is over
        if (priceUpBy(now, t.first, MAX_RUNUP_BPS)) continue; // already ran +100%: do not chase
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_BUY_LAMPORTS) continue;
        const size = STAKE_LAMPORTS < cap ? STAKE_LAMPORTS : cap;
        if (size < MIN_BUY_LAMPORTS) continue;
        if (state.freeCashLamports() - reserved < size + TX_FEE_LAMPORTS) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
        reserved += size + TX_FEE_LAMPORTS;
        t.done = true;
      }
      return orders;
    },
  };
}

const mainPath = process.argv[1];
if (mainPath !== undefined && import.meta.url === pathToFileURL(mainPath).href) {
  await runBot(createBot());
}
