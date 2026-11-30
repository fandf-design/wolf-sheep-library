import type { Config } from '../config.ts';
import { LiquidationHeatmap } from '../math/heatmap.ts';
import { logReturns, pearson } from '../math/stats.ts';
import type { FundingPoint, Kline, MarkInfo, OiSample, SymbolInfo } from '../types.ts';

const MAX_BARS = 500;
const MAX_OI = 2_000;

export interface SymbolState {
  symbol: string;
  info?: SymbolInfo;
  mark?: MarkInfo;
  k15: Kline[];
  k1h: Kline[];
  oi: OiSample[];
  funding: FundingPoint[];
  heatmap: LiquidationHeatmap;
}

/** Shared in-memory market state. Written by the feed (websockets + scout's OI poll); read by scout and analyst. */
export class MarketStore {
  private readonly states = new Map<string, SymbolState>();
  private readonly cfg: Config;

  constructor(cfg: Config) {
    this.cfg = cfg;
  }

  get(symbol: string): SymbolState {
    let s = this.states.get(symbol);
    if (!s) {
      const sc = this.cfg.scout;
      s = {
        symbol,
        k15: [],
        k1h: [],
        oi: [],
        funding: [],
        heatmap: new LiquidationHeatmap(sc.heatmapBinPct, sc.heatmapLeverages, sc.heatmapLeverageWeights),
      };
      this.states.set(symbol, s);
    }
    return s;
  }

  symbols(): string[] {
    return [...this.states.keys()];
  }

  /** Insert or replace a bar. Returns true when this update closed the bar. */
  upsertKline(symbol: string, interval: '15m' | '1h', k: Kline): boolean {
    const s = this.get(symbol);
    const arr = interval === '15m' ? s.k15 : s.k1h;
    const last = arr[arr.length - 1];
    let justClosed = false;
    if (last && last.openTime === k.openTime) {
      justClosed = k.closed && !last.closed;
      arr[arr.length - 1] = k;
    } else if (!last || k.openTime > last.openTime) {
      justClosed = k.closed;
      arr.push(k);
      if (arr.length > MAX_BARS) arr.splice(0, arr.length - MAX_BARS);
    }
    if (interval === '15m') s.heatmap.consume(k.low, k.high);
    return justClosed;
  }

  setMark(symbol: string, m: MarkInfo): void {
    this.get(symbol).mark = m;
  }

  /** Append an OI sample and feed the change into the liquidation heatmap. */
  addOi(symbol: string, sample: OiSample): void {
    const s = this.get(symbol);
    const prev = s.oi[s.oi.length - 1];
    if (prev && sample.time <= prev.time) return;
    if (prev) {
      const mmr = s.info?.brackets[0]?.maintMarginRatio ?? 0.005;
      s.heatmap.applyOiChange((sample.oi - prev.oi) * sample.price, sample.price, mmr);
    }
    s.oi.push(sample);
    if (s.oi.length > MAX_OI) s.oi.splice(0, s.oi.length - MAX_OI);
  }

  setFunding(symbol: string, pts: FundingPoint[]): void {
    this.get(symbol).funding = [...pts].sort((a, b) => a.time - b.time);
  }

  closed15m(symbol: string): Kline[] {
    return this.get(symbol).k15.filter((k) => k.closed);
  }

  /** Pearson correlation of aligned 1h log returns over the last `bars` bars; null when unknown. */
  correlation(a: string, b: string, bars = 72): number | null {
    const ka = this.get(a).k1h.filter((k) => k.closed);
    const kb = this.get(b).k1h.filter((k) => k.closed);
    const byTime = new Map(kb.map((k) => [k.openTime, k.close]));
    const xa: number[] = [];
    const xb: number[] = [];
    for (const k of ka.slice(-(bars + 1))) {
      const c = byTime.get(k.openTime);
      if (c !== undefined) {
        xa.push(k.close);
        xb.push(c);
      }
    }
    if (xa.length < 24) return null;
    const r = pearson(logReturns(xa), logReturns(xb));
    return Number.isFinite(r) ? r : null;
  }
}
