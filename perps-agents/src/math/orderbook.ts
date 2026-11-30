import type { OrderBook, Side } from '../types.ts';

export function mid(book: OrderBook): number {
  return (book.bids[0][0] + book.asks[0][0]) / 2;
}

/** Levels a market order on `side` would consume (LONG entry buys asks, SHORT entry sells bids). */
function sideLevels(book: OrderBook, side: Side): [number, number][] {
  return side === 'LONG' ? book.asks : book.bids;
}

export interface Walk {
  filledQty: number;
  avgPrice: number;
  worstPrice: number;
  exhausted: boolean;
}

export function walk(book: OrderBook, side: Side, qty: number): Walk {
  let left = qty;
  let cost = 0;
  let worst = NaN;
  for (const [p, q] of sideLevels(book, side)) {
    if (left <= 0) break;
    const take = Math.min(left, q);
    cost += take * p;
    left -= take;
    worst = p;
  }
  const filled = qty - Math.max(left, 0);
  return { filledQty: filled, avgPrice: filled > 0 ? cost / filled : NaN, worstPrice: worst, exhausted: left > 1e-12 };
}

/**
 * How far the order would push price: distance from mid to the last level consumed.
 * Infinity when the visible book can't fill the order at all.
 */
export function impactPct(book: OrderBook, side: Side, qty: number): number {
  const w = walk(book, side, qty);
  if (w.exhausted) return Infinity;
  const m = mid(book);
  return Math.abs(w.worstPrice - m) / m;
}

/** Largest quantity that keeps every consumed level within maxImpact of mid. */
export function maxQtyWithinImpact(book: OrderBook, side: Side, maxImpact: number): number {
  const m = mid(book);
  let q = 0;
  for (const [p, size] of sideLevels(book, side)) {
    if (Math.abs(p - m) / m > maxImpact) break;
    q += size;
  }
  return q;
}
