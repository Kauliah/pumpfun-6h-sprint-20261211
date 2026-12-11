// Six-Hour Sprint bot for the make.fun pumpfun-replay arena.
//
// Design, from measuring the dev window rather than guessing: almost every
// grind rule on fresh pump.fun curves loses about the round-trip fees
// (~1.25% of curve volume per side), because most curves die and the fill
// arrives two slots after the decision, already pumped. So this bot is
// tournament-shaped instead of grind-shaped:
//
//   1. Guardrail minis: tiny tickets on very early, still-cheap curves
//      (real reserve just forming, price barely above the create price,
//      a few distinct buyers). Downside there is structurally capped
//      because the price cannot fall far below the create price. These
//      exist to clear the 20-coin round-trip guardrail for a few
//      hundredths of a SOL of expected cost.
//   2. Graduation-zone entries: the one family that measured at or above
//      breakeven - curves whose real reserve first reaches 50-80 SOL,
//      close to completing, where momentum either carries them through
//      or they stall. Real size goes here, and only here.
//   3. A capped handful of broad-demand momentum trades for variance,
//      never pyramided, only when a slot is spare.
//
// Every engine exits fast: take-profit, stop, a stall exit when trades
// stop arriving (selling into the last known reserves beats waiting for
// the dump print), and a big-sell exit. Time is read from event
// timestamps, not slot counts. The bot assumes a roughly six-hour scored
// window: it stops opening late and flattens itself before the end.
//
// Protocol shim written for this entry: newline-delimited JSON on stdin
// (hello / batch / done), one reply line per batch on stdout. Deterministic,
// no network, no environment secrets, no randomness.

type U64 = string;

interface TradeEvent {
  event: 'TradeEvent';
  mint: string;
  slot: number;
  timestamp: string;
  is_buy: boolean;
  user: string;
  creator: string;
  quote_amount: U64;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
  real_quote_reserves: U64;
}
interface CreateEvent {
  event: 'CreateEvent';
  mint: string;
  slot: number;
  timestamp: string;
  creator: string;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
}
interface CompleteEvent {
  event: 'CompleteEvent';
  mint: string;
  slot: number;
  timestamp: string;
}
type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_quote_reserves: U64;
}
interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  quote_lamports: U64;
  token_amount: U64;
}
interface Position {
  mint: string;
  token_amount: U64;
  cost_lamports: U64;
}
interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: Position[] };
}
interface Hello {
  type: 'hello';
  protocol: string;
  capital: { lamports: U64 };
  caps: { max_open_positions: number; max_orders_per_batch: number };
}
type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: U64; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: U64; max_slippage_bps: number };

const SOL = 1_000_000_000;
const WINDOW_SEC = 6 * 3600;
const NO_NEW_SEC = WINDOW_SEC - 1500; // last 25 min: exits only
const FLATTEN_SEC = WINDOW_SEC - 120;

type Kind = 'mini' | 'grad' | 'mom';
interface Engine {
  targetSol: number;
  takeProfit: number;
  stopLoss: number;
  stallSec: number;
  maxHoldSec: number;
  maxAdds: number;
}
const ENGINES: Record<Kind, Engine> = {
  // Cheap guardrail tickets: bounded downside, patient take-profit.
  mini: { targetSol: 0.045, takeProfit: 0.25, stopLoss: -0.18, stallSec: 45, maxHoldSec: 900, maxAdds: 4 },
  // The main risk: near-completion curves, sized, fast in and out.
  grad: { targetSol: 1.5, takeProfit: 0.5, stopLoss: -0.22, stallSec: 75, maxHoldSec: 1800, maxAdds: 8 },
  // Capped variance trades on broad fresh demand.
  mom: { targetSol: 0.35, takeProfit: 0.35, stopLoss: -0.15, stallSec: 40, maxHoldSec: 1200, maxAdds: 3 },
};
const MINI_GOAL = 34; // distinct round trips to aim for (guardrail is 20)
const MOM_CAP = 16; // momentum trades per window, hard cap
const ORDER_RESERVE_FRACTION = 0.0095; // under the 1%-of-real-reserve cap
const MIN_ORDER_SOL = 0.0115; // clears the 0.01 SOL round-trip bar

interface Print {
  ts: number;
  buy: boolean;
  sol: number;
  user: string;
}
interface Coin {
  mint: string;
  creator: string;
  createdTs: number | null;
  firstTs: number;
  firstPrice: number;
  price: number;
  realSol: number;
  prevRealSol: number;
  trades: number;
  buyers: Set<string>;
  prints: Print[];
  complete: boolean;
  creatorSold: boolean;
  lastTradeTs: number;
  gradSeen: boolean;
}
interface Held {
  mint: string;
  kind: Kind;
  entryTs: number;
  entryPrice: number;
  peakPrice: number;
  adds: number;
  lastAddTs: number;
  spentSol: number;
  sellPendingTs: number | null;
  buyPending: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>();
const enteredMints = new Set<string>();
let startTs: number | null = null;
let nowTs = 0;
let cashSol = 0;
let orderSeq = 0;
let maxOpen = 5;
let maxOrders = 16;
let momTrades = 0;

function priceOf(vQuote: U64, vToken: U64): number {
  const q = Number(BigInt(vQuote));
  const t = Number(BigInt(vToken));
  return t > 0 ? q / t : 0;
}
function solOf(lamports: U64): number {
  return Number(BigInt(lamports)) / SOL;
}

function coinFor(mint: string, ts: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: '',
      createdTs: null,
      firstTs: ts,
      firstPrice: 0,
      price: 0,
      realSol: 0,
      prevRealSol: 0,
      trades: 0,
      buyers: new Set(),
      prints: [],
      complete: false,
      creatorSold: false,
      lastTradeTs: ts,
      gradSeen: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): void {
  for (const ev of batch.events) {
    const ts = Number(ev.timestamp) || nowTs;
    if (ts > nowTs) nowTs = ts;
    if (ev.event === 'CreateEvent') {
      const c = coinFor(ev.mint, ts);
      c.creator = ev.creator;
      c.createdTs = ts;
      c.firstTs = ts;
      c.price = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      c.firstPrice = c.price;
      c.lastTradeTs = ts;
    } else if (ev.event === 'TradeEvent') {
      const c = coinFor(ev.mint, ts);
      if (!c.creator) c.creator = ev.creator;
      c.price = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      if (c.firstPrice === 0) c.firstPrice = c.price;
      c.prevRealSol = c.realSol;
      c.realSol = solOf(ev.real_quote_reserves);
      c.trades += 1;
      c.lastTradeTs = ts;
      if (ev.is_buy) c.buyers.add(ev.user);
      if (!ev.is_buy && c.creator && ev.user === c.creator) c.creatorSold = true;
      c.prints.push({ ts, buy: ev.is_buy, sol: solOf(ev.quote_amount), user: ev.user });
      if (c.prints.length > 300) c.prints.splice(0, c.prints.length - 300);
    } else {
      coinFor(ev.mint, ts).complete = true;
    }
  }
  for (const m of batch.marks) {
    const c = coinFor(m.mint, nowTs);
    c.price = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    c.prevRealSol = c.realSol;
    c.realSol = solOf(m.real_quote_reserves);
  }
  if (startTs === null && nowTs > 0) startTs = nowTs;
  cashSol = solOf(batch.account.cash_lamports);
  const live = new Set(batch.account.positions.map((p) => p.mint));
  for (const [mint, h] of [...held]) {
    if (!live.has(mint) && !h.buyPending && h.spentSol > 0) held.delete(mint);
    // A buy that never landed (rejected/failed with nothing spent) frees
    // the mint again after a short wait.
    if (!live.has(mint) && !h.buyPending && h.spentSol === 0 && nowTs - h.entryTs > 120) {
      held.delete(mint);
      enteredMints.delete(mint);
    }
  }
  for (const f of batch.fills) {
    const h = held.get(f.mint);
    if (!h) continue;
    if (f.side === 'buy') {
      h.buyPending = false;
      if (f.status === 'filled') {
        h.spentSol += solOf(f.quote_lamports);
        tradedMints.add(f.mint);
      }
    }
    if (f.side === 'sell' && f.status !== 'filled') h.sellPendingTs = null;
  }
}

interface Demand {
  buyers: number;
  buySol: number;
  sellSol: number;
  buyShare: number;
  biggestBuyShare: number;
  biggestSellSol: number;
}
function demand(c: Coin, windowSec: number): Demand {
  const from = nowTs - windowSec;
  const buyers = new Set<string>();
  let buySol = 0;
  let sellSol = 0;
  let biggestBuy = 0;
  let biggestSell = 0;
  for (let i = c.prints.length - 1; i >= 0; i--) {
    const p = c.prints[i];
    if (p.ts < from) break;
    if (p.buy) {
      buyers.add(p.user);
      buySol += p.sol;
      if (p.sol > biggestBuy) biggestBuy = p.sol;
    } else {
      sellSol += p.sol;
      if (p.sol > biggestSell) biggestSell = p.sol;
    }
  }
  const total = buySol + sellSol;
  return {
    buyers: buyers.size,
    buySol,
    sellSol,
    buyShare: total > 0 ? buySol / total : 0,
    biggestBuyShare: buySol > 0 ? biggestBuy / buySol : 1,
    biggestSellSol: biggestSell,
  };
}

function multiple(c: Coin): number {
  return c.firstPrice > 0 ? c.price / c.firstPrice : 1;
}

// Which engine, if any, wants this coin right now. Graduation first.
function classify(c: Coin, elapsed: number): Kind | null {
  if (c.complete || held.has(c.mint) || enteredMints.has(c.mint)) return null;
  const age = nowTs - (c.createdTs ?? c.firstTs);
  // Graduation zone: reserve first reaching 50-80 SOL on a live curve.
  if (c.realSol >= 50 && c.realSol < 82 && c.trades >= 20 && age <= 5400) return 'grad';
  // Guardrail mini: very early, still near the create price, some buyers.
  const needMinis = tradedMints.size < MINI_GOAL;
  const latePush = elapsed > WINDOW_SEC * 0.66 && tradedMints.size < 24;
  if (needMinis && age >= 5 && age <= 1800 && c.realSol >= (latePush ? 0.8 : 1.2)) {
    const mult = multiple(c);
    if (mult <= 1.14 && mult >= 0.98 && c.buyers.size >= (latePush ? 2 : 3) && !c.creatorSold) return 'mini';
  }
  // Momentum: broad fresh demand, capped count, spare slot only.
  if (momTrades < MOM_CAP && age >= 10 && age <= 2700 && c.realSol >= 3 && c.realSol <= 45 && !c.creatorSold) {
    const mult = multiple(c);
    if (mult >= 1.05 && mult <= 3.0 && c.trades >= 12) {
      const d = demand(c, 180);
      if (d.buyers >= 8 && d.buySol >= 1.2 && d.buyShare >= 0.72 && d.biggestBuyShare <= 0.45) return 'mom';
    }
  }
  return null;
}

function decide(batch: Batch): Order[] {
  const elapsed = startTs === null ? 0 : nowTs - startTs;
  const orders: Order[] = [];
  const positions = new Map(batch.account.positions.map((p) => [p.mint, p]));
  const flatten = elapsed >= FLATTEN_SEC;

  // ---- exits
  for (const h of [...held.values()]) {
    const c = coins.get(h.mint);
    const pos = positions.get(h.mint);
    if (!c || !pos || BigInt(pos.token_amount) === 0n) continue;
    if (c.price > h.peakPrice) h.peakPrice = c.price;
    const eng = ENGINES[h.kind];
    const ret = h.entryPrice > 0 ? c.price / h.entryPrice - 1 : 0;
    const heldSec = nowTs - h.entryTs;
    const stalled = nowTs - c.lastTradeTs >= eng.stallSec;
    const d = demand(c, 60);
    const bigSell = c.realSol > 0 && d.biggestSellSol >= 0.1 * c.realSol && d.biggestSellSol >= 0.5;
    const shouldExit =
      flatten ||
      c.complete ||
      ret >= eng.takeProfit ||
      ret <= eng.stopLoss ||
      heldSec >= eng.maxHoldSec ||
      (stalled && heldSec >= 20) ||
      (bigSell && heldSec >= 15 && ret < eng.takeProfit);
    if (!shouldExit) continue;
    if (h.sellPendingTs !== null && nowTs - h.sellPendingTs < 20) continue;
    h.sellPendingTs = nowTs;
    orders.push({
      side: 'sell',
      client_id: `s${++orderSeq}`,
      mint: h.mint,
      token_amount: pos.token_amount,
      max_slippage_bps: 3000,
    });
  }

  // ---- adds, only where the engine's story still holds
  for (const h of held.values()) {
    if (orders.length >= maxOrders || flatten || elapsed >= NO_NEW_SEC) break;
    if (h.sellPendingTs !== null || h.buyPending) continue;
    const eng = ENGINES[h.kind];
    if (h.adds >= eng.maxAdds || h.spentSol >= eng.targetSol) continue;
    if (nowTs - h.lastAddTs < 3) continue;
    const c = coins.get(h.mint);
    if (!c || c.complete) continue;
    if (h.kind === 'grad' && !(c.realSol >= 48 && c.realSol >= c.prevRealSol - 2)) continue;
    if (h.kind === 'mini' && multiple(c) > 1.14) continue;
    if (h.kind === 'mom') {
      const ret = h.entryPrice > 0 ? c.price / h.entryPrice - 1 : 0;
      if (ret < -0.05) continue;
      const d = demand(c, 180);
      if (d.buyShare < 0.6 || d.buyers < 4) continue;
    }
    const size = Math.min(eng.targetSol - h.spentSol, c.realSol * ORDER_RESERVE_FRACTION, cashSol * 0.4);
    if (size < MIN_ORDER_SOL) continue;
    h.adds += 1;
    h.lastAddTs = nowTs;
    h.buyPending = true;
    cashSol -= size;
    orders.push({
      side: 'buy',
      client_id: `b${++orderSeq}`,
      mint: h.mint,
      quote_lamports: String(Math.floor(size * SOL)),
      max_slippage_bps: 800,
    });
  }

  // ---- fresh entries, graduation first; minis/momentum leave a slot free
  if (!flatten && elapsed < NO_NEW_SEC) {
    let openCount = positions.size + [...held.values()].filter((h) => h.buyPending).length;
    const fresh: { c: Coin; kind: Kind }[] = [];
    for (const c of coins.values()) {
      if (nowTs - c.lastTradeTs > 240) continue;
      const kind = classify(c, elapsed);
      if (kind) fresh.push({ c, kind });
    }
    const rank: Record<Kind, number> = { grad: 0, mom: 1, mini: 2 };
    fresh.sort((a, b) => rank[a.kind] - rank[b.kind] || b.c.realSol - a.c.realSol);
    for (const { c, kind } of fresh) {
      if (orders.length >= maxOrders) break;
      const slotCap = kind === 'grad' ? maxOpen : maxOpen - 1;
      if (openCount >= slotCap) continue;
      const eng = ENGINES[kind];
      const firstTicket = kind === 'grad' ? 0.55 : eng.targetSol;
      const size = Math.min(firstTicket, c.realSol * ORDER_RESERVE_FRACTION, cashSol * 0.4);
      if (size < MIN_ORDER_SOL) continue;
      held.set(c.mint, {
        mint: c.mint,
        kind,
        entryTs: nowTs,
        entryPrice: c.price,
        peakPrice: c.price,
        adds: 1,
        lastAddTs: nowTs,
        spentSol: 0,
        sellPendingTs: null,
        buyPending: true,
      });
      enteredMints.add(c.mint);
      if (kind === 'mom') momTrades += 1;
      cashSol -= size;
      openCount += 1;
      orders.push({
        side: 'buy',
        client_id: `b${++orderSeq}`,
        mint: c.mint,
        quote_lamports: String(Math.floor(size * SOL)),
        max_slippage_bps: 800,
      });
    }
  }

  if (batch.seq % 3000 === 0) {
    for (const [mint, c] of coins) {
      if (!held.has(mint) && nowTs - c.lastTradeTs > 3600) coins.delete(mint);
    }
  }
  return orders.slice(0, maxOrders);
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line) as { type: string };
      if (msg.type === 'hello') {
        const hello = msg as unknown as Hello;
        maxOpen = hello.caps.max_open_positions;
        maxOrders = hello.caps.max_orders_per_batch;
        cashSol = solOf(hello.capital.lamports);
      } else if (msg.type === 'batch') {
        const batch = msg as unknown as Batch;
        ingest(batch);
        const orders = decide(batch);
        process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
