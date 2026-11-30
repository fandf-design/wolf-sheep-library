/**
 * Paper broker: simulates isolated-margin USD-M positions against live mark prices.
 * Fills at mark ± slippage with taker fees; stop/target trigger on mark; funding settles at each
 * nextFundingTime rollover; positions liquidate when mark crosses the liquidation price.
 */
import type { MarketStore } from '../market/store.ts';
import { liquidationPrice, maintenanceMargin, sideSign, unrealizedPnl } from '../math/perp.ts';
import { roundDown } from '../math/stats.ts';
import type { AccountSnapshot, Broker, Fill, MarkInfo, PositionSnapshot, Side } from '../types.ts';
import type { Logger } from '../log.ts';

interface PaperPosition {
  side: Side;
  qty: number;
  entry: number;
  leverage: number;
  isolatedWallet: number;
  stop?: number;
  target?: number;
}

export class PaperBroker implements Broker {
  readonly name = 'paper';
  wallet: number;
  readonly positions = new Map<string, PaperPosition>();
  readonly income: { time: number; symbol: string; amount: number }[] = [];
  private readonly leverage = new Map<string, number>();
  private readonly lastFunding = new Map<string, { next: number; rate: number }>();
  private readonly store: MarketStore;
  private readonly feeRate: number;
  private readonly slippage: number;
  private readonly logger: Logger;
  private readonly now: () => number;

  constructor(store: MarketStore, opts: { initialBalance: number; feeRate: number; slippageBps: number }, logger: Logger, now: () => number = Date.now) {
    this.store = store;
    this.wallet = opts.initialBalance;
    this.feeRate = opts.feeRate;
    this.slippage = opts.slippageBps / 10_000;
    this.logger = logger;
    this.now = now;
  }

  private mark(symbol: string): number {
    const m = this.store.get(symbol).mark?.markPrice;
    if (!m) throw new Error(`no mark price for ${symbol}`);
    return m;
  }

  private brackets(symbol: string) {
    const b = this.store.get(symbol).info?.brackets;
    if (!b) throw new Error(`no symbol info for ${symbol}`);
    return b;
  }

  private snap(symbol: string, p: PaperPosition): PositionSnapshot {
    const mark = this.mark(symbol);
    const notional = p.qty * mark;
    const upnl = unrealizedPnl(p.side, p.qty, p.entry, mark);
    const maint = maintenanceMargin(notional, this.brackets(symbol));
    const eq = p.isolatedWallet + upnl;
    return {
      symbol,
      side: p.side,
      qty: p.qty,
      entryPrice: p.entry,
      markPrice: mark,
      notional,
      leverage: p.leverage,
      initialMargin: notional / p.leverage,
      isolatedWallet: p.isolatedWallet,
      unrealizedPnl: upnl,
      maintMargin: maint,
      liquidationPrice: liquidationPrice({ side: p.side, qty: p.qty, entry: p.entry, leverage: p.leverage, brackets: this.brackets(symbol), isolatedWallet: p.isolatedWallet }),
      marginRatio: eq > 0 ? maint / eq : Infinity,
      roe: upnl / ((p.qty * p.entry) / p.leverage),
    };
  }

  async snapshot(): Promise<AccountSnapshot> {
    const positions = [...this.positions].map(([s, p]) => this.snap(s, p));
    const iso = positions.reduce((s, p) => s + p.isolatedWallet, 0);
    const upnl = positions.reduce((s, p) => s + p.unrealizedPnl, 0);
    return {
      time: this.now(),
      walletBalance: this.wallet + iso,
      marginBalance: this.wallet + iso + upnl,
      availableBalance: this.wallet,
      totalMaintMargin: positions.reduce((s, p) => s + p.maintMargin, 0),
      totalInitialMargin: positions.reduce((s, p) => s + p.initialMargin, 0),
      positions,
    };
  }

  async fundingPaid24h(now: number): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const i of this.income) if (i.time >= now - 86_400_000) out.set(i.symbol, (out.get(i.symbol) ?? 0) - i.amount);
    return out;
  }

  async prepare(symbol: string, leverage: number): Promise<void> {
    if (this.positions.has(symbol)) throw new Error(`cannot change leverage with an open ${symbol} position`);
    this.leverage.set(symbol, leverage);
  }

  async marketOpen(symbol: string, side: Side, qty: number): Promise<Fill> {
    if (this.positions.has(symbol)) throw new Error(`paper broker supports one position per symbol (${symbol} already open)`);
    const lev = this.leverage.get(symbol);
    if (!lev) throw new Error(`call prepare() before opening ${symbol}`);
    const px = this.mark(symbol) * (1 + sideSign(side) * this.slippage);
    const margin = (qty * px) / lev;
    const f = qty * px * this.feeRate;
    if (margin + f > this.wallet) throw new Error(`insufficient paper balance: need ${(margin + f).toFixed(2)}, have ${this.wallet.toFixed(2)}`);
    this.wallet -= margin + f;
    this.positions.set(symbol, { side, qty, entry: px, leverage: lev, isolatedWallet: margin });
    return { symbol, side, qty, avgPrice: px };
  }

  async placeBracket(symbol: string, side: Side, stop: number, target: number): Promise<void> {
    const p = this.positions.get(symbol);
    if (!p || p.side !== side) throw new Error(`no ${side} ${symbol} position to protect`);
    p.stop = stop;
    p.target = target;
  }

  async marketReduce(symbol: string, side: Side, qty: number): Promise<Fill> {
    const p = this.positions.get(symbol);
    if (!p || p.side !== side) throw new Error(`no ${side} ${symbol} position to reduce`);
    const step = this.store.get(symbol).info?.stepSize ?? 0;
    let q = Math.min(qty, p.qty);
    if (step && q < p.qty) q = roundDown(q, step);
    if (q <= 0) throw new Error('reduce quantity rounds to zero');
    const px = this.mark(symbol) * (1 - sideSign(side) * this.slippage);
    const frac = q / p.qty;
    const released = p.isolatedWallet * frac;
    const pnl = unrealizedPnl(side, q, p.entry, px);
    this.wallet += released + pnl - q * px * this.feeRate;
    p.isolatedWallet -= released;
    p.qty -= q;
    if (p.qty <= 1e-12) this.positions.delete(symbol);
    return { symbol, side, qty: q, avgPrice: px };
  }

  async cancelAll(symbol: string): Promise<void> {
    const p = this.positions.get(symbol);
    if (p) {
      p.stop = undefined;
      p.target = undefined;
    }
  }

  /** Drive the simulation from mark updates: funding, liquidation, stop/target. */
  onMark(symbol: string, m: MarkInfo): void {
    const prev = this.lastFunding.get(symbol);
    this.lastFunding.set(symbol, { next: m.nextFundingTime, rate: m.fundingRate });
    const p = this.positions.get(symbol);
    if (!p) return;
    if (prev !== undefined && m.nextFundingTime > prev.next) {
      // Settled at prev.next using the rate that was in force up to it. Positive income = received.
      const amount = -sideSign(p.side) * prev.rate * p.qty * m.markPrice;
      p.isolatedWallet += amount;
      this.income.push({ time: prev.next, symbol, amount });
    }
    const s = this.snap(symbol, p);
    if (s.marginRatio >= 1) {
      this.logger.log('critical', 'paper', 'LIQUIDATED', { symbol, mark: m.markPrice, liq: s.liquidationPrice });
      this.positions.delete(symbol);
      return;
    }
    const long = p.side === 'LONG';
    const hitStop = p.stop !== undefined && (long ? m.markPrice <= p.stop : m.markPrice >= p.stop);
    const hitTarget = p.target !== undefined && (long ? m.markPrice >= p.target : m.markPrice <= p.target);
    if (hitStop || hitTarget) {
      void this.marketReduce(symbol, p.side, p.qty).then((f) =>
        this.logger.log('info', 'paper', hitStop ? 'stop filled' : 'target filled', { symbol, qty: f.qty, price: f.avgPrice }),
      );
    }
  }
}
