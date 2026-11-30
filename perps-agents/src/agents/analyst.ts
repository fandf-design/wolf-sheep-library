/**
 * ANALYST — turns scout flags into trade candidates.
 *
 * Sizes as a percentage of AVAILABLE margin (never total equity), choosing the lowest leverage
 * that fits the margin cap, and only leverage at which a 3-sigma adverse wick still leaves
 * ≥30% of the entry→liquidation distance. Specifies direction, entry zone, stop, target.
 * Rejects anything under 1.5:1 reward:risk after fees. Notes funding and whether holding past
 * the next settlement costs or earns. If the math doesn't work: one line, move on.
 */
import type { Config } from '../config.ts';
import type { MarketStore, SymbolState } from '../market/store.ts';
import { keyLevels, nearestLevelBeyond, recentProtectiveSwing } from '../math/levels.ts';
import { fee, fundingPerInterval, liquidationPrice, maxLeverageFor, rrAfterFees, stopOnCorrectSide } from '../math/perp.ts';
import { atr, roundDown, roundToStep, wickSigmaPct } from '../math/stats.ts';
import type { AnalystResult, Candidate, Flag, Side } from '../types.ts';

export function directionFor(flag: Flag, markPrice: number): Side {
  const r = flag.raw;
  switch (flag.trigger) {
    case 'OI_SURGE': // positioning is piling in the direction price moved
      return Number(r.priceChangePct) >= 0 ? 'LONG' : 'SHORT';
    case 'LIQ_CLUSTER': // price tends to be drawn toward resting liquidation liquidity
      return Number(r.clusterPrice) > markPrice ? 'LONG' : 'SHORT';
    case 'FUNDING_EXTREME': // fade the crowded side and collect funding
      return Number(r.fundingRate) > 0 ? 'SHORT' : 'LONG';
    case 'LEVEL_BREAK':
      return r.direction === 'UP' ? 'LONG' : 'SHORT';
  }
}

export class Analyst {
  private readonly store: MarketStore;
  private readonly cfg: Config;
  private readonly availableMargin: () => number | null;
  private readonly now: () => number;

  constructor(store: MarketStore, cfg: Config, availableMargin: () => number | null, now: () => number = Date.now) {
    this.store = store;
    this.cfg = cfg;
    this.availableMargin = availableMargin;
    this.now = now;
  }

  analyze(flag: Flag): AnalystResult {
    const no = (why: string): AnalystResult => ({ ok: false, line: `${flag.symbol} ${flag.trigger}: ${why}` });
    const a = this.cfg.analyst;
    const s: SymbolState = this.store.get(flag.symbol);
    const info = s.info;
    if (!info || !s.mark) return no('no symbol info or mark price yet — skipped.');
    const k15 = this.store.closed15m(flag.symbol);
    if (k15.length < Math.max(a.sigmaLookbackBars + 1, a.swingLookbackBars)) return no('not enough 15m history — skipped.');
    const avail = this.availableMargin();
    if (!avail || avail <= 0) return no('no available margin — skipped.');

    const entry = s.mark.markPrice;
    const side = directionFor(flag, entry);
    const atr15 = atr(k15, 14);
    if (!(atr15 > 0)) return no('ATR unavailable — skipped.');

    // Entry zone
    const half = a.entryZoneAtr * atr15;
    let zone: [number, number] = [entry - half, entry + half];
    if (flag.trigger === 'LEVEL_BREAK') {
      const lvl = Number(flag.raw.level);
      zone = side === 'LONG' ? [Math.min(lvl, entry - half), entry + half] : [entry - half, Math.max(lvl, entry + half)];
    }
    zone = [roundToStep(zone[0], info.tickSize), roundToStep(zone[1], info.tickSize)];

    // Stop beyond swing structure
    const swing = recentProtectiveSwing(k15.slice(-a.swingLookbackBars), a.swingStrength, side, entry);
    if (!swing) return no(`no ${side === 'LONG' ? 'swing low below' : 'swing high above'} entry in the last ${a.swingLookbackBars} bars to anchor a stop — rejected.`);
    const rawStop = side === 'LONG' ? swing.price - a.stopBufferAtr * atr15 : swing.price + a.stopBufferAtr * atr15;
    const stop = roundToStep(rawStop, info.tickSize);

    // Target
    let target: number;
    if (flag.trigger === 'LIQ_CLUSTER') {
      target = Number(flag.raw.clusterPrice);
    } else {
      const lvl = nearestLevelBeyond(keyLevels(s.k1h, this.cfg.scout.levelPivotStrength), entry, side === 'LONG' ? 'UP' : 'DOWN', a.minTargetAtr * atr15);
      target = lvl ? lvl.price : side === 'LONG' ? entry + a.fallbackTargetAtr * atr15 : entry - a.fallbackTargetAtr * atr15;
    }
    target = roundToStep(target, info.tickSize);
    if (!stopOnCorrectSide(side, entry, stop, target)) return no(`stop ${stop} / target ${target} inconsistent with ${side} entry ${entry} — rejected.`);

    // Sizing
    const feeRate = this.cfg.takerFee;
    const wick = wickSigmaPct(k15, a.sigmaLookbackBars, a.wickSigmas, a.wickHorizonBars);
    if (!(wick > 0)) return no('volatility unavailable — skipped.');
    const stopPct = Math.abs(entry - stop) / entry;
    const riskBudget = avail * a.riskPerTradePct;
    const marginCap = avail * a.maxPositionMarginPct;
    const qtyRisk = riskBudget / (Math.abs(entry - stop) + feeRate * (entry + stop));
    const maxLev = Math.min(a.maxLeverage, maxLeverageFor(info.brackets, qtyRisk * entry));
    // Lowest leverage that lets the full risk-sized position fit under the margin cap.
    const startLev = Math.min(maxLev, Math.max(1, Math.ceil((qtyRisk * entry) / marginCap)));

    let chosen: { lev: number; qty: number; liq: number; d: number } | null = null;
    for (let lev = startLev; lev >= 1; lev--) {
      const qty = roundDown(Math.min(qtyRisk, (marginCap * lev) / entry), info.stepSize);
      if (qty < info.minQty || qty * entry < info.minNotional) break;
      if (lev > maxLeverageFor(info.brackets, qty * entry)) continue;
      const liq = liquidationPrice({ side, qty, entry, leverage: lev, brackets: info.brackets });
      const d = Math.abs(entry - liq) / entry;
      const usable = (1 - a.minBufferAfterWick) * d;
      if (wick <= usable && stopPct <= usable) {
        chosen = { lev, qty, liq, d };
        break;
      }
    }
    if (!chosen) {
      return no(`3σ wick ${(wick * 100).toFixed(2)}% / stop ${(stopPct * 100).toFixed(2)}% can't keep a 30% liquidation buffer at a size above exchange minimums — rejected.`);
    }

    const { lev, qty, liq, d } = chosen;
    const notional = qty * entry;
    const im = notional / lev;
    const rr = rrAfterFees({ qty, entry, stop, target, feeRate });
    if (rr < a.minRR) return no(`RR after fees ${rr.toFixed(2)} < ${a.minRR} — rejected.`);

    const fundingAmt = fundingPerInterval(side, notional, s.mark.fundingRate);
    const candidate: Candidate = {
      id: `cand-${flag.id}`,
      flag,
      symbol: flag.symbol,
      direction: side,
      entry,
      entryZone: zone,
      stop,
      target,
      leverage: lev,
      qty,
      notional,
      initialMargin: im,
      availableMargin: avail,
      sizePctOfAvailable: (im / avail) * 100,
      liqPrice: liq,
      liqDistancePct: d * 100,
      wick3SigmaPct: wick * 100,
      bufferAfterWickPct: ((d - wick) / d) * 100,
      fees: { entry: fee(qty, entry, feeRate), exitAtTarget: fee(qty, target, feeRate), exitAtStop: fee(qty, stop, feeRate) },
      rrAfterFees: rr,
      funding: {
        rate: s.mark.fundingRate,
        nextFundingTime: s.mark.nextFundingTime,
        intervalHours: info.fundingIntervalHours,
        holdingPastNext: fundingAmt > 0 ? 'COSTS' : fundingAmt < 0 ? 'EARNS' : 'NEUTRAL',
        amountPerInterval: fundingAmt,
      },
      thesis: { direction: side, trigger: flag.trigger, note: thesisNote(flag, side) },
      createdAt: this.now(),
    };
    return { ok: true, candidate };
  }
}

function thesisNote(flag: Flag, side: Side): string {
  switch (flag.trigger) {
    case 'OI_SURGE':
      return `${side} with OI surge momentum`;
    case 'LIQ_CLUSTER':
      return `${side} toward liquidation cluster at ${flag.raw.clusterPrice}`;
    case 'FUNDING_EXTREME':
      return `${side} fading extreme funding`;
    case 'LEVEL_BREAK':
      return `${side} on ${flag.raw.levelSource} break at ${flag.raw.level}`;
  }
}
