import type { Kline } from '../types.ts';

export function mean(xs: number[]): number {
  if (xs.length === 0) return NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/** Sample standard deviation. */
export function stdev(xs: number[]): number {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) ** 2;
  return Math.sqrt(s / (xs.length - 1));
}

/** Linear-interpolated quantile, q in [0,1]. */
export function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export function logReturns(closes: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i++) out.push(Math.log(closes[i] / closes[i - 1]));
  return out;
}

export function pearson(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 3) return NaN;
  const x = a.slice(-n);
  const y = b.slice(-n);
  const mx = mean(x);
  const my = mean(y);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (x[i] - mx) * (y[i] - my);
    sxx += (x[i] - mx) ** 2;
    syy += (y[i] - my) ** 2;
  }
  return sxx === 0 || syy === 0 ? NaN : sxy / Math.sqrt(sxx * syy);
}

/** Average true range over the last n bars. */
export function atr(klines: Kline[], n = 14): number {
  if (klines.length < 2) return NaN;
  const start = Math.max(1, klines.length - n);
  const trs: number[] = [];
  for (let i = start; i < klines.length; i++) {
    const k = klines[i];
    const pc = klines[i - 1].close;
    trs.push(Math.max(k.high - k.low, Math.abs(k.high - pc), Math.abs(k.low - pc)));
  }
  return mean(trs);
}

/** |a-b| relative to the larger magnitude. */
export function relDiff(a: number, b: number): number {
  const d = Math.max(Math.abs(a), Math.abs(b));
  return d === 0 ? 0 : Math.abs(a - b) / d;
}

export function decimalsOf(step: number): number {
  const s = step.toString();
  if (s.includes('e-')) return Number(s.split('e-')[1]);
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/** Round down to a step without float drift. */
export function roundDown(x: number, step: number): number {
  const d = decimalsOf(step);
  return Number((Math.floor(x / step + 1e-9) * step).toFixed(d));
}

export function roundToStep(x: number, step: number): number {
  const d = decimalsOf(step);
  return Number((Math.round(x / step) * step).toFixed(d));
}

/** Closing-price sigma of 15m log returns scaled to a wick horizon of h bars. */
export function wickSigmaPct(klines: Kline[], lookback: number, sigmas: number, horizonBars: number): number {
  const closes = klines.slice(-(lookback + 1)).map((k) => k.close);
  const sd = stdev(logReturns(closes));
  return sigmas * sd * Math.sqrt(horizonBars);
}
