import type { Kline } from '../types.ts';

export interface Swing {
  index: number;
  time: number;
  price: number;
  kind: 'HIGH' | 'LOW';
}

/**
 * Pivot swings: a bar whose high (low) is strictly beyond the `strength` bars on its left and
 * at least as extreme as the `strength` bars on its right. Only bars with a full right side qualify,
 * so the most recent `strength` bars can never be swings (no look-ahead).
 */
export function swings(klines: Kline[], strength: number): Swing[] {
  const out: Swing[] = [];
  for (let i = strength; i < klines.length - strength; i++) {
    const h = klines[i].high;
    const l = klines[i].low;
    let isHigh = true;
    let isLow = true;
    for (let j = 1; j <= strength; j++) {
      if (!(h > klines[i - j].high) || !(h >= klines[i + j].high)) isHigh = false;
      if (!(l < klines[i - j].low) || !(l <= klines[i + j].low)) isLow = false;
    }
    if (isHigh) out.push({ index: i, time: klines[i].openTime, price: h, kind: 'HIGH' });
    if (isLow) out.push({ index: i, time: klines[i].openTime, price: l, kind: 'LOW' });
  }
  return out;
}

/** Most recent swing low below `price` (for long stops) or swing high above it (for short stops). */
export function recentProtectiveSwing(klines: Kline[], strength: number, side: 'LONG' | 'SHORT', price: number): Swing | null {
  const all = swings(klines, strength);
  for (let i = all.length - 1; i >= 0; i--) {
    const s = all[i];
    if (side === 'LONG' && s.kind === 'LOW' && s.price < price) return s;
    if (side === 'SHORT' && s.kind === 'HIGH' && s.price > price) return s;
  }
  return null;
}

export interface KeyLevel {
  price: number;
  source: string;
}

/** Key levels from 1h bars: pivot swing highs/lows plus the previous UTC day's high and low. */
export function keyLevels(k1h: Kline[], strength: number): KeyLevel[] {
  const closed = k1h.filter((k) => k.closed);
  const levels: KeyLevel[] = swings(closed, strength).map((s) => ({
    price: s.price,
    source: s.kind === 'HIGH' ? 'swing_high_1h' : 'swing_low_1h',
  }));
  if (closed.length) {
    const last = closed[closed.length - 1].openTime;
    const dayStart = Math.floor(last / 86_400_000) * 86_400_000;
    const prev = closed.filter((k) => k.openTime >= dayStart - 86_400_000 && k.openTime < dayStart);
    if (prev.length) {
      levels.push({ price: Math.max(...prev.map((k) => k.high)), source: 'prev_day_high' });
      levels.push({ price: Math.min(...prev.map((k) => k.low)), source: 'prev_day_low' });
    }
  }
  return levels;
}

/** Nearest level strictly beyond `from + minDistance` in the given direction. */
export function nearestLevelBeyond(levels: KeyLevel[], from: number, dir: 'UP' | 'DOWN', minDistance: number): KeyLevel | null {
  let best: KeyLevel | null = null;
  for (const l of levels) {
    if (dir === 'UP' && l.price > from + minDistance && (!best || l.price < best.price)) best = l;
    if (dir === 'DOWN' && l.price < from - minDistance && (!best || l.price > best.price)) best = l;
  }
  return best;
}
