import { defaultConfig, type Config } from '../src/config.ts';
import { MarketStore } from '../src/market/store.ts';
import type { Bracket, FundingPoint, Kline, MarketData, MarkInfo, OiSample, OrderBook, SymbolInfo } from '../src/types.ts';

export const T0 = Date.UTC(2026, 10, 1, 0, 0, 0);
export const M15 = 15 * 60_000;
export const H1 = 60 * 60_000;

export const BRACKETS: Bracket[] = [
  { notionalFloor: 0, notionalCap: 50_000, maintMarginRatio: 0.004, cum: 0, maxLeverage: 50 },
  { notionalFloor: 50_000, notionalCap: 500_000, maintMarginRatio: 0.005, cum: 50, maxLeverage: 20 },
  { notionalFloor: 500_000, notionalCap: 1e12, maintMarginRatio: 0.01, cum: 2550, maxLeverage: 10 },
];

export function info(symbol = 'TESTUSDT', over: Partial<SymbolInfo> = {}): SymbolInfo {
  return {
    symbol,
    tickSize: 0.01,
    stepSize: 0.001,
    minQty: 0.001,
    minNotional: 5,
    fundingIntervalHours: 8,
    brackets: BRACKETS,
    bracketsFromExchange: true,
    ...over,
  };
}

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Bars from a list of closes; open = previous close, wick of `wickPct` each side. */
export function barsFromCloses(closes: number[], start: number, interval: number, opts: { wickPct?: number; volume?: number[] } = {}): Kline[] {
  const w = opts.wickPct ?? 0.001;
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1];
    return {
      openTime: start + i * interval,
      closeTime: start + (i + 1) * interval - 1,
      open: o,
      high: Math.max(o, c) * (1 + w),
      low: Math.min(o, c) * (1 - w),
      close: c,
      volume: opts.volume?.[i] ?? 100,
      closed: true,
    };
  });
}

/** Oscillating series: sine with period `period` bars and amplitude `amp` (fraction) around `base`, plus small noise. */
export function wave(n: number, base: number, amp: number, period: number, seed = 1, noise = 0.0005): number[] {
  const r = rng(seed);
  return Array.from({ length: n }, (_, i) => base * (1 + amp * Math.sin((2 * Math.PI * i) / period) + noise * (r() - 0.5)));
}

export function book(midPx: number, levels: number, stepPct: number, qtyPerLevel: number): OrderBook {
  const bids: [number, number][] = [];
  const asks: [number, number][] = [];
  for (let i = 0; i < levels; i++) {
    bids.push([midPx * (1 - stepPct * (i + 0.5)), qtyPerLevel]);
    asks.push([midPx * (1 + stepPct * (i + 0.5)), qtyPerLevel]);
  }
  return { bids, asks, time: T0 };
}

export function testConfig(): Config {
  const c = defaultConfig('paper');
  c.logDir = '';
  return c;
}

export interface Scenario {
  store: MarketStore;
  cfg: Config;
  now: number;
  symbol: string;
  mark: MarkInfo;
}

/**
 * A market that oscillates ±1.5% around 100 on 15m bars (period 32 bars → swing lows/highs every
 * ~16 bars), with 1h bars carrying a swing high above price for targets. "now" is just after the
 * last closed 15m bar, at a point in the cycle where price is rising off a swing low.
 */
export function scenario(opts: { symbol?: string; fundingRate?: number; seed?: number } = {}): Scenario {
  const symbol = opts.symbol ?? 'TESTUSDT';
  const cfg = testConfig();
  const store = new MarketStore(cfg);
  const st = store.get(symbol);
  st.info = info(symbol);

  // sin(2πi/32) troughs at i ≡ 24 (mod 32); 221 bars ends at i ≡ 28, four bars up off a swing low.
  const n15 = 221;
  const series = wave(n15, 100, 0.015, 32, opts.seed ?? 7);
  for (const k of barsFromCloses(series, T0, M15)) store.upsertKline(symbol, '15m', k);
  const now = T0 + n15 * M15 + 1000;

  const n1h = 200;
  const c1h = wave(n1h, 100, 0.03, 24, (opts.seed ?? 7) + 1);
  const start1h = now - n1h * H1 - 1000;
  for (const k of barsFromCloses(c1h, start1h, H1)) store.upsertKline(symbol, '1h', k);

  const last = series[series.length - 1];
  const mark: MarkInfo = { markPrice: Number(last.toFixed(2)), fundingRate: opts.fundingRate ?? 0.0001, nextFundingTime: now + 2 * H1, time: now };
  store.setMark(symbol, mark);
  const funding: FundingPoint[] = Array.from({ length: 120 }, (_, i) => ({ time: now - (120 - i) * 8 * H1, rate: 0.0001 * (1 + 0.5 * Math.sin(i)) }));
  store.setFunding(symbol, funding);
  return { store, cfg, now, symbol, mark };
}

/** MarketData backed by a store snapshot plus overridable pieces. */
export class FakeMarketData implements MarketData {
  store: MarketStore;
  overrides: {
    mark?: MarkInfo;
    depth?: OrderBook;
    k1m?: Kline[];
    k15?: Kline[];
    oiHist?: OiSample[];
    funding?: FundingPoint[];
    info?: SymbolInfo;
  } = {};
  calls: string[] = [];

  constructor(store: MarketStore) {
    this.store = store;
  }

  async mark(symbol: string) {
    this.calls.push('mark');
    return this.overrides.mark ?? this.store.get(symbol).mark!;
  }
  async klines(symbol: string, interval: string, limit: number) {
    this.calls.push(`klines:${interval}`);
    if (interval === '1m') return this.overrides.k1m ?? [];
    if (interval === '15m') return (this.overrides.k15 ?? this.store.get(symbol).k15).slice(-limit);
    return this.store.get(symbol).k1h.slice(-limit);
  }
  async depth(symbol: string) {
    this.calls.push('depth');
    return this.overrides.depth ?? book(this.store.get(symbol).mark!.markPrice, 50, 0.0002, 1000);
  }
  async openInterestHist() {
    this.calls.push('oiHist');
    return this.overrides.oiHist ?? [];
  }
  async fundingHistory() {
    this.calls.push('funding');
    return this.overrides.funding ?? [];
  }
  async symbolInfo(symbol: string) {
    this.calls.push('info');
    return this.overrides.info ?? this.store.get(symbol).info!;
  }
}
