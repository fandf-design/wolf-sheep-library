export type Side = 'LONG' | 'SHORT';
export type Trigger = 'OI_SURGE' | 'LIQ_CLUSTER' | 'FUNDING_EXTREME' | 'LEVEL_BREAK';

export interface Kline {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closed: boolean;
}

export interface MarkInfo {
  markPrice: number;
  /** Current (predicted) funding rate for the next settlement, as a fraction (0.0001 = 0.01%). */
  fundingRate: number;
  nextFundingTime: number;
  time: number;
}

export interface Bracket {
  notionalFloor: number;
  notionalCap: number;
  maintMarginRatio: number;
  /** Maintenance amount ("cum") Binance subtracts from notional * MMR. */
  cum: number;
  maxLeverage: number;
}

export interface SymbolInfo {
  symbol: string;
  tickSize: number;
  stepSize: number;
  minQty: number;
  minNotional: number;
  fundingIntervalHours: number;
  brackets: Bracket[];
  /** True when brackets came from the exchange, false when they are the conservative defaults. */
  bracketsFromExchange: boolean;
}

export interface OrderBook {
  /** [price, qty], best first */
  bids: [number, number][];
  asks: [number, number][];
  time: number;
}

export interface OiSample {
  time: number;
  /** Open interest in contracts (base asset). */
  oi: number;
  /** Price at the sample (mark or close). */
  price: number;
}

export interface FundingPoint {
  time: number;
  rate: number;
}

// ---------------------------------------------------------------- scout

export interface Flag {
  id: string;
  symbol: string;
  trigger: Trigger;
  timestamp: number;
  raw: Record<string, number | string>;
}

// ---------------------------------------------------------------- analyst

export interface Candidate {
  id: string;
  flag: Flag;
  symbol: string;
  direction: Side;
  entry: number;
  entryZone: [number, number];
  stop: number;
  target: number;
  leverage: number;
  qty: number;
  notional: number;
  initialMargin: number;
  availableMargin: number;
  /** Initial margin as a percent of AVAILABLE margin (never total equity). */
  sizePctOfAvailable: number;
  liqPrice: number;
  liqDistancePct: number;
  wick3SigmaPct: number;
  /** Fraction of the entry→liquidation distance left after a 3-sigma adverse wick. */
  bufferAfterWickPct: number;
  fees: { entry: number; exitAtTarget: number; exitAtStop: number };
  rrAfterFees: number;
  funding: {
    rate: number;
    nextFundingTime: number;
    intervalHours: number;
    holdingPastNext: 'COSTS' | 'EARNS' | 'NEUTRAL';
    /** Quote amount per interval at current rate; positive = paid by us. */
    amountPerInterval: number;
  };
  thesis: { direction: Side; trigger: Trigger; note: string };
  /** Optional explicit reason why this candidate diversifies an existing same-direction position. */
  diversification?: string;
  createdAt: number;
}

export type AnalystResult = { ok: true; candidate: Candidate } | { ok: false; line: string };

// ---------------------------------------------------------------- verifier

export interface Verdict {
  decision: 'APPROVE' | 'MODIFY' | 'REJECT';
  reason: string;
  candidate?: Candidate;
  mismatches?: string[];
}

// ---------------------------------------------------------------- account / broker

export interface PositionSnapshot {
  symbol: string;
  side: Side;
  qty: number;
  entryPrice: number;
  markPrice: number;
  notional: number;
  leverage: number;
  initialMargin: number;
  isolatedWallet: number;
  unrealizedPnl: number;
  maintMargin: number;
  liquidationPrice: number;
  /** maintMargin / (isolatedWallet + uPnL); 1.0 = liquidation. */
  marginRatio: number;
  /** uPnL / initial margin at entry. -0.15 = -15%. */
  roe: number;
}

export interface AccountSnapshot {
  time: number;
  walletBalance: number;
  /** wallet + unrealized PnL — the equity number used for drawdown. */
  marginBalance: number;
  availableBalance: number;
  totalMaintMargin: number;
  totalInitialMargin: number;
  positions: PositionSnapshot[];
}

export interface Fill {
  symbol: string;
  side: Side;
  qty: number;
  avgPrice: number;
}

export interface Broker {
  readonly name: string;
  snapshot(): Promise<AccountSnapshot>;
  /** Funding PAID (positive) / received (negative) per symbol over the last 24h. */
  fundingPaid24h(now: number): Promise<Map<string, number>>;
  /** Put the symbol in isolated margin at the given leverage. */
  prepare(symbol: string, leverage: number): Promise<void>;
  marketOpen(symbol: string, side: Side, qty: number): Promise<Fill>;
  /** Reduce-only stop-market and take-profit-market on the full position. */
  placeBracket(symbol: string, side: Side, stop: number, target: number): Promise<void>;
  /** Reduce-only market order against an open position on `side`. */
  marketReduce(symbol: string, side: Side, qty: number): Promise<Fill>;
  cancelAll(symbol: string): Promise<void>;
}

export interface MarketData {
  mark(symbol: string): Promise<MarkInfo>;
  klines(symbol: string, interval: string, limit: number): Promise<Kline[]>;
  depth(symbol: string, limit: number): Promise<OrderBook>;
  openInterestHist(symbol: string, period: string, limit: number): Promise<OiSample[]>;
  fundingHistory(symbol: string, limit: number): Promise<FundingPoint[]>;
  symbolInfo(symbol: string): Promise<SymbolInfo>;
}
