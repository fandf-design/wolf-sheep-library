/**
 * Estimated liquidation heatmap.
 *
 * Binance publishes no liquidation heatmap. This rebuilds one the way third-party heatmaps do:
 * every increase in open interest at price p is assumed to be new positions, split evenly
 * long/short across a distribution of leverages; each slice is placed at its approximate
 * liquidation price. Levels are wiped once price trades through them (those positions are gone),
 * and the map is scaled down when open interest falls.
 */
export interface Cluster {
  price: number;
  notional: number;
  side: 'LONG_LIQS' | 'SHORT_LIQS';
  bandIndex: number;
}

export class LiquidationHeatmap {
  readonly long = new Map<number, number>();
  readonly short = new Map<number, number>();
  private readonly lnStep: number;
  private readonly leverages: number[];
  private readonly weights: number[];

  constructor(binPct: number, leverages: number[], weights: number[]) {
    this.lnStep = Math.log(1 + binPct);
    this.leverages = leverages;
    const sum = weights.reduce((a, b) => a + b, 0);
    this.weights = weights.map((w) => w / sum);
  }

  bin(price: number): number {
    return Math.floor(Math.log(price) / this.lnStep);
  }

  binPrice(idx: number): number {
    return Math.exp((idx + 0.5) * this.lnStep);
  }

  /** Register an open-interest change (in quote notional) at a price. */
  applyOiChange(deltaNotional: number, price: number, mmr: number): void {
    if (deltaNotional > 0) {
      const half = deltaNotional / 2;
      this.leverages.forEach((lev, i) => {
        const w = this.weights[i] * half;
        const longLiq = price * (1 - 1 / lev + mmr);
        const shortLiq = price * (1 + 1 / lev - mmr);
        if (longLiq > 0) add(this.long, this.bin(longLiq), w);
        add(this.short, this.bin(shortLiq), w);
      });
    } else if (deltaNotional < 0) {
      const total = this.total();
      if (total <= 0) return;
      const ratio = Math.max(0, 1 + deltaNotional / total);
      for (const m of [this.long, this.short]) for (const [k, v] of m) m.set(k, v * ratio);
    }
  }

  /** Price traded across [low, high]: long liqs at or above low and short liqs at or below high are gone. */
  consume(low: number, high: number): void {
    const lo = this.bin(low);
    const hi = this.bin(high);
    for (const k of [...this.long.keys()]) if (k >= lo) this.long.delete(k);
    for (const k of [...this.short.keys()]) if (k <= hi) this.short.delete(k);
  }

  total(): number {
    let t = 0;
    for (const v of this.long.values()) t += v;
    for (const v of this.short.values()) t += v;
    return t;
  }

  /** Bands of width bandPct within ±withinPct of mark whose estimated liquidation notional ≥ minNotional. */
  clusters(mark: number, withinPct: number, bandPct: number, minNotional: number): Cluster[] {
    const lnBand = Math.log(1 + bandPct);
    const out: Cluster[] = [];
    const scan = (m: Map<number, number>, side: Cluster['side']) => {
      const bands = new Map<number, number>();
      for (const [k, v] of m) {
        const p = this.binPrice(k);
        if (Math.abs(p - mark) / mark > withinPct) continue;
        add(bands, Math.floor(Math.log(p) / lnBand), v);
      }
      for (const [b, v] of bands) {
        if (v >= minNotional) out.push({ price: Math.exp((b + 0.5) * lnBand), notional: v, side, bandIndex: b });
      }
    };
    scan(this.long, 'LONG_LIQS');
    scan(this.short, 'SHORT_LIQS');
    return out.sort((a, b) => b.notional - a.notional);
  }
}

function add(m: Map<number, number>, k: number, v: number) {
  m.set(k, (m.get(k) ?? 0) + v);
}
