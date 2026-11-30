import { createHmac } from 'node:crypto';
import type { Lane, WeightLimiter } from './ratelimit.ts';

export class BinanceError extends Error {
  readonly status: number;
  readonly code: number | undefined;
  constructor(status: number, code: number | undefined, msg: string) {
    super(`Binance ${status}${code !== undefined ? ` (${code})` : ''}: ${msg}`);
    this.status = status;
    this.code = code;
  }
}

export type Params = Record<string, string | number | boolean | undefined>;

export interface RestOptions {
  baseUrl: string;
  limiter: WeightLimiter;
  apiKey?: string;
  apiSecret?: string;
  recvWindow?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function encode(params: Params): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.append(k, String(v));
  return q.toString();
}

export function sign(query: string, secret: string): string {
  return createHmac('sha256', secret).update(query).digest('hex');
}

export class BinanceRest {
  private readonly o: RestOptions;
  private readonly f: typeof fetch;
  private timeOffset = 0;

  constructor(o: RestOptions) {
    this.o = o;
    this.f = o.fetchImpl ?? fetch;
  }

  get hasKeys(): boolean {
    return Boolean(this.o.apiKey && this.o.apiSecret);
  }

  async syncTime(): Promise<void> {
    const t0 = Date.now();
    const r = await this.public<{ serverTime: number }>('/fapi/v1/time', {}, 1);
    this.timeOffset = r.serverTime - Math.round((t0 + Date.now()) / 2);
  }

  public<T>(path: string, params: Params, weight: number, lane: Lane = 'normal'): Promise<T> {
    return this.request<T>('GET', path, params, weight, lane, false);
  }

  signed<T>(method: 'GET' | 'POST' | 'DELETE', path: string, params: Params, weight: number, lane: Lane = 'risk'): Promise<T> {
    return this.request<T>(method, path, params, weight, lane, true);
  }

  private async request<T>(method: string, path: string, params: Params, weight: number, lane: Lane, signed: boolean): Promise<T> {
    await this.o.limiter.acquire(weight, lane);
    let query = encode(params);
    const headers: Record<string, string> = {};
    if (signed) {
      if (!this.o.apiKey || !this.o.apiSecret) throw new Error(`${path} needs API keys`);
      const full = encode({ ...params, recvWindow: this.o.recvWindow ?? 5000, timestamp: Date.now() + this.timeOffset });
      query = `${full}&signature=${sign(full, this.o.apiSecret)}`;
    }
    if (this.o.apiKey) headers['X-MBX-APIKEY'] = this.o.apiKey;
    const url = `${this.o.baseUrl}${path}${query ? `?${query}` : ''}`;
    const res = await this.f(url, { method, headers, signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000) });
    this.o.limiter.observe(res.headers.get('x-mbx-used-weight-1m'));
    const text = await res.text();
    if (res.status === 429 || res.status === 418) this.o.limiter.backoff(Number(res.headers.get('retry-after') ?? 60));
    if (!res.ok) {
      let code: number | undefined;
      let msg = text;
      try {
        const j = JSON.parse(text) as { code?: number; msg?: string };
        code = j.code;
        msg = j.msg ?? text;
      } catch {
        /* not JSON */
      }
      throw new BinanceError(res.status, code, msg);
    }
    return JSON.parse(text) as T;
  }
}
