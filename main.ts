// Pump.fun 6H Paper Bot Sprint — small-probe sniper + proven-runner hold.
// Strategy schedule, written in this session:
//  1. PROBE every new coin at creation: created within the last 10 slots,
//     at most 30 trades old, early trades mostly buys, already >= 5 SOL of
//     real reserves, 0.02 SOL. Buying at ~1.0x launch (no chasing) is the only
//     entry with a positive skew on this data: momentum entries after the pump
//     lose ~0.0095 SOL per round trip, while the house sniper pilot loses only
//     ~0.0014. 28 of 35 curve-completers pump + complete inside a single slot
//     (uncatchable); the 7 gradual completers are indistinguishable from
//     ordinary coins at entry, so breadth (many cheap probes) is how they get
//     caught — but only among launches that already attracted real size.
//  2. FLOW-CONDITIONED EXITS, from the first trade: a dip sells only with
//     seller dominance (buys < 40% of the last 10 trades). Gradual completers
//     pull back 20-65% before they ever reach 1.5x entry, so a peak-based
//     regime switch engages too late (V10: completers realized only +0.13).
//     Flow exits alone (V9) realized +0.54 from the 7 completers but let
//     losers bleed to -30%; this version caps the bleed with a -20% hard
//     stop and a -50% catastrophic stop, plus a volume-death exit (no trade
//     for 3000 slots) while underwater.
//  3. RUNNER PROMOTION: a holding whose coin reaches 50 trades AND 2x its
//     entry is a proven runner — trail widens to 45%, stale exit turns off.
//     Runners are where the 5-14x lives.
//  4. GUARDRAILS enforced in-bot: >= 20 coins x >= 0.01 SOL round trips; equity
//     drawdown circuit breaker flattens everything past -40% (guardrail -50%).
//     No hard entry block on drawdown (a -20% block permanently disabled
//     entries mid-run in dev); entry size drops to the 0.012 SOL minimum past
//     -20% drawdown instead.
//  5. ROTATION: with only 5 position slots, a fresh probe candidate replaces
//     the weakest holding when that holding is stale/weak and not a runner.
//     The engine resolves pending orders FIFO, so a sell listed before a buy
//     frees the slot for that buy in the same reply.
//  6. DETERMINISM: no clock, no randomness, no network; all state in insertion-ordered
//     maps; orders sized from the authoritative batch account; every fill reconciled.
// Fees (from hello): 95 bps protocol + 30 bps creator + base/priority tx fees per order.
// Fills resolve 2 slots after the decision batch; 2% of orders fail by seeded draw.

import { createInterface } from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000n;
const ENTRY_TARGET = 20_000_000n; // 0.02 SOL per probe
const ENTRY_MIN_BUY = 12_000_000n; // 0.012 SOL, above the 0.01 SOL round-trip bar
const ORDER_CAP_BPS = 95n; // stay under the 100 bps (1% of real reserves) order cap
const ENTRY_MAX_TRADES = 30; // probe a coin while it is still young in trades
const ENTRY_MAX_AGE_SLOTS = 10; // ...and created within the last 10 slots (trades
// land several per batch, so a trade-count window alone misses coins whose first
// 5-22 trades arrive in a single slot)
const ENTRY_MIN_REAL_SOL = 5_000_000_000n; // probe only coins that already attracted
// >= 5 SOL of real reserves (all 7 gradual completers clear this; it cuts the
// long tail of tiny launches that bleed fees)
const TRAIL_KEEP = 0.85; // sell on a dip below 85% of the peak, only with seller dominance
const HARD_STOP_KEEP = 0.8; // sell all at -20% from entry
const CATASTROPHIC_KEEP = 0.5; // sell all at -50% from entry, whatever the flow
const FLOW_BUY_SHARE = 0.4; // buys below 40% of the last 10 trades = seller dominance
const RUNNER_TRAIL_KEEP = 0.55; // runner: sell all if price falls to 55% of the peak
const RUNNER_MIN_TRADES = 50; // promotion: coin reaches 50 trades
const RUNNER_MIN_MULT = 2.0; // promotion: price reaches 2x the average entry
const STALE_TRADES = 8;
const STALE_SLOTS = 3000; // volume-death exit: no trade for 3000 slots while underwater
const DD_FLATTEN = 0.4; // flatten everything past -40% equity drawdown (guardrail -50%)
const DD_HALF_SIZE = 0.2; // halve entry size past -20% equity drawdown
const MAX_ORDERS_PER_BATCH = 8;
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 800;
const MIN_ROUND_TRIP_BUY = 10_000_000n; // 0.01 SOL

type Order = {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
};

type CoinState = {
  mint: string;
  launchPrice: number;
  createSlot: number;
  tradeCount: number;
  lastPrice: number;
  lastVq: bigint;
  lastVt: bigint;
  lastRq: bigint;
  lastSlot: number;
  complete: boolean;
  prices: number[];
  buys: boolean[];
  totalBuyLamports: bigint;
  roundTripped: boolean;
};

type PositionState = {
  mint: string;
  avgEntry: number;
  peak: number;
  tpStage: number;
  runner: boolean;
  tradesSinceHigh: number;
  lastTradeSlot: number;
  entrySlot: number;
};

const coins = new Map<string, CoinState>();
const positions = new Map<string, PositionState>();
const pending = new Map<string, { mint: string; side: string; quote: bigint; tokens: bigint }>();
const pendingSellTokens = new Map<string, bigint>();

let cash = 0n;
let txFee = 105_000n;
let maxOpenPositions = 5;
let maxOrderBps = 100;
let peakEquity = 0n;
let orderCounter = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function getCoin(mint: string): CoinState {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      launchPrice: 0,
      createSlot: 0,
      tradeCount: 0,
      lastPrice: 0,
      lastVq: 0n,
      lastVt: 0n,
      lastRq: 0n,
      lastSlot: 0,
      complete: false,
      prices: [],
      buys: [],
      totalBuyLamports: 0n,
      roundTripped: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function equityNow(): bigint {
  let e = cash;
  for (const [mint, p] of positions) {
    const c = coins.get(mint);
    const price = c && c.lastPrice > 0 ? c.lastPrice : p.avgEntry;
    if (price <= 0) continue;
    const tokens = positionTokens(mint);
    if (tokens <= 0n) continue;
    const gross = BigInt(Math.floor(Number(tokens) * price));
    const net = (gross * 9875n) / 10000n - txFee;
    if (net > 0n) e += net;
  }
  return e;
}

// Token balance for a mint, from the authoritative account snapshot.
const accountTokens = new Map<string, bigint>();
function positionTokens(mint: string): bigint {
  return accountTokens.get(mint) ?? 0n;
}

function buyShareLast(c: CoinState, n: number): number {
  const arr = c.buys.slice(-n);
  if (arr.length === 0) return 0;
  let b = 0;
  for (const x of arr) if (x) b++;
  return b / arr.length;
}

function maxPriceLast(c: CoinState, n: number): number {
  const arr = c.prices.slice(-n);
  let m = 0;
  for (const x of arr) if (x > m) m = x;
  return m;
}

function handleBatch(msg: any): Order[] {
  const slot: number = msg.slot ?? 0;
  const seq: number = msg.seq ?? 0;
  const orders: Order[] = [];
  const orderedMints = new Set<string>();

  // 1. Fills: clear pending, count round trips.
  const fills: any[] = msg.fills ?? [];
  for (const f of fills) {
    const p = pending.get(f.client_id);
    if (p) {
      pending.delete(f.client_id);
      if (p.side === "sell") {
        const cur = pendingSellTokens.get(p.mint) ?? 0n;
        const next = cur - p.tokens;
        if (next > 0n) pendingSellTokens.set(p.mint, next);
        else pendingSellTokens.delete(p.mint);
      }
    }
    if (f.status === "filled") {
      const c = getCoin(f.mint);
      if (f.side === "buy") {
        c.totalBuyLamports += BigInt(f.quote_lamports ?? "0");
      } else if (f.side === "sell") {
        if (c.totalBuyLamports >= MIN_ROUND_TRIP_BUY) c.roundTripped = true;
      }
    }
  }

  // 2. Authoritative account snapshot.
  const account = msg.account ?? {};
  cash = BigInt(account.cash_lamports ?? "0");
  accountTokens.clear();
  const acctPositions: any[] = account.positions ?? [];
  for (const pos of acctPositions) {
    accountTokens.set(pos.mint, BigInt(pos.token_amount ?? "0"));
  }
  // Reconcile position state with the account: drop closed positions, adopt new ones.
  for (const mint of [...positions.keys()]) {
    if (!accountTokens.has(mint)) positions.delete(mint);
  }
  for (const pos of acctPositions) {
    const mint: string = pos.mint;
    const tokens = BigInt(pos.token_amount ?? "0");
    const cost = BigInt(pos.cost_lamports ?? "0");
    if (tokens <= 0n) continue;
    let p = positions.get(mint);
    if (!p) {
      const c = coins.get(mint);
      const avg = cost > 0n ? Number(cost) / Number(tokens) : c?.lastPrice ?? 0;
      p = {
        mint,
        avgEntry: avg,
        peak: c?.lastPrice ?? avg,
        tpStage: 0,
        runner: false,
        tradesSinceHigh: 0,
        lastTradeSlot: slot,
        entrySlot: slot,
      };
      positions.set(mint, p);
    } else if (cost > 0n) {
      p.avgEntry = Number(cost) / Number(tokens);
    }
  }

  // 3. Events: creates, trades, completes.
  const events: any[] = msg.events ?? [];
  for (const ev of events) {
    if (ev.event === "CreateEvent") {
      const c = getCoin(ev.mint);
      const vq = BigInt(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves ?? "0");
      const vt = BigInt(ev.virtual_token_reserves ?? "0");
      if (vq > 0n && vt > 0n) c.launchPrice = priceOf(vq, vt);
      c.createSlot = ev.slot ?? slot;
    } else if (ev.event === "TradeEvent") {
      const c = getCoin(ev.mint);
      const vq = BigInt(ev.virtual_sol_reserves ?? ev.virtual_quote_reserves ?? "0");
      const vt = BigInt(ev.virtual_token_reserves ?? "0");
      const rq = BigInt(ev.real_sol_reserves ?? ev.real_quote_reserves ?? "0");
      const price = priceOf(vq, vt);
      if (c.createSlot === 0) c.createSlot = ev.slot ?? slot;
      if (c.launchPrice === 0 && price > 0) c.launchPrice = price;
      if (price > 0) {
        c.lastPrice = price;
        c.lastVq = vq;
        c.lastVt = vt;
        c.lastRq = rq;
        c.lastSlot = ev.slot ?? slot;
        c.tradeCount++;
        c.prices.push(price);
        if (c.prices.length > 12) c.prices.shift();
        c.buys.push(ev.is_buy === true);
        if (c.buys.length > 12) c.buys.shift();
      }
      const p = positions.get(ev.mint);
      if (p && price > 0) {
        if (price > p.peak) {
          p.peak = price;
          p.tradesSinceHigh = 0;
        } else {
          p.tradesSinceHigh++;
        }
        p.lastTradeSlot = ev.slot ?? slot;
      }
    } else if (ev.event === "CompleteEvent") {
      const c = getCoin(ev.mint);
      c.complete = true;
    }
  }

  // 4. Marks: latest reserves per active mint.
  const marks: any[] = msg.marks ?? [];
  for (const mk of marks) {
    const c = getCoin(mk.mint);
    const vq = BigInt(mk.virtual_quote_reserves ?? "0");
    const vt = BigInt(mk.virtual_token_reserves ?? "0");
    const rq = BigInt(mk.real_quote_reserves ?? "0");
    const price = priceOf(vq, vt);
    if (price > 0) {
      c.lastPrice = price;
      c.lastVq = vq;
      c.lastVt = vt;
      c.lastRq = rq;
      c.lastSlot = slot;
    }
  }

  // 5. Equity + drawdown circuit breaker.
  const eq = equityNow();
  if (eq > peakEquity) peakEquity = eq;
  const dd = peakEquity > 0n ? Number(peakEquity - eq) / Number(peakEquity) : 0;
  const flattenAll = dd >= DD_FLATTEN;
  const entryTarget = dd >= DD_HALF_SIZE ? ENTRY_MIN_BUY : ENTRY_TARGET;

  // 5b. Ranked entry candidates, computed BEFORE exits so a rotation sell can
  // be decided in the same reply: the engine resolves pending orders FIFO, so
  // a sell listed before a buy frees the position slot for that buy.
  function coinScore(c: CoinState, slotNow: number, lastTradeSlot: number): number {
    if (c.launchPrice <= 0 || c.lastPrice <= 0) return 0;
    if (slotNow - lastTradeSlot > 300) return 0;
    const share = buyShareLast(c, 8);
    const prices = c.prices;
    let momentum = 1;
    if (prices.length >= 8) {
      const eightAgo = prices[prices.length - 8];
      if (eightAgo > 0) momentum = c.lastPrice / eightAgo;
    } else if (c.launchPrice > 0) {
      momentum = c.lastPrice / c.launchPrice;
    }
    return momentum * share;
  }

  const candidates: { mint: string; c: CoinState; score: number }[] = [];
  if (!flattenAll) {
    for (const [mint, c] of coins) {
      if (positions.has(mint)) continue;
      if (c.complete) continue;
      if (c.tradeCount < 1 || c.tradeCount > ENTRY_MAX_TRADES) continue;
      if (slot - c.createSlot > ENTRY_MAX_AGE_SLOTS) continue;
      if (c.launchPrice <= 0 || c.lastPrice <= 0) continue;
      if (c.lastRq < ENTRY_MIN_REAL_SOL) continue;
      // Probe only coins whose early trades are mostly buys.
      if (buyShareLast(c, c.tradeCount) < 0.8) continue;
      candidates.push({ mint, c, score: c.lastPrice / c.launchPrice });
    }
    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
    });
  }

  // Rotation target: the weakest holding (lowest score, off its high, not a big
  // winner, not a fresh entry, never a runner), replaced only by a much stronger candidate.
  let rotationMint: string | null = null;
  if (candidates.length > 0 && positions.size >= maxOpenPositions && !flattenAll) {
    const best = candidates[0];
    if (best.score >= 1.2) {
      let weakestMint: string | null = null;
      let weakestScore = Infinity;
      for (const [mint, p] of positions) {
        const c = coins.get(mint);
        if (!c) continue;
        if (p.runner) continue;
        if (slot - p.entrySlot < 100) continue;
        if (c.lastPrice >= p.avgEntry * 1.3) continue;
        const s = coinScore(c, slot, p.lastTradeSlot);
        if (s < weakestScore) {
          weakestScore = s;
          weakestMint = mint;
        }
      }
      if (weakestMint !== null && best.score > weakestScore * 1.5) {
        rotationMint = weakestMint;
      }
    }
  }

  // Pending buy quote still in flight.
  let pendingBuyQuote = 0n;
  for (const p of pending.values()) if (p.side === "buy") pendingBuyQuote += p.quote;
  const availableCash = cash > pendingBuyQuote ? cash - pendingBuyQuote : 0n;

  function nextClientId(): string {
    orderCounter++;
    return `pv1-${seq}-${orderCounter}`;
  }

  function emitBuy(mint: string, quote: bigint): void {
    if (orders.length >= MAX_ORDERS_PER_BATCH) return;
    if (quote <= 0n) return;
    const cid = nextClientId();
    orders.push({ side: "buy", client_id: cid, mint, quote_lamports: quote.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
    pending.set(cid, { mint, side: "buy", quote, tokens: 0n });
    orderedMints.add(mint);
  }

  function emitSell(mint: string, tokens: bigint): void {
    if (orders.length >= MAX_ORDERS_PER_BATCH) return;
    if (tokens <= 0n) return;
    const cid = nextClientId();
    orders.push({ side: "sell", client_id: cid, mint, token_amount: tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
    pending.set(cid, { mint, side: "sell", quote: 0n, tokens });
    pendingSellTokens.set(mint, (pendingSellTokens.get(mint) ?? 0n) + tokens);
    orderedMints.add(mint);
  }

  function buySize(c: CoinState): bigint {
    if (c.lastRq <= 0n) return 0n;
    const cap = (c.lastRq * ORDER_CAP_BPS) / 10000n;
    let q = entryTarget < cap ? entryTarget : cap;
    const afford = availableCash > txFee ? availableCash - txFee : 0n;
    if (q > afford) q = afford;
    if (q < ENTRY_MIN_BUY) return 0n;
    return q;
  }

  function sellableTokens(mint: string): bigint {
    const held = positionTokens(mint);
    const pend = pendingSellTokens.get(mint) ?? 0n;
    return held > pend ? held - pend : 0n;
  }

  // 6. Exits for held positions. A holding is promoted to runner once its coin
  // reaches 50 trades at 2x the average entry; runners get the wide trail and
  // no stale exit, probes get tight exits.
  for (const [mint, p] of positions) {
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    if (orderedMints.has(mint)) continue;
    const c = coins.get(mint);
    const price = c?.lastPrice ?? 0;
    if (price <= 0) continue;
    const held = sellableTokens(mint);
    if (held <= 0n) continue;
    const proceeds = BigInt(Math.floor(Number(held) * price * 0.9875));
    if (!p.runner && c && c.tradeCount >= RUNNER_MIN_TRADES && price >= p.avgEntry * RUNNER_MIN_MULT) {
      p.runner = true;
    }
    let fullExit = false;
    if (flattenAll) fullExit = true;
    else if (mint === rotationMint) fullExit = true;
    else if (p.runner) {
      if (price <= p.peak * RUNNER_TRAIL_KEEP) fullExit = true;
    } else {
      // Flow-conditioned exits, from the first trade: a dip sells only with
      // seller dominance (buys < 40% of the last 10 trades). Gradual completers
      // pull back 20-65% before they ever reach 1.5x entry, so a peak-based
      // regime switch engages too late (V10 proved it: completers realized
      // only +0.13, same as plain tight exits). The -20% hard stop caps the
      // loss on coins whose flow turns against them.
      const flowWeak = buyShareLast(c, 10) < FLOW_BUY_SHARE;
      if (price <= p.avgEntry * CATASTROPHIC_KEEP) fullExit = true;
      else if (price <= p.avgEntry * HARD_STOP_KEEP) fullExit = true;
      else if (price <= p.peak * TRAIL_KEEP && flowWeak) fullExit = true;
      else if (slot - p.lastTradeSlot >= STALE_SLOTS && price < p.avgEntry) fullExit = true;
    }
    if (fullExit && proceeds > 2n * txFee) emitSell(mint, held);
  }

  // 7. Entries from the ranked candidate list computed above. A rotation sell
  // emitted this batch frees one slot for the best candidate.
  if (!flattenAll && candidates.length > 0) {
    const rotationFreed = rotationMint !== null && orderedMints.has(rotationMint) ? 1 : 0;
    const freeSlots = maxOpenPositions - positions.size + rotationFreed;
    if (freeSlots > 0) {
      let entriesThisBatch = 0;
      for (const cand of candidates) {
        if (orders.length >= MAX_ORDERS_PER_BATCH) break;
        if (entriesThisBatch >= 2) break;
        if (entriesThisBatch >= freeSlots) break;
        const q = buySize(cand.c);
        if (q <= 0n) continue;
        emitBuy(cand.mint, q);
        entriesThisBatch++;
      }
    }
  }

  return orders;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      cash = BigInt(msg.capital?.lamports ?? "10000000000");
      peakEquity = cash;
      maxOpenPositions = msg.caps?.max_open_positions ?? 5;
      maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? 100;
      txFee = BigInt(msg.fees?.base_fee_lamports ?? "5000") + BigInt(msg.fees?.priority_fee_lamports ?? "100000");
      continue;
    }
    if (msg.type === "batch") {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      continue;
    }
    if (msg.type === "done") {
      break;
    }
  }
}

main().catch(() => {
  process.exit(1);
});
