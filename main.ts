// Hourly SOL/USDC paper-trading bot (bars-replay/v1, long only, deterministic).
//
// Window shape: 72 hourly bars, $10,000 paper, 7 assets (FARTCOIN, JITOSOL,
// POPCAT, RAY, SOL, WETH, WIF), fills at the next bar's open, fee 10bps +
// slippage 5bps + constant-product pool impact. Guardrails: at least 8 trades,
// max drawdown <= 25%, max weight 25%/symbol, and a prize only for Net PnL
// above the equal-weight buy-and-hold baseline. That last rule shapes the whole
// design: the bot must participate early in an up-move (where a wait-for-signal
// bot loses to buy-and-hold) yet be able to sit in cash through a down-move
// (where buy-and-hold loses most).
//
// Strategy:
//  1. Opening sleeve (first tradable bar): 10% of equity each in SOL, JITOSOL,
//     WETH and RAY — 40% invested, 60% cash. Enough beta to not be left behind
//     by an immediate rally, little enough to sidestep a slide at bar 6/9.
//  2. Early trend check at bar 6: if the median 6-bar return is below -1% the
//     sleeve is sold at once (crash protection, before the first rotation); if
//     above +1% the bot deploys early into the top 4 by score instead of
//     waiting and missing the move.
//  3. Rotations at bar 9, then every 12 bars (9/21/33/45/57/69): rank all
//     symbols by a dual-horizon, volatility-penalised momentum score,
//       score = 0.5*ret6 + 0.5*ret24 - vol24,
//     vol24 being the population stdev of hourly log returns over the slow
//     window, scaled by sqrt(window). The fast leg reacts within the 72-bar
//     window; the slow leg and volatility penalty keep it from chasing a
//     one-hour spike in a memecoin. Only symbols with ret24 > 0 are eligible.
//     Breadth is regime-adaptive: median ret24 above +1% (broad uptrend) holds
//     the top 4, otherwise only the top 2; equal target weight
//     min(24%, 96%/n). When nothing is eligible the bot holds cash — exactly
//     where it beats buy-and-hold by the most.
//  4. No-churn band: a held position is resized only when it is more than 2.5%
//     of equity from target, keeping turnover (15bps/side modelled cost) down
//     versus exact rebalancing. Entries and exits are full-size.
//  5. Hourly stop: a position worth <= 96% of its cost basis at the close is
//     sold in full, checked every bar, not just at rotations.
//  6. Drawdown circuit breaker: equity below 88% of its peak sells everything
//     and the next rotation trades at half gross, so a regime break cannot
//     compound into the 25% drawdown guardrail.
//  7. Trade-count compliance fallback: filled trades are counted from the
//     harness fills, with in-flight orders counted once (never double-counted
//     with their fills). Pace checkpoints at bars 18/30/42/54/60 require
//     9/11/13/15/16 filled-or-in-flight trades and are enforced on every bar
//     from each checkpoint until met, topped up with capped $75 exploration
//     round-trips (buy the best-scoring symbol, sell the acquired quantity on
//     the next bar). Worst-case cost is a few dimes; it guarantees twice the
//     8-trade minimum even in a perfectly flat market where no signal fires.
//
// Execution details: sells never fund buys in the same reply (harness rule), so
// rotation buys are scaled pro-rata to the cash actually on hand — no symbol
// starves for being processed last — and the under-funded remainder is queued
// for the next bar, once sell proceeds have landed. Rejected buys are retried
// up to twice. Slippage is capped at 300bps so a freak next-open cannot
// produce a terrible fill. No clock, no environment, no randomness: identical
// input gives identical orders, run after run.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const MAJORS = ['SOL', 'JITOSOL', 'WETH', 'RAY'];
const INIT_W = 0.10;          // opening sleeve weight per major
const FAST = 6;               // fast momentum horizon (bars)
const SLOW = 24;              // slow momentum / volatility horizon (bars)
const FIRST_ROTATE = 9;       // first rotation bar (relative to scored window)
const ROTATE_EVERY = 12;      // bars between rotations
const EARLY_BAR = 6;          // early trend-check bar
const EARLY_MOVE = 0.01;      // median 6-bar return beyond +/-1% triggers early action
const STRONG_MEDIAN = 0.01;   // median ret24 above this => broad uptrend, top 4
const K_WEAK = 2;
const K_STRONG = 4;
const MAX_W = 0.24;           // under the 25% weight cap, with headroom
const GROSS = 0.96;           // target gross exposure when fully deployed
const BAND = 0.025;           // no-resize band, fraction of equity
const STOP = 0.96;            // sell if value <= STOP x cost basis
const DD_BREAK = 0.88;        // equity below this fraction of peak => flatten
const SLIP_BPS = 300;
const EXPLORE_USD = 75;       // compliance exploration trade size
const TARGET_TRADES = 16;     // 2x the 8-trade guardrail minimum
const PACE: [number, number][] = [[18, 9], [30, 11], [42, 13], [54, 15], [60, TARGET_TRADES]];

const closes = new Map<string, number[]>();   // symbol -> close prices (USDC)
let filledTrades = 0;
let peakEquity = 0;
let halfSizeNext = false;
let exploreSell: { symbol: string; qty: bigint } | null = null;
const exploreBuyIds = new Set<string>();
let pendingBuys: { symbol: string; notional: bigint; retries: number }[] = [];
const sentOrders = new Map<string, { symbol: string; side: string; notional: bigint; retries: number }>();

interface Scored { symbol: string; retFast: number; retSlow: number; score: number }

function score(symbol: string): Omit<Scored, 'symbol'> | null {
  const h = closes.get(symbol);
  if (!h || h.length < 3) return null;
  const lbFast = Math.min(FAST, h.length - 1);
  const lbSlow = Math.min(SLOW, h.length - 1);
  const retFast = h[h.length - 1] / h[h.length - 1 - lbFast] - 1;
  const retSlow = h[h.length - 1] / h[h.length - 1 - lbSlow] - 1;
  const rets: number[] = [];
  for (let j = h.length - lbSlow; j < h.length; j++) rets.push(Math.log(h[j] / h[j - 1]));
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, x) => a + (x - mean) ** 2, 0) / rets.length) * Math.sqrt(lbSlow);
  return { retFast, retSlow, score: 0.5 * retFast + 0.5 * retSlow - sd };
}

await runBars({
  onBatch(state, batch) {
    const rel = state.seq - state.warmupBars;
    // Record history (warm-up bars included) and settle last reply's fills.
    for (const b of batch.bars) {
      const s = state.symbols.get(b.symbol);
      if (!s) continue;
      const arr = closes.get(b.symbol) ?? [];
      arr.push(Number(BigInt(b.c)) / 10 ** s.price_scale);
      closes.set(b.symbol, arr);
    }
    for (const f of batch.fills) {
      const rec = sentOrders.get(f.client_id);
      if (f.status === 'filled') {
        filledTrades++;
        if (exploreBuyIds.has(f.client_id)) {
          exploreSell = { symbol: f.symbol, qty: BigInt(f.qty) };
          exploreBuyIds.delete(f.client_id);
        }
      } else {
        if (rec && rec.side === 'buy' && rec.retries < 2 && f.reason !== 'after_end' && f.reason !== 'warmup'
            && !exploreBuyIds.has(f.client_id)) {
          pendingBuys.push({ symbol: rec.symbol, notional: rec.notional, retries: rec.retries + 1 });
        }
        exploreBuyIds.delete(f.client_id);
      }
      sentOrders.delete(f.client_id);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / 1e6;
    const heldValue = (symbol: string): number => {
      const p = state.positions.get(symbol);
      return p ? Number(state.value(symbol, p.qty)) / 1e6 : 0;
    };

    // Tag every outgoing order so fills can be matched for counting/retries.
    const emit = (orders: OrderInput[]): OrderInput[] => {
      const capped = orders.slice(0, state.hello.caps.max_orders_per_bar);
      for (const o of capped) {
        if (o.client_id === undefined) o.client_id = state.clientId();
        sentOrders.set(o.client_id, {
          symbol: o.symbol,
          side: o.side,
          notional: o.side === 'buy' ? BigInt(o.notional_quote_units) : 0n,
          retries: 0,
        });
      }
      return capped;
    };
    const buy = (symbol: string, usd: number): OrderInput => ({
      side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(usd * 1e6)), max_slippage_bps: SLIP_BPS,
    });
    const sellQty = (symbol: string, qty: bigint): OrderInput => (
      { side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS }
    );
    const sellAll = (symbol: string): OrderInput | null => {
      const p = state.positions.get(symbol);
      return p && p.qty > 0n ? sellQty(symbol, p.qty) : null;
    };
    const ranked = (): Scored[] => symbols
      .map((symbol) => ({ symbol, ...(score(symbol) ?? { retFast: 0, retSlow: 0, score: -Infinity }) }))
      .sort((a, b) => b.score - a.score);
    const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

    function targetOrders(want: string[], gross: number): OrderInput[] {
      const orders: OrderInput[] = [];
      const n = want.length;
      const target = new Map<string, number>();
      for (const s of want) target.set(s, Math.min(MAX_W, gross / n) * equity);
      for (const [symbol, p] of state.positions) {
        const val = heldValue(symbol);
        const tgt = target.get(symbol);
        if (tgt === undefined) {
          orders.push(sellQty(symbol, p.qty));
        } else if (val - tgt > BAND * equity && val > 0) {
          const qty = (p.qty * BigInt(Math.floor(((val - tgt) / val) * 1e6))) / 1000000n;
          if (qty > 0n) orders.push(sellQty(symbol, qty));
        }
      }
      const needs: [string, number][] = [];
      for (const s of want) {
        const need = (target.get(s) ?? 0) - heldValue(s);
        if (need > BAND * equity || (!state.positions.has(s) && need > minNotional)) needs.push([s, need]);
      }
      const total = needs.reduce((a, x) => a + x[1], 0);
      if (total > 0 && cash > 0) {
        const scale = Math.min(1, cash / total);
        for (const [s, need] of needs) {
          const amt = need * scale;
          if (amt >= minNotional) orders.push(buy(s, amt));
          const remainder = need - amt;
          if (remainder >= minNotional) {
            pendingBuys.push({ symbol: s, notional: BigInt(Math.floor(remainder * 1e6)), retries: 0 });
          }
        }
      } else if (total > 0) {
        for (const [s, need] of needs) {
          pendingBuys.push({ symbol: s, notional: BigInt(Math.floor(need * 1e6)), retries: 0 });
        }
      }
      return orders;
    }

    // Opening sleeve.
    if (rel === 0) {
      return emit(MAJORS.filter((s) => symbols.includes(s)).map((s) => buy(s, INIT_W * equity)));
    }

    // Queued buys (rotation remainders / rejected retries) go first, sized to
    // the cash now on hand; anything still unfunded waits one more bar.
    if (pendingBuys.length > 0 && rel < 70) {
      const orders: OrderInput[] = [];
      let budget = cash;
      const still: typeof pendingBuys = [];
      for (const pb of pendingBuys) {
        const usd = Number(pb.notional) / 1e6;
        // Respect the weight cap including what is already held.
        const room = MAX_W * equity - heldValue(pb.symbol);
        const amt = Math.min(usd, budget, room);
        if (amt >= minNotional) {
          orders.push(buy(pb.symbol, amt));
          budget -= amt;
          if (usd - amt >= minNotional && pb.retries < 2) {
            still.push({ symbol: pb.symbol, notional: BigInt(Math.floor((usd - amt) * 1e6)), retries: pb.retries + 1 });
          }
        } else if (pb.retries < 2) {
          still.push({ ...pb, retries: pb.retries + 1 });
        }
      }
      pendingBuys = still;
      if (orders.length > 0) return emit(orders);
    } else if (rel >= 70) {
      pendingBuys = [];
    }

    // Compliance round-trip: sell what the exploration buy acquired.
    if (exploreSell) {
      const { symbol, qty } = exploreSell;
      exploreSell = null;
      const p = state.positions.get(symbol);
      if (p && p.qty > 0n) return emit([sellQty(symbol, qty < p.qty ? qty : p.qty)]);
    }

    // Drawdown circuit breaker.
    if (peakEquity > 0 && equity < DD_BREAK * peakEquity && state.positions.size > 0) {
      halfSizeNext = true;
      peakEquity = equity;
      return emit([...state.positions.keys()].map(sellAll).filter((o): o is OrderInput => o !== null));
    }

    // Hourly stop-loss.
    const stops: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      if (p.qty === 0n) continue;
      const val = Number(state.value(symbol, p.qty));
      if (p.cost > 0n && val <= STOP * Number(p.cost)) {
        const o = sellAll(symbol);
        if (o) stops.push(o);
      }
    }
    if (stops.length > 0) return emit(stops);

    // Early trend check.
    if (rel === EARLY_BAR) {
      const rows = ranked();
      const med = median(rows.map((r) => r.retFast));
      if (med < -EARLY_MOVE) {
        return emit([...state.positions.keys()].map(sellAll).filter((o): o is OrderInput => o !== null));
      }
      if (med > EARLY_MOVE) {
        const want = rows.filter((r) => r.retSlow > 0).slice(0, K_STRONG).map((r) => r.symbol);
        return emit(targetOrders(want, GROSS));
      }
    }

    // Scheduled rotation.
    if (rel >= FIRST_ROTATE && (rel - FIRST_ROTATE) % ROTATE_EVERY === 0) {
      const rows = ranked();
      const med = median(rows.map((r) => r.retSlow));
      const k = med > STRONG_MEDIAN ? K_STRONG : K_WEAK;
      const want = rows.filter((r) => r.retSlow > 0).slice(0, k).map((r) => r.symbol);
      const gross = (want.length ? GROSS : 0) * (halfSizeNext ? 0.5 : 1);
      halfSizeNext = false;
      return emit(targetOrders(want, gross));
    }

    // Compliance pace: enforce the latest checkpoint reached, every bar,
    // counting filled plus in-flight (sent, not yet settled) exactly once.
    let required = 0;
    for (const [bar, need] of PACE) if (rel >= bar) required = need;
    const inFlight = sentOrders.size;
    if (required > 0 && filledTrades + inFlight < required && cash > EXPLORE_USD && rel < 68) {
      const symbol = ranked()[0]?.symbol ?? 'SOL';
      const order = buy(symbol, EXPLORE_USD);
      order.client_id = state.clientId();
      exploreBuyIds.add(order.client_id);
      return emit([order]);
    }
    return [];
  },
});
