import { DEFAULT_BRACKETS } from '../config.ts';
import type { Bracket, FundingPoint, Kline, MarketData, MarkInfo, OiSample, OrderBook, SymbolInfo } from '../types.ts';
import type { BinanceRest } from './rest.ts';

type RawKline = [number, string, string, string, string, string, number, ...unknown[]];

export function parseKline(r: RawKline, now = Date.now()): Kline {
  return {
    openTime: r[0],
    open: +r[1],
    high: +r[2],
    low: +r[3],
    close: +r[4],
    volume: +r[5],
    closeTime: r[6],
    closed: r[6] < now,
  };
}

function klineWeight(limit: number): number {
  return limit < 100 ? 1 : limit < 500 ? 2 : limit <= 1000 ? 5 : 10;
}

function depthWeight(limit: number): number {
  return limit <= 50 ? 2 : limit <= 100 ? 5 : limit <= 500 ? 10 : 20;
}

interface ExchangeInfo {
  symbols: { symbol: string; filters: { filterType: string; tickSize?: string; stepSize?: string; minQty?: string; notional?: string }[] }[];
}

/** Public market data over REST (normal lane). Leverage brackets use a signed call when keys exist. */
export class BinanceMarketData implements MarketData {
  private readonly rest: BinanceRest;
  private readonly infos = new Map<string, SymbolInfo>();

  constructor(rest: BinanceRest) {
    this.rest = rest;
  }

  async loadSymbols(symbols: string[]): Promise<SymbolInfo[]> {
    const [ex, fundingInfo, brackets] = await Promise.all([
      this.rest.public<ExchangeInfo>('/fapi/v1/exchangeInfo', {}, 1),
      this.rest.public<{ symbol: string; fundingIntervalHours: number }[]>('/fapi/v1/fundingInfo', {}, 1).catch(() => []),
      this.rest.hasKeys
        ? this.rest
            .signed<{ symbol: string; brackets: { initialLeverage: number; notionalCap: number; notionalFloor: number; maintMarginRatio: number; cum: number }[] }[]>(
                'GET', '/fapi/v1/leverageBracket', {}, 1, 'normal')
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    const intervals = new Map(fundingInfo.map((f) => [f.symbol, f.fundingIntervalHours]));
    const bmap = new Map(brackets.map((b) => [b.symbol, b.brackets]));
    const out: SymbolInfo[] = [];
    for (const sym of symbols) {
      const s = ex.symbols.find((x) => x.symbol === sym);
      if (!s) throw new Error(`Unknown symbol ${sym}`);
      const f = (t: string) => s.filters.find((x) => x.filterType === t);
      const lot = f('MARKET_LOT_SIZE') ?? f('LOT_SIZE');
      const raw = bmap.get(sym);
      const br: Bracket[] = raw
        ? raw.map((b) => ({ notionalFloor: b.notionalFloor, notionalCap: b.notionalCap, maintMarginRatio: b.maintMarginRatio, cum: b.cum, maxLeverage: b.initialLeverage }))
        : DEFAULT_BRACKETS;
      const info: SymbolInfo = {
        symbol: sym,
        tickSize: Number(f('PRICE_FILTER')?.tickSize ?? 0.01),
        stepSize: Number(lot?.stepSize ?? 0.001),
        minQty: Number(lot?.minQty ?? 0.001),
        minNotional: Number(f('MIN_NOTIONAL')?.notional ?? 5),
        fundingIntervalHours: intervals.get(sym) ?? 8,
        brackets: br,
        bracketsFromExchange: Boolean(raw),
      };
      this.infos.set(sym, info);
      out.push(info);
    }
    return out;
  }

  async symbolInfo(symbol: string): Promise<SymbolInfo> {
    const i = this.infos.get(symbol);
    if (i) return i;
    return (await this.loadSymbols([symbol]))[0];
  }

  async mark(symbol: string): Promise<MarkInfo> {
    const r = await this.rest.public<{ markPrice: string; lastFundingRate: string; nextFundingTime: number; time: number }>('/fapi/v1/premiumIndex', { symbol }, 1);
    return { markPrice: +r.markPrice, fundingRate: +r.lastFundingRate, nextFundingTime: r.nextFundingTime, time: r.time };
  }

  async klines(symbol: string, interval: string, limit: number): Promise<Kline[]> {
    const r = await this.rest.public<RawKline[]>('/fapi/v1/klines', { symbol, interval, limit }, klineWeight(limit));
    const now = Date.now();
    return r.map((k) => parseKline(k, now));
  }

  async depth(symbol: string, limit: number): Promise<OrderBook> {
    const r = await this.rest.public<{ bids: [string, string][]; asks: [string, string][]; T: number }>('/fapi/v1/depth', { symbol, limit }, depthWeight(limit));
    const p = (xs: [string, string][]) => xs.map(([a, b]) => [+a, +b] as [number, number]);
    return { bids: p(r.bids), asks: p(r.asks), time: r.T };
  }

  async openInterestHist(symbol: string, period: string, limit: number): Promise<OiSample[]> {
    const r = await this.rest.public<{ sumOpenInterest: string; sumOpenInterestValue: string; timestamp: number }[]>(
      '/futures/data/openInterestHist', { symbol, period, limit }, 1);
    return r
      .map((x) => ({ time: x.timestamp, oi: +x.sumOpenInterest, price: +x.sumOpenInterestValue / +x.sumOpenInterest }))
      .sort((a, b) => a.time - b.time);
  }

  async openInterest(symbol: string): Promise<{ oi: number; time: number }> {
    const r = await this.rest.public<{ openInterest: string; time: number }>('/fapi/v1/openInterest', { symbol }, 1);
    return { oi: +r.openInterest, time: r.time };
  }

  async fundingHistory(symbol: string, limit: number): Promise<FundingPoint[]> {
    const r = await this.rest.public<{ fundingRate: string; fundingTime: number }[]>('/fapi/v1/fundingRate', { symbol, limit }, 1);
    return r.map((x) => ({ time: x.fundingTime, rate: +x.fundingRate })).sort((a, b) => a.time - b.time);
  }
}
