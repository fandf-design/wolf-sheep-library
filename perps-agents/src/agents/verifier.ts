/**
 * VERIFIER — independent stress test of each analyst candidate.
 *
 * Stateless: no memory of previous approvals; every candidate is evaluated fresh against data
 * the verifier fetches itself. It uses only the analyst's PLAN (side, entry, stop, target,
 * leverage, qty) as inputs and re-derives every number from scratch:
 *   1. stop on the correct side of entry
 *   2. liquidation price, notional, margin, entry/exit fees, RR after fees — each must match
 *      the analyst within 1% or the candidate is rejected with the specific mismatch
 *   3. 3-sigma wick buffer re-checked on fresh volatility
 *   4. staleness: flag age, price still inside the entry zone, last hour of price action
 *   5. stop beyond recent swing structure, not an arbitrary distance
 *   6. open interest and funding not moving against the position
 *   7. order-book impact: if the order would move price > 0.5%, downsize or kill
 * Output: APPROVE, MODIFY or REJECT with a one-sentence reason.
 */
import type { Config } from '../config.ts';
import { recentProtectiveSwing } from '../math/levels.ts';
import { impactPct, maxQtyWithinImpact } from '../math/orderbook.ts';
import { fee, fundingPerInterval, liquidationPrice, rrAfterFees, sideSign, stopOnCorrectSide } from '../math/perp.ts';
import { relDiff, roundDown, wickSigmaPct } from '../math/stats.ts';
import type { Candidate, MarketData, SymbolInfo, Verdict } from '../types.ts';

interface Recomputed {
  liqPrice: number;
  notional: number;
  initialMargin: number;
  feeEntry: number;
  feeExitTarget: number;
  feeExitStop: number;
  rr: number;
}

export function recompute(c: Pick<Candidate, 'direction' | 'qty' | 'entry' | 'stop' | 'target' | 'leverage'>, info: SymbolInfo, feeRate: number): Recomputed {
  const notional = c.qty * c.entry;
  return {
    liqPrice: liquidationPrice({ side: c.direction, qty: c.qty, entry: c.entry, leverage: c.leverage, brackets: info.brackets }),
    notional,
    initialMargin: notional / c.leverage,
    feeEntry: fee(c.qty, c.entry, feeRate),
    feeExitTarget: fee(c.qty, c.target, feeRate),
    feeExitStop: fee(c.qty, c.stop, feeRate),
    rr: rrAfterFees({ qty: c.qty, entry: c.entry, stop: c.stop, target: c.target, feeRate }),
  };
}

export function compareWithAnalyst(c: Candidate, r: Recomputed, tol: number): string[] {
  const pairs: [string, number, number][] = [
    ['liqPrice', c.liqPrice, r.liqPrice],
    ['notional', c.notional, r.notional],
    ['initialMargin', c.initialMargin, r.initialMargin],
    ['fees.entry', c.fees.entry, r.feeEntry],
    ['fees.exitAtTarget', c.fees.exitAtTarget, r.feeExitTarget],
    ['fees.exitAtStop', c.fees.exitAtStop, r.feeExitStop],
    ['rrAfterFees', c.rrAfterFees, r.rr],
  ];
  const out: string[] = [];
  for (const [name, a, v] of pairs) {
    const d = relDiff(a, v);
    if (!(d <= tol)) out.push(`${name} analyst ${fmt(a)} vs verifier ${fmt(v)} (Δ${(d * 100).toFixed(2)}%)`);
  }
  return out;
}

export class Verifier {
  private readonly data: MarketData;
  private readonly cfg: Config;
  private readonly now: () => number;

  constructor(data: MarketData, cfg: Config, now: () => number = Date.now) {
    this.data = data;
    this.cfg = cfg;
    this.now = now;
  }

  async verify(c: Candidate): Promise<Verdict> {
    const v = this.cfg.verifier;
    const a = this.cfg.analyst;
    const reject = (reason: string, mismatches?: string[]): Verdict => ({ decision: 'REJECT', reason, mismatches });
    const side = c.direction;
    const s = sideSign(side);

    // 1. Stop side (cheap, no data needed)
    if (!stopOnCorrectSide(side, c.entry, c.stop, c.target)) {
      return reject(`Stop ${c.stop} / target ${c.target} are on the wrong side of entry ${c.entry} for a ${side}.`);
    }

    // Fresh, independent data
    const [info, mark, k15, k1m, book, oiHist, fundHist] = await Promise.all([
      this.data.symbolInfo(c.symbol),
      this.data.mark(c.symbol),
      this.data.klines(c.symbol, '15m', Math.max(a.sigmaLookbackBars + 2, a.swingLookbackBars + 2)),
      this.data.klines(c.symbol, '1m', 60),
      this.data.depth(c.symbol, v.depthLimit),
      this.data.openInterestHist(c.symbol, '5m', 4),
      this.data.fundingHistory(c.symbol, 3),
    ]);
    const k15c = k15.filter((k) => k.closed);

    // 2. Re-derive the math
    const r = recompute(c, info, this.cfg.takerFee);
    const mismatches = compareWithAnalyst(c, r, v.tolerance);
    if (mismatches.length) return reject(`Math mismatch: ${mismatches[0]}${mismatches.length > 1 ? ` (+${mismatches.length - 1} more)` : ''}.`, mismatches);
    if (r.rr < a.minRR) return reject(`Re-derived RR after fees ${r.rr.toFixed(2)} is below ${a.minRR}.`);

    // 3. Wick buffer on fresh volatility
    const liqDist = Math.abs(c.entry - r.liqPrice) / c.entry;
    const wick = wickSigmaPct(k15c, a.sigmaLookbackBars, a.wickSigmas, a.wickHorizonBars);
    if (!(wick <= (1 - a.minBufferAfterWick) * liqDist)) {
      return reject(`Fresh 3σ wick ${(wick * 100).toFixed(2)}% leaves under ${a.minBufferAfterWick * 100}% buffer to liquidation ${(liqDist * 100).toFixed(2)}% away.`);
    }

    // 4. Staleness
    const t = this.now();
    if (t - c.flag.timestamp > v.maxFlagAgeMs) {
      return reject(`Flag is ${Math.round((t - c.flag.timestamp) / 60_000)} min old, past the ${v.maxFlagAgeMs / 60_000} min freshness limit.`);
    }
    const px = mark.markPrice;
    if (px < c.entryZone[0] || px > c.entryZone[1]) {
      return reject(`Mark ${px} has left the entry zone [${c.entryZone[0]}, ${c.entryZone[1]}], so the signal is stale.`);
    }
    const sinceFlag = k1m.filter((k) => k.closeTime >= c.flag.timestamp);
    const hourHigh = Math.max(...k1m.map((k) => k.high));
    const hourLow = Math.min(...k1m.map((k) => k.low));
    if (sinceFlag.length) {
      const hi = Math.max(...sinceFlag.map((k) => k.high));
      const lo = Math.min(...sinceFlag.map((k) => k.low));
      if (side === 'LONG' ? hi >= c.target : lo <= c.target) return reject(`Price already traded the target ${c.target} since the flag, so the move is spent.`);
      if (side === 'LONG' ? lo <= c.stop : hi >= c.stop) return reject(`Price already traded through the stop ${c.stop} since the flag.`);
      if (c.flag.trigger === 'LEVEL_BREAK') {
        const lvl = Number(c.flag.raw.level);
        const failed = sinceFlag.some((k) => k.closed && (side === 'LONG' ? k.close < lvl : k.close > lvl));
        if (failed) return reject(`Price closed back ${side === 'LONG' ? 'below' : 'above'} the broken level ${lvl} within the last hour, so the break failed.`);
      }
    }

    // 5. Stop beyond swing structure
    const swing = recentProtectiveSwing(k15c.slice(-a.swingLookbackBars), a.swingStrength, side, c.entry);
    if (!swing) return reject(`No recent swing ${side === 'LONG' ? 'low' : 'high'} exists to anchor the stop, so it is an arbitrary distance.`);
    if (side === 'LONG' ? !(c.stop < swing.price) : !(c.stop > swing.price)) {
      return reject(`Stop ${c.stop} sits inside recent swing ${side === 'LONG' ? 'low' : 'high'} ${swing.price} instead of beyond it.`);
    }
    const hourExtreme = side === 'LONG' ? hourLow : hourHigh;
    if (side === 'LONG' ? c.stop >= hourExtreme : c.stop <= hourExtreme) {
      return reject(`Stop ${c.stop} is inside the last hour's ${side === 'LONG' ? 'low' : 'high'} of ${hourExtreme}.`);
    }

    // 6. OI and funding direction
    if (oiHist.length >= 2) {
      const o0 = oiHist[0];
      const o1 = oiHist[oiHist.length - 1];
      const oiChg = o1.oi / o0.oi - 1;
      const pxChg = (px - o0.price) / o0.price;
      if (oiChg > v.oiAgainstOiRisePct && s * pxChg < -v.oiAgainstPriceMovePct) {
        return reject(`Open interest rose ${(oiChg * 100).toFixed(2)}% while price moved ${(pxChg * 100).toFixed(2)}% against the ${side}, so new positioning is on the other side.`);
      }
    }
    const pays = fundingPerInterval(side, 1, mark.fundingRate) > 0;
    if (pays && fundHist.length >= 2) {
      const series = [...fundHist.map((f) => f.rate), mark.fundingRate].map((x) => s * x);
      const rising = series.every((x, i) => i === 0 || x > series[i - 1]);
      if (rising) return reject(`Funding has risen against the ${side} for ${series.length} consecutive readings and the position would pay it.`);
    }

    // 7. Liquidity
    const impact = impactPct(book, side, c.qty);
    if (impact > v.maxImpactPct) {
      const maxQ = roundDown(maxQtyWithinImpact(book, side, v.maxImpactPct), info.stepSize);
      if (maxQ < info.minQty || maxQ * c.entry < info.minNotional || maxQ < v.minDownsizeFraction * c.qty) {
        return reject(`Book too thin: size ${c.qty} would move price ${fmtPct(impact)} and the size that fits under ${fmtPct(v.maxImpactPct)} is too small to trade.`);
      }
      const resized = { ...c, qty: maxQ };
      const rr = recompute(resized, info, this.cfg.takerFee);
      const modified: Candidate = {
        ...resized,
        notional: rr.notional,
        initialMargin: rr.initialMargin,
        sizePctOfAvailable: (rr.initialMargin / c.availableMargin) * 100,
        liqPrice: rr.liqPrice,
        liqDistancePct: (Math.abs(c.entry - rr.liqPrice) / c.entry) * 100,
        fees: { entry: rr.feeEntry, exitAtTarget: rr.feeExitTarget, exitAtStop: rr.feeExitStop },
        rrAfterFees: rr.rr,
      };
      if (rr.rr < a.minRR) return reject(`Downsized to ${maxQ} for liquidity, RR after fees falls to ${rr.rr.toFixed(2)}.`);
      return {
        decision: 'MODIFY',
        reason: `Downsized ${c.qty} → ${maxQ} because the original size would move price ${fmtPct(impact)} through a thin book.`,
        candidate: modified,
      };
    }

    return {
      decision: 'APPROVE',
      reason: `Numbers re-derived within ${v.tolerance * 100}%, stop beyond swing ${swing.price}, signal fresh, and the book absorbs the size at ${fmtPct(impact)} impact.`,
      candidate: c,
    };
  }
}

function fmt(x: number): string {
  return Math.abs(x) >= 1 ? x.toFixed(4) : x.toPrecision(5);
}

function fmtPct(x: number): string {
  return Number.isFinite(x) ? `${(x * 100).toFixed(2)}%` : 'beyond the visible book';
}
