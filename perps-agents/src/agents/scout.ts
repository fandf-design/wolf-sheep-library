/**
 * SCOUT — detection only.
 *
 * Monitors assigned symbols and emits a structured flag when one of four triggers fires:
 *   OI_SURGE         open interest up > 15% within 15 minutes
 *   LIQ_CLUSTER      an (estimated) liquidation cluster within 2% of price
 *   FUNDING_EXTREME  funding moves into the pair's own top or bottom decile
 *   LEVEL_BREAK      a closed 15m bar breaks a key level on elevated volume
 * Each flag carries symbol, trigger, timestamp and raw numbers. Never recommends, never opines.
 * If nothing qualifies, it emits nothing — silence is a valid response.
 */
import type { Config } from '../config.ts';
import type { MarketStore } from '../market/store.ts';
import type { Cluster, LiquidationHeatmap } from '../math/heatmap.ts';
import { keyLevels, type KeyLevel } from '../math/levels.ts';
import { mean, quantile } from '../math/stats.ts';
import type { Flag, FundingPoint, Kline, OiSample, Trigger } from '../types.ts';

type ScoutCfg = Config['scout'];
type Raw = Flag['raw'];

// ------------------------------------------------------------------ pure detectors

export function detectOiSurge(series: OiSample[], now: number, cfg: ScoutCfg): Raw | null {
  if (series.length < 2) return null;
  const cur = series[series.length - 1];
  const targetT = cur.time - cfg.oiWindowMs;
  // Latest sample at or before the start of the window; require it to be close to the window start.
  let past: OiSample | undefined;
  for (let i = series.length - 2; i >= 0; i--) {
    if (series[i].time <= targetT) {
      past = series[i];
      break;
    }
  }
  if (!past || targetT - past.time > cfg.oiWindowMs / 3 || past.oi <= 0) return null;
  if (now - cur.time > 5 * 60_000) return null; // stale sample
  const change = cur.oi / past.oi - 1;
  if (change <= cfg.oiSurgePct) return null;
  return {
    oiNow: cur.oi,
    oiWindowStart: past.oi,
    oiChangePct: round(change * 100, 3),
    windowMinutes: round((cur.time - past.time) / 60_000, 2),
    priceNow: cur.price,
    priceWindowStart: past.price,
    priceChangePct: round((cur.price / past.price - 1) * 100, 3),
  };
}

export type FundingZone = 'LOW' | 'MID' | 'HIGH';

export function fundingZone(rate: number, history: FundingPoint[], cfg: ScoutCfg): { zone: FundingZone; p10: number; p90: number } | null {
  if (history.length < cfg.fundingMinHistory) return null;
  const rates = history.map((h) => h.rate);
  const p10 = quantile(rates, cfg.fundingDecileLow);
  const p90 = quantile(rates, cfg.fundingDecileHigh);
  const zone: FundingZone = rate > p90 ? 'HIGH' : rate < p10 ? 'LOW' : 'MID';
  return { zone, p10, p90 };
}

/** Evaluate the just-closed bar (last element of `closed15m`) against key levels. */
export function detectLevelBreak(closed15m: Kline[], levels: KeyLevel[], cfg: ScoutCfg): Raw | null {
  const n = closed15m.length;
  if (n < cfg.levelVolumeSmaBars + 2 || levels.length === 0) return null;
  const k = closed15m[n - 1];
  const prev = closed15m[n - 2];
  const avgVol = mean(closed15m.slice(n - 1 - cfg.levelVolumeSmaBars, n - 1).map((b) => b.volume));
  if (!(avgVol > 0) || k.volume < cfg.levelVolumeMultiple * avgVol) return null;

  const up = levels.filter((l) => prev.close <= l.price && k.close > l.price).sort((a, b) => b.price - a.price);
  const down = levels.filter((l) => prev.close >= l.price && k.close < l.price).sort((a, b) => a.price - b.price);
  const hit = up[0] ?? down[0];
  if (!hit) return null;
  return {
    direction: up[0] ? 'UP' : 'DOWN',
    level: hit.price,
    levelSource: hit.source,
    close: k.close,
    prevClose: prev.close,
    barOpenTime: k.openTime,
    volume: k.volume,
    avgVolume: round(avgVol, 6),
    volumeMultiple: round(k.volume / avgVol, 3),
  };
}

export function detectLiqClusters(heatmap: LiquidationHeatmap, mark: number, oiNotional: number, cfg: ScoutCfg): Cluster[] {
  if (!(oiNotional > 0)) return [];
  return heatmap.clusters(mark, cfg.liqClusterWithinPct, cfg.liqClusterBandPct, cfg.liqClusterMinShareOfOi * oiNotional);
}

// ------------------------------------------------------------------ stateful scout

export class Scout {
  private readonly store: MarketStore;
  private readonly cfg: ScoutCfg;
  private readonly emit: (f: Flag) => void;
  private readonly now: () => number;
  private readonly cooldowns = new Map<string, number>();
  private readonly zones = new Map<string, FundingZone>();

  constructor(store: MarketStore, cfg: ScoutCfg, emit: (f: Flag) => void, now: () => number = Date.now) {
    this.store = store;
    this.cfg = cfg;
    this.emit = emit;
    this.now = now;
  }

  /** Call after each new OI sample. Checks OI surge and liquidation clusters. */
  onOi(symbol: string): void {
    const s = this.store.get(symbol);
    const t = this.now();
    const surge = detectOiSurge(s.oi, t, this.cfg);
    if (surge) this.fire(symbol, 'OI_SURGE', surge, symbol);

    const mark = s.mark?.markPrice ?? s.oi[s.oi.length - 1]?.price;
    const last = s.oi[s.oi.length - 1];
    if (!mark || !last) return;
    const oiNotional = last.oi * mark;
    for (const c of detectLiqClusters(s.heatmap, mark, oiNotional, this.cfg)) {
      this.fire(symbol, 'LIQ_CLUSTER', {
        clusterPrice: round(c.price, 8),
        clusterNotional: round(c.notional, 2),
        clusterSide: c.side,
        distancePct: round(((c.price - mark) / mark) * 100, 3),
        markPrice: mark,
        oiNotional: round(oiNotional, 2),
        shareOfOiPct: round((c.notional / oiNotional) * 100, 3),
        source: 'estimated_from_oi_deltas',
      }, `${c.side}:${c.bandIndex}`);
    }
  }

  /** Call on each mark-price update. Edge-triggered on entry into the top/bottom decile. */
  onMark(symbol: string): void {
    const s = this.store.get(symbol);
    if (!s.mark) return;
    const z = fundingZone(s.mark.fundingRate, s.funding, this.cfg);
    if (!z) return;
    const prev = this.zones.get(symbol);
    this.zones.set(symbol, z.zone);
    if (prev === undefined || z.zone === 'MID' || z.zone === prev) return;
    this.fire(symbol, 'FUNDING_EXTREME', {
      fundingRate: s.mark.fundingRate,
      zone: z.zone,
      previousZone: prev,
      decile10: z.p10,
      decile90: z.p90,
      historyCount: s.funding.length,
      nextFundingTime: s.mark.nextFundingTime,
      markPrice: s.mark.markPrice,
    }, z.zone);
  }

  /** Call when a 15m bar closes. */
  onKlineClosed(symbol: string): void {
    const s = this.store.get(symbol);
    const levels = keyLevels(s.k1h, this.cfg.levelPivotStrength);
    const hit = detectLevelBreak(this.store.closed15m(symbol), levels, this.cfg);
    if (hit) this.fire(symbol, 'LEVEL_BREAK', hit, `${hit.direction}:${hit.level}`);
  }

  private fire(symbol: string, trigger: Trigger, raw: Raw, key: string): void {
    const t = this.now();
    const ck = `${symbol}|${trigger}|${key}`;
    const until = this.cooldowns.get(ck);
    if (until !== undefined && t < until) return;
    this.cooldowns.set(ck, t + this.cfg.cooldownMs);
    this.emit({ id: `${symbol}-${trigger}-${t}`, symbol, trigger, timestamp: t, raw });
  }
}

function round(x: number, d: number): number {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}
