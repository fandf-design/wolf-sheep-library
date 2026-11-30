import type { Bracket, Side } from '../types.ts';

export const sideSign = (s: Side): 1 | -1 => (s === 'LONG' ? 1 : -1);
export const opposite = (s: Side): Side => (s === 'LONG' ? 'SHORT' : 'LONG');

export function bracketFor(brackets: Bracket[], notional: number): Bracket {
  for (const b of brackets) if (notional >= b.notionalFloor && notional < b.notionalCap) return b;
  return brackets[brackets.length - 1];
}

export function maxLeverageFor(brackets: Bracket[], notional: number): number {
  return bracketFor(brackets, notional).maxLeverage;
}

/**
 * Isolated-margin liquidation price for a single one-way position (Binance USD-M formula with
 * TMM = UPNL = 0 for isolated):
 *   LP = (WB + cum - side*Q*EP) / (Q*MMR - side*Q)
 * WB defaults to the initial margin Q*EP/leverage.
 */
export function liquidationPrice(p: {
  side: Side;
  qty: number;
  entry: number;
  leverage: number;
  brackets: Bracket[];
  isolatedWallet?: number;
}): number {
  const s = sideSign(p.side);
  const wb = p.isolatedWallet ?? (p.qty * p.entry) / p.leverage;
  const b = bracketFor(p.brackets, p.qty * p.entry);
  const lp = (wb + b.cum - s * p.qty * p.entry) / (p.qty * b.maintMarginRatio - s * p.qty);
  return Math.max(lp, 0);
}

export function maintenanceMargin(notional: number, brackets: Bracket[]): number {
  const b = bracketFor(brackets, notional);
  return Math.max(notional * b.maintMarginRatio - b.cum, 0);
}

export function fee(qty: number, price: number, rate: number): number {
  return qty * price * rate;
}

/**
 * Reward:risk after paying taker fees on entry and on the exit leg.
 *   reward = Q|T-E| - fee(E) - fee(T)
 *   risk   = Q|E-S| + fee(E) + fee(S)
 */
export function rrAfterFees(p: { qty: number; entry: number; stop: number; target: number; feeRate: number }): number {
  const reward = p.qty * Math.abs(p.target - p.entry) - p.feeRate * p.qty * (p.entry + p.target);
  const risk = p.qty * Math.abs(p.entry - p.stop) + p.feeRate * p.qty * (p.entry + p.stop);
  return risk <= 0 ? 0 : reward / risk;
}

/** Positive = we pay funding at the next settlement; negative = we earn it. */
export function fundingPerInterval(side: Side, notional: number, rate: number): number {
  return sideSign(side) * rate * notional;
}

export function stopOnCorrectSide(side: Side, entry: number, stop: number, target: number): boolean {
  return side === 'LONG' ? stop < entry && entry < target : stop > entry && entry > target;
}

export function unrealizedPnl(side: Side, qty: number, entry: number, mark: number): number {
  return sideSign(side) * qty * (mark - entry);
}
