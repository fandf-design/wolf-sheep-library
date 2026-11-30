/**
 * Live feed: websockets for everything they can carry (mark price + funding, 15m/1h klines),
 * a slow staggered REST poll for open interest (Binance has no OI websocket), and an hourly
 * funding-history refresh. All REST here runs in the 'normal' lane so it can never starve the
 * risk agent's polling.
 */
import type { Config } from '../config.ts';
import type { BinanceMarketData } from '../binance/marketData.ts';
import { StreamClient } from '../binance/ws.ts';
import type { Logger } from '../log.ts';
import type { MarkInfo } from '../types.ts';
import type { MarketStore } from './store.ts';

export interface FeedHandlers {
  onMark(symbol: string, m: MarkInfo): void;
  onKlineClosed(symbol: string, interval: '15m' | '1h'): void;
  onOi(symbol: string): void;
}

export class LiveFeed {
  private readonly cfg: Config;
  private readonly data: BinanceMarketData;
  private readonly store: MarketStore;
  private readonly logger: Logger;
  private readonly h: FeedHandlers;
  private stream: StreamClient | null = null;
  private timers: NodeJS.Timeout[] = [];

  constructor(cfg: Config, data: BinanceMarketData, store: MarketStore, logger: Logger, handlers: FeedHandlers) {
    this.cfg = cfg;
    this.data = data;
    this.store = store;
    this.logger = logger;
    this.h = handlers;
  }

  async bootstrap(): Promise<void> {
    const infos = await this.data.loadSymbols(this.cfg.symbols);
    for (const info of infos) {
      const sym = info.symbol;
      const st = this.store.get(sym);
      st.info = info;
      if (!info.bracketsFromExchange) this.logger.log('warn', 'feed', 'using conservative default maintenance brackets (no API keys)', { symbol: sym });
      const [k15, k1h, k5, oiHist, funding, mark] = await Promise.all([
        this.data.klines(sym, '15m', 200),
        this.data.klines(sym, '1h', 200),
        this.data.klines(sym, '5m', 288),
        this.data.openInterestHist(sym, '5m', 288),
        this.data.fundingHistory(sym, 500),
        this.data.mark(sym),
      ]);
      // Klines first: upserting 15m bars consumes heatmap levels across their ranges, which must
      // happen before (not after) the OI seed or 50h of ranges would wipe the seeded map.
      for (const k of k15) this.store.upsertKline(sym, '15m', k);
      for (const k of k1h) this.store.upsertKline(sym, '1h', k);
      // Seed the heatmap with 24h of 5m OI deltas in time order, consuming levels price traded through after each.
      const k5ByTime = new Map(k5.map((k) => [k.openTime, k]));
      for (const s of oiHist) {
        this.store.addOi(sym, s);
        const bar = k5ByTime.get(s.time) ?? k5ByTime.get(s.time - 5 * 60_000);
        if (bar) st.heatmap.consume(bar.low, bar.high);
      }
      this.store.setFunding(sym, funding);
      this.store.setMark(sym, mark);
      this.logger.log('info', 'feed', 'bootstrapped', { symbol: sym, k15: k15.length, k1h: k1h.length, oi: oiHist.length, funding: funding.length });
    }
  }

  start(): void {
    const streams: string[] = [];
    for (const s of this.cfg.symbols) {
      const l = s.toLowerCase();
      streams.push(`${l}@markPrice@1s`, `${l}@kline_15m`, `${l}@kline_1h`);
    }
    this.stream = new StreamClient(this.cfg.endpoints.ws, streams, (stream, data) => this.onStream(stream, data), this.logger);
    this.stream.start();

    // Stagger OI polls across the poll interval so symbols don't burst together.
    const n = this.cfg.symbols.length;
    this.cfg.symbols.forEach((sym, i) => {
      const offset = Math.floor((this.cfg.scout.oiPollMs / n) * i);
      const t = setTimeout(() => {
        void this.pollOi(sym);
        this.timers.push(setInterval(() => void this.pollOi(sym), this.cfg.scout.oiPollMs));
      }, offset);
      this.timers.push(t);
    });
    this.timers.push(setInterval(() => void this.refreshFunding(), 60 * 60_000));
  }

  stop(): void {
    this.stream?.stop();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  private async pollOi(sym: string): Promise<void> {
    try {
      const { oi, time } = await this.data.openInterest(sym);
      const price = this.store.get(sym).mark?.markPrice;
      if (!price) return;
      this.store.addOi(sym, { time, oi, price });
      this.h.onOi(sym);
    } catch (e) {
      this.logger.log('warn', 'feed', 'OI poll failed', { symbol: sym, error: String(e) });
    }
  }

  private async refreshFunding(): Promise<void> {
    for (const sym of this.cfg.symbols) {
      try {
        this.store.setFunding(sym, await this.data.fundingHistory(sym, 500));
      } catch (e) {
        this.logger.log('warn', 'feed', 'funding refresh failed', { symbol: sym, error: String(e) });
      }
    }
  }

  private onStream(stream: string, data: unknown): void {
    const d = data as Record<string, unknown>;
    if (d.e === 'markPriceUpdate') {
      const sym = String(d.s);
      const m: MarkInfo = { markPrice: Number(d.p), fundingRate: Number(d.r), nextFundingTime: Number(d.T), time: Number(d.E) };
      this.store.setMark(sym, m);
      this.h.onMark(sym, m);
    } else if (d.e === 'kline') {
      const k = d.k as Record<string, unknown>;
      const sym = String(d.s);
      const interval = String(k.i) as '15m' | '1h';
      const closed = this.store.upsertKline(sym, interval, {
        openTime: Number(k.t),
        closeTime: Number(k.T),
        open: Number(k.o),
        high: Number(k.h),
        low: Number(k.l),
        close: Number(k.c),
        volume: Number(k.v),
        closed: Boolean(k.x),
      });
      if (closed) this.h.onKlineClosed(sym, interval);
    } else {
      this.logger.log('warn', 'feed', 'unhandled stream', { stream });
    }
  }
}
