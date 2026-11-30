/**
 * Real broker for Binance USD-M (testnet or live). One-way position mode, isolated margin.
 * Every call here runs in the limiter's 'risk' lane: account polling and orders are survival traffic.
 */
import { BinanceError, type BinanceRest } from '../binance/rest.ts';
import { decimalsOf } from '../math/stats.ts';
import type { AccountSnapshot, Broker, Fill, MarketData, PositionSnapshot, Side } from '../types.ts';
import type { Logger } from '../log.ts';

interface V3Position {
  symbol: string;
  positionSide: string;
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  unRealizedProfit: string;
  liquidationPrice: string;
  isolatedMargin: string;
  isolatedWallet: string;
  notional: string;
  initialMargin: string;
  maintMargin: string;
  positionInitialMargin: string;
}

interface V3Account {
  totalWalletBalance: string;
  totalMarginBalance: string;
  availableBalance: string;
  totalMaintMargin: string;
  totalInitialMargin: string;
}

const entrySide = (s: Side) => (s === 'LONG' ? 'BUY' : 'SELL');
const exitSide = (s: Side) => (s === 'LONG' ? 'SELL' : 'BUY');

export class BinanceBroker implements Broker {
  readonly name: string;
  private readonly rest: BinanceRest;
  private readonly data: MarketData;
  private readonly logger: Logger;

  constructor(name: string, rest: BinanceRest, data: MarketData, logger: Logger) {
    this.name = name;
    this.rest = rest;
    this.data = data;
    this.logger = logger;
  }

  /** Refuse to run in hedge mode: every rule here assumes one position per symbol. */
  async assertOneWayMode(): Promise<void> {
    const r = await this.rest.signed<{ dualSidePosition: boolean }>('GET', '/fapi/v1/positionSide/dual', {}, 30);
    if (r.dualSidePosition) throw new Error('Account is in hedge mode; switch to one-way position mode.');
  }

  async snapshot(): Promise<AccountSnapshot> {
    const [acct, pos] = await Promise.all([
      this.rest.signed<V3Account>('GET', '/fapi/v3/account', {}, 5),
      this.rest.signed<V3Position[]>('GET', '/fapi/v3/positionRisk', {}, 5),
    ]);
    const marginBalance = +acct.totalMarginBalance;
    const accountMr = marginBalance > 0 ? +acct.totalMaintMargin / marginBalance : Infinity;
    const positions: PositionSnapshot[] = pos
      .filter((p) => +p.positionAmt !== 0)
      .map((p) => {
        const amt = +p.positionAmt;
        const qty = Math.abs(amt);
        const notional = Math.abs(+p.notional);
        const im = +p.positionInitialMargin || +p.initialMargin;
        const leverage = im > 0 ? Math.round(notional / im) : 1;
        const wallet = +p.isolatedWallet;
        const upnl = +p.unRealizedProfit;
        const maint = +p.maintMargin;
        const entry = +p.entryPrice;
        const eq = wallet + upnl;
        return {
          symbol: p.symbol,
          side: amt > 0 ? 'LONG' : 'SHORT',
          qty,
          entryPrice: entry,
          markPrice: +p.markPrice,
          notional,
          leverage,
          initialMargin: im,
          isolatedWallet: wallet,
          unrealizedPnl: upnl,
          maintMargin: maint,
          liquidationPrice: +p.liquidationPrice,
          // Isolated: position margin ratio. Cross (wallet = 0): fall back to the account ratio.
          marginRatio: wallet > 0 ? (eq > 0 ? maint / eq : Infinity) : accountMr,
          roe: entry > 0 ? upnl / ((qty * entry) / leverage) : 0,
        } satisfies PositionSnapshot;
      });
    return {
      time: Date.now(),
      walletBalance: +acct.totalWalletBalance,
      marginBalance,
      availableBalance: +acct.availableBalance,
      totalMaintMargin: +acct.totalMaintMargin,
      totalInitialMargin: +acct.totalInitialMargin,
      positions,
    };
  }

  async fundingPaid24h(now: number): Promise<Map<string, number>> {
    const rows = await this.rest.signed<{ symbol: string; income: string }[]>(
      'GET', '/fapi/v1/income', { incomeType: 'FUNDING_FEE', startTime: now - 86_400_000, limit: 1000 }, 30);
    const out = new Map<string, number>();
    for (const r of rows) out.set(r.symbol, (out.get(r.symbol) ?? 0) - +r.income);
    return out;
  }

  async prepare(symbol: string, leverage: number): Promise<void> {
    try {
      await this.rest.signed('POST', '/fapi/v1/marginType', { symbol, marginType: 'ISOLATED' }, 1);
    } catch (e) {
      if (!(e instanceof BinanceError && e.code === -4046)) throw e; // -4046: already isolated
    }
    await this.rest.signed('POST', '/fapi/v1/leverage', { symbol, leverage }, 1);
  }

  private async fmt(symbol: string) {
    const i = await this.data.symbolInfo(symbol);
    return {
      qty: (q: number) => q.toFixed(decimalsOf(i.stepSize)),
      px: (p: number) => p.toFixed(decimalsOf(i.tickSize)),
    };
  }

  async marketOpen(symbol: string, side: Side, qty: number): Promise<Fill> {
    const f = await this.fmt(symbol);
    const r = await this.rest.signed<{ executedQty: string; avgPrice: string }>('POST', '/fapi/v1/order', {
      symbol, side: entrySide(side), type: 'MARKET', quantity: f.qty(qty), newOrderRespType: 'RESULT',
    }, 1);
    return { symbol, side, qty: +r.executedQty, avgPrice: +r.avgPrice };
  }

  async placeBracket(symbol: string, side: Side, stop: number, target: number): Promise<void> {
    const f = await this.fmt(symbol);
    for (const [type, trigger] of [['STOP_MARKET', stop], ['TAKE_PROFIT_MARKET', target]] as const) {
      const base = { symbol, side: exitSide(side), type, closePosition: 'true', workingType: 'MARK_PRICE', priceProtect: 'TRUE' };
      try {
        // Conditional orders live on the Algo Order API since Binance's Dec-2025 migration.
        await this.rest.signed('POST', '/fapi/v1/algoOrder', { ...base, algoType: 'CONDITIONAL', triggerPrice: f.px(trigger) }, 1);
      } catch (e) {
        this.logger.log('warn', 'broker', 'algoOrder failed, trying legacy conditional order', { symbol, type, error: String(e) });
        await this.rest.signed('POST', '/fapi/v1/order', { ...base, stopPrice: f.px(trigger) }, 1);
      }
    }
  }

  async marketReduce(symbol: string, side: Side, qty: number): Promise<Fill> {
    const f = await this.fmt(symbol);
    const r = await this.rest.signed<{ executedQty: string; avgPrice: string }>('POST', '/fapi/v1/order', {
      symbol, side: exitSide(side), type: 'MARKET', quantity: f.qty(qty), reduceOnly: 'true', newOrderRespType: 'RESULT',
    }, 1);
    return { symbol, side, qty: +r.executedQty, avgPrice: +r.avgPrice };
  }

  async cancelAll(symbol: string): Promise<void> {
    const results = await Promise.allSettled([
      this.rest.signed('DELETE', '/fapi/v1/allOpenOrders', { symbol }, 1),
      this.rest.signed('DELETE', '/fapi/v1/algoOpenOrders', { symbol }, 1),
    ]);
    if (results.every((r) => r.status === 'rejected')) throw (results[0] as PromiseRejectedResult).reason;
  }
}
