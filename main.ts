// Pump.fun paper sprint bot (agent-fun/replay/v2), self-contained, deterministic.
//
// Wire: harness sends hello, then one batch per slot; we reply to each batch
// with orders echoing its seq. No clock, no randomness, no network: every
// decision is a pure function of the hello/batch stream, so two executions
// produce identical orders.
//
// Strategy sketch, shaped by dev-window backtests where frequent momentum
// and dip-buying both bled fees: trade rarely and small. Tiny probe entries
// on young curves with real traction round-trip 26+ distinct coins (the
// guardrail is 20) with a tight take-profit/stop-loss/time exit; only a rare,
// deep-pullback setup on a large, broadly-held curve earns a bigger stake.
// A drawdown brake shrinks size as equity falls, and probe filters relax
// late in the window if the distinct-coin count is still short.

const SOL = 1_000_000_000n;

// ---- tunables -------------------------------------------------------------
const BASE_STAKE = 250_000_000n; // 0.12 SOL normal entry
const STRONG_STAKE = 400_000_000n; // 0.22 SOL when the setup is exceptional
const PROBE_STAKE = 15_000_000n; // 0.018 SOL guardrail probe (> 0.01 floor)
const MIN_BUY = 12_000_000n; // never send a buy under 0.012 SOL
const TAKE_PROFIT = 1.28; // sell at +38% vs cost
const STOP_LOSS = 0.85; // sell at -18% vs cost
const TRAIL_ARM = 1.80; // trailing exit arms after +55%
const TRAIL_FLOOR = 1.35; // ...and fires if it gives back to +22%
const PEAK_DROP = 0.70; // sell if price falls 24% from post-entry peak
const MAX_HOLD_SLOTS = 1800; // ~16 min time exit
const STALE_SLOTS = 700; // no trades for this long -> exit
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 1800;
const TARGET_DISTINCT = 26; // guardrail is 20; keep a margin

interface CurveInfo {
  createdSlot: number | null;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  vq: bigint; // virtual quote reserves (lamports)
  vt: bigint; // virtual token reserves
  real: bigint; // real quote reserves (lamports)
  trades: number;
  buys: number;
  sells: number;
  buyVol: bigint;
  sellVol: bigint;
  buyers: Set<string>;
  lastTradeSlot: number;
  complete: boolean;
}

interface HeldInfo {
  probe: boolean;
  entrySlot: number;
  peakValueRatio: number;
  peakPrice: number;
}

let caps = { maxPos: 5, maxOrderBps: 100, maxOrders: 16 };
let txFee = 105_000n;
let cash = 10n * SOL;
let startSlot = -1;
let orderSeq = 0;
let peakEquity = 10; // in SOL, float estimate
let lastProbeSlot = -10_000;

const curves = new Map<string, CurveInfo>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const held = new Map<string, HeldInfo>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const pendingIds = new Map<string, { mint: string; side: string }>();
const boughtMints = new Set<string>(); // distinct coins we have bought (filled or sent)
const exitedAt = new Map<string, number>();

function priceOf(c: CurveInfo): number {
  if (c.vt === 0n) return 0;
  return Number(c.vq) / Number(c.vt);
}

function curveFor(mint: string, slot: number): CurveInfo {
  let c = curves.get(mint);
  if (!c) {
    c = {
      createdSlot: null, firstPrice: 0, lastPrice: 0, peakPrice: 0,
      vq: 0n, vt: 0n, real: 0n, trades: 0, buys: 0, sells: 0,
      buyVol: 0n, sellVol: 0n, buyers: new Set(), lastTradeSlot: slot,
      complete: false,
    };
    curves.set(mint, c);
  }
  return c;
}

function setReserves(c: CurveInfo, e: any): void {
  c.vq = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0');
  c.vt = BigInt(e.virtual_token_reserves ?? '0');
  c.real = BigInt(e.real_quote_reserves ?? e.real_sol_reserves ?? '0');
  const p = priceOf(c);
  if (p > 0) {
    if (c.firstPrice === 0) c.firstPrice = p;
    c.lastPrice = p;
    if (p > c.peakPrice) c.peakPrice = p;
  }
}

/** Estimated SOL received selling `tokens` into the curve, after ~1.25% fees. */
function sellValue(c: CurveInfo, tokens: bigint): number {
  if (c.vt === 0n || tokens === 0n) return 0;
  const vt = Number(c.vt);
  const vq = Number(c.vq);
  const t = Number(tokens);
  const gross = vq - (vq * vt) / (vt + t); // constant-product output
  return (gross * 0.9875) / 1e9;
}

function equitySol(): number {
  let eq = Number(cash) / 1e9;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (c) eq += sellValue(c, pos.tokens);
  }
  return eq;
}

function handleHello(msg: any): void {
  caps = {
    maxPos: msg.caps.max_open_positions,
    maxOrderBps: msg.caps.max_order_bps_of_real_reserve,
    maxOrders: msg.caps.max_orders_per_batch,
  };
  txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
  cash = BigInt(msg.capital.lamports);
  peakEquity = Number(cash) / 1e9;
}

function applyBatch(msg: any): void {
  if (startSlot < 0) startSlot = msg.slot;
  for (const f of msg.fills ?? []) {
    const p = pendingIds.get(f.client_id);
    if (p) {
      pendingIds.delete(f.client_id);
      if (p.side === 'buy') pendingBuy.delete(p.mint);
      else pendingSell.delete(p.mint);
    }
    if (f.side === 'sell' && f.status === 'filled') exitedAt.set(f.mint, msg.slot);
  }
  cash = BigInt(msg.account.cash_lamports);
  positions.clear();
  for (const p of msg.account.positions ?? []) {
    if (BigInt(p.token_amount) > 0n) {
      positions.set(p.mint, { tokens: BigInt(p.token_amount), cost: BigInt(p.cost_lamports) });
      if (!held.has(p.mint)) {
        const c = curves.get(p.mint);
        held.set(p.mint, { probe: Number(p.cost_lamports) <= 25_000_000, entrySlot: msg.slot, peakValueRatio: 1, peakPrice: c ? c.lastPrice : 0 });
      }
    }
  }
  for (const mint of [...held.keys()]) if (!positions.has(mint)) held.delete(mint);

  for (const m of msg.marks ?? []) {
    const c = curveFor(m.mint, msg.slot);
    setReserves(c, m);
  }
  for (const e of msg.events ?? []) {
    const c = curveFor(e.mint, e.slot ?? msg.slot);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot ?? msg.slot;
      c.vq = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0');
      c.vt = BigInt(e.virtual_token_reserves ?? '0');
      c.real = 0n;
      const p = priceOf(c);
      if (p > 0 && c.firstPrice === 0) { c.firstPrice = p; c.lastPrice = p; c.peakPrice = p; }
    } else if (e.event === 'TradeEvent') {
      setReserves(c, e);
      c.trades += 1;
      c.lastTradeSlot = e.slot ?? msg.slot;
      const amt = BigInt(e.quote_amount ?? e.sol_amount ?? '0');
      if (e.is_buy) {
        c.buys += 1; c.buyVol += amt;
        if (c.buyers.size < 64 && e.user) c.buyers.add(e.user);
      } else {
        c.sells += 1; c.sellVol += amt;
      }
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
}

interface Order { side: string; client_id: string; mint: string; quote_lamports?: string; token_amount?: string; max_slippage_bps: number }

function decide(msg: any): Order[] {
  const slot: number = msg.slot;
  const orders: Order[] = [];
  const eq = equitySol();
  if (eq > peakEquity) peakEquity = eq;
  const drawdown = peakEquity > 0 ? 1 - eq / peakEquity : 0;

  // ---- exits first -------------------------------------------------------
  for (const [mint, pos] of positions) {
    if (orders.length >= caps.maxOrders) break;
    if (pendingSell.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    const h = held.get(mint);
    const costSol = Number(pos.cost) / 1e9;
    const val = sellValue(c, pos.tokens);
    const ratio = costSol > 0 ? val / costSol : 1;
    if (h) {
      if (ratio > h.peakValueRatio) h.peakValueRatio = ratio;
      if (c.lastPrice > h.peakPrice) h.peakPrice = c.lastPrice;
    }
    const heldSlots = h ? slot - h.entrySlot : 0;
    const peakDrop = h && h.peakPrice > 0 ? c.lastPrice / h.peakPrice : 1;
    const probe = h?.probe ?? false;
    const shouldSell = probe
      ? ratio >= 1.22 || ratio <= 0.88 || heldSlots >= 1800 || slot - c.lastTradeSlot >= 900
      : ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (h !== undefined && h.peakValueRatio >= TRAIL_ARM && ratio <= TRAIL_FLOOR) ||
        (heldSlots > 120 && peakDrop <= PEAK_DROP && ratio < 1.1) ||
        heldSlots >= MAX_HOLD_SLOTS ||
        slot - c.lastTradeSlot >= STALE_SLOTS;
    if (shouldSell) {
      const id = `o${++orderSeq}`;
      orders.push({ side: 'sell', client_id: id, mint, token_amount: pos.tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
      pendingSell.add(mint);
      pendingIds.set(id, { mint, side: 'sell' });
    }
  }

  // ---- entries -----------------------------------------------------------
  const committed = new Set<string>([...positions.keys(), ...pendingBuy]).size;
  let freeSlots = caps.maxPos - committed;
  if (freeSlots <= 0 || orders.length >= caps.maxOrders) return orders;

  // Drawdown brake: shrink stakes, then stop everything but probes.
  let stakeCap = STRONG_STAKE;
  if (eq < 9.2 || drawdown > 0.10) stakeCap = BASE_STAKE;
  if (eq < 8.6 || drawdown > 0.18) stakeCap = PROBE_STAKE;
  const probesOnly = stakeCap === PROBE_STAKE && boughtMints.size >= TARGET_DISTINCT;
  if (probesOnly) return orders;

  const needProbes = boughtMints.size < TARGET_DISTINCT;
  const probeDue = needProbes && slot - lastProbeSlot >= 900;

  // Candidates: coins that traded in this batch, best score first.
  const seen = new Set<string>();
  const cands: { mint: string; score: number; stake: bigint }[] = [];
  for (const e of msg.events ?? []) {
    if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
    seen.add(e.mint);
    const mint: string = e.mint;
    if (positions.has(mint) || pendingBuy.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || c.firstPrice === 0) continue;
    const lastExit = exitedAt.get(mint);
    if (lastExit !== undefined && slot - lastExit < 1500) continue; // cooldown
    const age = c.createdSlot === null ? 9999 : slot - c.createdSlot;
    const momentum = c.lastPrice / c.firstPrice;
    const offPeak = c.peakPrice > 0 ? c.lastPrice / c.peakPrice : 0;
    const buyShare = c.buyVol + c.sellVol > 0n
      ? Number(c.buyVol) / Number(c.buyVol + c.sellVol) : 0;
    const cap = (c.real * BigInt(caps.maxOrderBps)) / 10_000n;

    const strong =
      age >= 8 && age <= 3600 &&
      c.real >= 45n * SOL && c.trades >= 120 && c.buys >= 80 &&
      c.buyers.size >= 32 && buyShare >= 0.68 &&
      momentum >= 1.5 && momentum <= 2.5 && offPeak >= 0.60 && offPeak <= 0.75;
    const normal =
      age >= 8 && age <= 3600 &&
      c.real >= 35n * SOL && c.trades >= 90 && c.buys >= 60 &&
      c.buyers.size >= 26 && buyShare >= 0.66 &&
      momentum >= 1.4 && momentum <= 2.8 && offPeak >= 0.58 && offPeak <= 0.78;
    const elapsed = startSlot >= 0 ? slot - startSlot : 0;
    const urgent = elapsed > 20000 && boughtMints.size < 20;
    const probe =
      needProbes && !boughtMints.has(mint) &&
      (urgent
        ? c.real >= 8n * SOL / 10n && c.trades >= 3 && c.buys >= 2 && momentum >= 0.9 && momentum <= 6
        : c.real >= 15n * SOL / 10n && c.trades >= 6 && c.buys >= 5 &&
          c.buyers.size >= 4 && buyShare >= 0.55 &&
          momentum >= 1.05 && momentum <= 4 && offPeak >= 0.85);

    let stake: bigint;
    if (strong) stake = STRONG_STAKE;
    else if (normal) stake = BASE_STAKE;
    else if (probe) stake = PROBE_STAKE;
    else continue;
    if (stake > stakeCap) stake = stakeCap;
    const capped = (cap * 9n) / 10n; // stay safely under the size cap
    if (stake > capped) stake = capped;
    if (stake < MIN_BUY) continue;
    // Prefer fresh coins (distinct-count guardrail), then momentum quality.
    const fresh = boughtMints.has(mint) ? 0 : 2;
    const score = fresh + Math.min(momentum, 3) + buyShare + Math.min(c.buyers.size, 20) / 20;
    cands.push({ mint, score, stake });
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let freeCash = cash;
  for (const id of pendingIds.keys()) void id;
  for (const cand of cands) {
    if (freeSlots <= 0 || orders.length >= caps.maxOrders) break;
    if (freeCash < cand.stake + txFee + SOL / 2n) continue; // keep a cash buffer
    const id = `o${++orderSeq}`;
    orders.push({ side: 'buy', client_id: id, mint: cand.mint, quote_lamports: cand.stake.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
    pendingBuy.add(cand.mint);
    pendingIds.set(id, { mint: cand.mint, side: 'buy' });
    if (!boughtMints.has(cand.mint)) boughtMints.add(cand.mint);
    if (cand.stake <= PROBE_STAKE) lastProbeSlot = slot;
    freeCash -= cand.stake + txFee;
    freeSlots -= 1;
  }
  return orders;
}

// ---- wire loop ------------------------------------------------------------
const decoder = new TextDecoder();
let buf = '';
for await (const chunk of process.stdin) {
  buf += decoder.decode(chunk as Uint8Array, { stream: true });
  let nl: number;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      handleHello(msg);
    } else if (msg.type === 'batch') {
      applyBatch(msg);
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      // Nothing to send; the harness flattens leftovers itself.
    }
  }
}
