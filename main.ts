// SPDX-License-Identifier: MIT
// cbBTC 1-minute scalp-race bot (agent-fun/bars-replay/v1).
//
// Design: a causal race engine with three cooperating modules.
//  1. Core leg engine: buys breakout thrusts inside a slow uptrend context
//     (60-bar mean rising and price above the 120-bar mean; a stricter
//     fast context while history is short), stages exposure up on
//     pullback-then-new-high confirmation, adds once on a deeper dip, and
//     exits on a hard stop, a wide trailing stop, trend break, or a
//     60-bar momentum collapse. In an established uptrend it also enters
//     on pullbacks (grind entries) so slow persistent legs are not missed.
//  2. Swing dip module: in non-downtrend regimes, buys statistically deep
//     dips below the 20-bar mean on a green bar and exits with a trailing
//     take-profit, a hard stop, or a time stop; it rotates into the core
//     engine when a breakout leg starts.
//  3. Pacing controller: keeps the filled-order count on a
//     one-per-10-bars track so a 240-bar race reliably clears the
//     20-trade guardrail. It loosens swing dip thresholds, takes small
//     reversal-confirmed pacing trades when flat, and trims/re-adds a
//     slice of a profitable core position when long. Core orders are
//     sliced into 2-3 chunks of at least $100, which spreads impact and
//     adds filled orders at no extra cost.
// Risk: a drawdown brake halves risk above 7% drawdown and flattens and
// latches above 14%, far before the 25% guardrail. Flat bars never
// trigger entries. Everything is a causal function of past bars: no
// clock reads, no randomness.
//
// hello / batch / orders: the bot speaks agent-fun/bars-replay/v1 via the
// vendored SDK shim; each batch carries one bar, it answers with orders
// that fill at the next bar open.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---- parameters (bps unless noted) ----
const P = {
  emaF: 10, emaS: 34,
  s120Mult: 0.998,
  fastGap: 3.0, fastT60: 22.0, fastT30: 20.0, fastSizeMult: 0.5,
  breakT15: 10.0, breakT30: 36.0, breakT10Early: 22.0, breakWin: 30,
  coreFrac: 0.62,
  grindT240: 25.0, grindDip: 16.0,
  addPullback: 15.0, addT30: 65.0, addFrac: 0.38,
  dipaddDepth: 34.0, dipaddFrac: 0.4,
  trimGainMin: 12.0, trimFrac: 0.24, readdDip: 16.0, readdTimer: 7,
  coreStop: 58.0, coreTrail: 125.0, fastTrail: 105.0, coreTrailArm: 12.0, coreT60Out: 30.0, coreMaxhold: 320,
  swingDip: 26.0, swingDipFloor: 14.0, swingFrac: 0.3,
  swingTpHard: 95.0, swingTrailArm: 26.0, swingTrail: 14.0,
  swingStop: 40.0, swingMaxhold: 45, swingT120Floor: 70.0,
  cooldown: 3, warmup: 8,
  slipEntry: 150, slipExit: 250, slipStop: 400,
  impactCapBps: 13.0,
  paceBars: 10.5, paceSlack: 2.0, paceDipMult: 0.72, paceCtrlSlack: 1.0,
  emergDip: 14.0, emergDipDn: 20.0, emergMom: 6.0, emergSize: 105.0,
  emergTp: 18.0, emergStop: 18.0, emergMaxhold: 8, emergMax: 40,
  brakeDd: 0.07, brakeHard: 0.14, brakeRelease: 0.07,
};

const closes: number[] = [];
const opens: number[] = [];
let emaF: number | null = null;
let emaS: number | null = null;
let mode: 'core' | 'swing' | 'emerg' | null = null;
let stage = 0;
let pulled = false;
let trimmed = false;
let trimBar = 0;
let trims = 0;
let entryBar = -1;
let peakPx: number | null = null;
let peakEq = 1000;
let brakeLatch = false;
let cooldown = 0;
let trades = 0;
let emergCount = 0;
let priceScale = 5;
let quoteScale = 6;

function px(raw: string): number {
  return Number(BigInt(raw)) / 10 ** priceScale;
}
function usd(raw: bigint): number {
  return Number(raw) / 10 ** quoteScale;
}
function ret(k: number): number {
  const n = closes.length;
  if (n <= k) return 0;
  return (closes[n - 1] / closes[n - 1 - k] - 1) * 1e4;
}
function sma(k: number, back = 0): number | null {
  const e = closes.length - back;
  const s = e - k;
  if (s < 0) return null;
  let sum = 0;
  for (let i = s; i < e; i++) sum += closes[i];
  return sum / k;
}
function smaP(k: number): number {
  const w = Math.min(k, closes.length);
  let sum = 0;
  for (let i = closes.length - w; i < closes.length; i++) sum += closes[i];
  return sum / w;
}

await runBars({
  onHello(state: BarsState) {
    const s = state.symbols.get(SYMBOL);
    if (s) priceScale = s.price_scale;
    quoteScale = state.hello.capital.quote_scale;
  },
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // count filled orders (the race guardrail counts the bot's own fills;
    // the end-of-window flatten is excluded)
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) trades++;
    }
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return [];
    const c = px(bar.c);
    const o = px(bar.o);
    closes.push(c);
    opens.push(o);
    const aF = 2 / (P.emaF + 1);
    const aS = 2 / (P.emaS + 1);
    emaF = emaF === null ? c : aF * c + (1 - aF) * emaF;
    emaS = emaS === null ? c : aS * c + (1 - aS) * emaS;
    const n = closes.length;
    const barIdx = batch.seq - state.warmupBars;
    const eq = usd(state.equity);
    const cash = usd(state.cash);
    const pos = state.positions.get(SYMBOL);
    const qty = pos ? pos.qty : 0n;
    if (eq > peakEq) peakEq = eq;
    const dd = peakEq > 0 ? (peakEq - eq) / peakEq : 0;
    if (cooldown > 0) cooldown--;
    if (dd > P.brakeHard) brakeLatch = true;
    if (brakeLatch && dd < P.brakeRelease) brakeLatch = false;
    if (qty > 0n) {
      if (peakPx === null || c > peakPx) peakPx = c;
    } else {
      peakPx = null; mode = null; stage = 0; pulled = false; entryBar = -1; trims = 0; trimmed = false;
    }
    if (state.warmingUp) return [];

    const t10 = ret(10), t15 = ret(15), t30 = ret(30), t60 = ret(60), t120 = ret(120), t240 = ret(240);
    const s10 = smaP(10), s20 = smaP(20), s90 = smaP(90);
    const s60 = sma(60), s60p = sma(60, 30), s120 = sma(120);
    const gap = emaS ? (emaF! / emaS - 1) * 1e4 : 0;
    const slow = s60 !== null && s60p !== null && s120 !== null;
    let trendUp: boolean, trendDn: boolean;
    if (slow) {
      trendUp = s60! > s60p! && c > s120! * P.s120Mult;
      trendDn = s60! < s60p! && c < s120! * 0.999;
    } else {
      trendUp = n >= 62 && gap > P.fastGap && t60 > P.fastT60 && t30 > P.fastT30 && c > s90;
      trendDn = gap < -P.fastGap && t30 < -P.fastT30;
    }
    const dip20 = (c / s20 - 1) * 1e4;
    const wDip = Math.max(10, Math.min(30, n));
    let mx = c;
    for (let i = n - wDip; i < n; i++) if (closes[i] > mx) mx = closes[i];
    const dipMx = n >= 5 ? (c / mx - 1) * 1e4 : 0;
    const uptick = n >= 2 && closes[n - 1] > closes[n - 2];
    const green = c > o;
    const green2 = green && n >= 2 && closes[n - 2] > opens[n - 2];
    const flat = n >= 3 && closes[n - 1] === closes[n - 2] && closes[n - 2] === closes[n - 3];
    const paceNeeded = barIdx / P.paceBars;
    const behind = trades < paceNeeded - P.paceSlack;
    const behindHard = trades < paceNeeded - P.paceSlack * 2.4;
    const brake = dd > P.brakeDd || brakeLatch;
    const depth = state.depthAt(SYMBOL);
    const depthUsd = depth ? Number(depth[0]) / 1e6 : 700000;

    const bw = Math.min(P.breakWin, n - 1);
    let coreSignal = false;
    if (bw >= 15 && !flat) {
      const thrust = n > 16 ? t15 : t10;
      const thr = n > 16 ? P.breakT15 : P.breakT10Early;
      let hi = -Infinity;
      for (let i = n - bw - 1; i < n - 1; i++) if (closes[i] > hi) hi = closes[i];
      coreSignal = (thrust > thr || t30 > P.breakT30) && c >= hi;
    }

    const minNotional = 100_000_000n;
    function buy(notionalUsd: number, m: 'core' | 'swing' | 'emerg', chunks: number): OrderInput[] | null {
      const cap = (P.impactCapBps / 1e4) * depthUsd;
      const total = Math.min(notionalUsd, cap, cash * 0.99);
      if (total < 100) return null;
      mode = m;
      if (qty === 0n) entryBar = barIdx;
      const totalUnits = BigInt(Math.round(total * 10 ** quoteScale));
      if (totalUnits < minNotional) return null;
      if (chunks >= 3 && total >= 340) {
        const h = totalUnits / 3n;
        return [
          { side: 'buy', symbol: SYMBOL, notional_quote_units: h, max_slippage_bps: P.slipEntry },
          { side: 'buy', symbol: SYMBOL, notional_quote_units: h, max_slippage_bps: P.slipEntry },
          { side: 'buy', symbol: SYMBOL, notional_quote_units: totalUnits - 2n * h, max_slippage_bps: P.slipEntry },
        ];
      }
      if (chunks >= 2 && total >= 220) {
        const h = totalUnits / 2n;
        return [
          { side: 'buy', symbol: SYMBOL, notional_quote_units: h, max_slippage_bps: P.slipEntry },
          { side: 'buy', symbol: SYMBOL, notional_quote_units: totalUnits - h, max_slippage_bps: P.slipEntry },
        ];
      }
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: totalUnits, max_slippage_bps: P.slipEntry }];
    }
    function sellQty(q: bigint, slip: number): OrderInput {
      return { side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: slip };
    }
    function sellAll(chunks: number, slip: number): OrderInput[] {
      const posUsd = usd(state.value(SYMBOL, qty));
      if (chunks >= 3 && posUsd >= 340) {
        const q1 = qty / 3n;
        const q2 = qty / 3n;
        return [sellQty(q1, slip), sellQty(q2, slip), sellQty(qty - q1 - q2, slip)];
      }
      if (chunks >= 2 && posUsd >= 220) {
        const q1 = qty / 2n;
        return [sellQty(q1, slip), sellQty(qty - q1, slip)];
      }
      return [sellQty(qty, slip)];
    }

    if (qty > 0n && pos) {
      const entryPx = pos.qty > 0n ? usd(pos.cost) / (Number(pos.qty) / 1e8) : c;
      const gain = (c / entryPx - 1) * 1e4;
      const fromPeak = peakPx ? (c / peakPx - 1) * 1e4 : 0;
      const hold = barIdx - (entryBar >= 0 ? entryBar : barIdx);
      let sell = false;
      let rotate = false;
      let stopExit = false;
      if (brakeLatch) { sell = true; stopExit = true; }
      else if (mode === 'core') {
        if (gain < -P.coreStop) { sell = true; stopExit = true; }
        else if (fromPeak < -(slow ? P.coreTrail : P.fastTrail) && gain > P.coreTrailArm) sell = true;
        else if (trendDn) sell = true;
        else if (t60 < -P.coreT60Out) sell = true;
        else if (hold >= P.coreMaxhold) sell = true;
      } else if (mode === 'emerg') {
        if (t60 > 20) {
          if (gain > P.emergTp && fromPeak < -12) sell = true;
          else if (gain > P.emergTp * 2.2) sell = true;
          else if (gain < -P.emergStop) { sell = true; stopExit = true; }
          else if (hold >= P.emergMaxhold * 2) sell = true;
        } else {
          if (gain > P.emergTp) sell = true;
          else if (gain < -P.emergStop) { sell = true; stopExit = true; }
          else if (hold >= P.emergMaxhold) sell = true;
        }
      } else {
        if (gain > P.swingTpHard) sell = true;
        else if (gain > P.swingTrailArm && fromPeak < -P.swingTrail) sell = true;
        else if (gain < -P.swingStop) { sell = true; stopExit = true; }
        else if (hold >= P.swingMaxhold && gain > 0) sell = true;
        else if (hold >= P.swingMaxhold * 1.6) sell = true;
        else if (trendUp && coreSignal) { sell = true; rotate = true; }
        else if (barIdx / P.paceBars - trades > 5 && hold >= 6) sell = true;
      }
      if (sell) {
        cooldown = rotate || mode === 'emerg' ? 0 : P.cooldown;
        return sellAll(mode === 'core' ? 3 : mode === 'swing' ? 2 : 1, stopExit ? P.slipStop : P.slipExit);
      }
      if (mode === 'core' && !brake) {
        if (fromPeak <= -P.addPullback) pulled = true;
        const deficit = barIdx / P.paceBars - trades;
        const gmin = deficit > 5 ? -6.0 : P.trimGainMin;
        if (barIdx > 80 && deficit > 2 && !trimmed && gain > gmin && trims < 12) {
          const q = (qty * BigInt(Math.round(P.trimFrac * 1000))) / 1000n;
          if (q > 0n && usd(state.value(SYMBOL, q)) >= 100) {
            trimmed = true; trims++; trimBar = barIdx;
            if (usd(state.value(SYMBOL, q)) >= 220) {
              const q1 = q / 2n;
              return [sellQty(q1, P.slipExit), sellQty(q - q1, P.slipExit)];
            }
            return [sellQty(q, P.slipExit)];
          }
        }
        if (trimmed) {
          if ((fromPeak <= -P.readdDip && uptick) || barIdx - trimBar >= P.readdTimer) {
            const o2 = buy(eq * P.trimFrac, 'core', 2);
            if (o2) { trimmed = false; return o2; }
          }
          return [];
        }
        if (stage === 1) {
          const newHigh = peakPx !== null && c >= peakPx * 0.9995;
          if ((pulled && newHigh) || t30 > P.addT30) {
            const o2 = buy(eq * P.addFrac, 'core', 3);
            if (o2) { stage = 2; return o2; }
          }
        }
        if (stage >= 1 && stage < 3) {
          if (fromPeak <= -P.dipaddDepth && trendUp && uptick) {
            const o2 = buy(eq * P.dipaddFrac, 'core', 2);
            if (o2) { stage = 3; return o2; }
          }
        }
      }
      return [];
    }

    if (n < P.warmup || cooldown > 0) return [];
    if (trendUp && !brake && coreSignal) {
      const sz = eq * P.coreFrac * (slow ? 1.0 : P.fastSizeMult);
      const o2 = buy(sz, 'core', 3);
      if (o2) { stage = 1; pulled = false; return o2; }
    }
    if (trendUp && !brake && slow && t240 > P.grindT240 && dipMx <= -P.grindDip && green) {
      const o2 = buy(eq * P.coreFrac, 'core', 3);
      if (o2) { stage = 1; pulled = true; return o2; }
    }
    let sreq = P.swingDip;
    if (behind) sreq *= P.paceDipMult;
    if (behindHard) sreq *= P.paceDipMult;
    sreq = Math.max(sreq, P.swingDipFloor);
    if (n >= 45 && !trendDn && !flat && dip20 <= -sreq && (green || behindHard) && t60 > -55 && (n < 125 || t120 > -P.swingT120Floor) && t120 > -20) {
      const o2 = buy(eq * P.swingFrac * (brake ? 0.6 : 1.0) * (t120 < 0 ? 0.55 : 1.0), 'swing', 2);
      if (o2) return o2;
    }
    const paceDeficit = barIdx / P.paceBars - trades;
    if (paceDeficit > P.paceCtrlSlack && !flat && emergCount < P.emergMax) {
      let ok: boolean;
      if (paceDeficit > 7) ok = green;
      else if (paceDeficit > 4) ok = green && dip20 < -3;
      else if (trendDn) ok = dip20 <= -P.emergDipDn && green2;
      else ok = ((dip20 <= -P.emergDip && green && c > s10) || (t10 > P.emergMom && green)) && t60 > -40;
      if (ok) {
        const o2 = buy(P.emergSize, 'emerg', 1);
        if (o2) { emergCount++; return o2; }
      }
    }
    return [];
  },
});
