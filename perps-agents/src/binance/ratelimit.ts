/**
 * Request-weight budget shared by every REST caller.
 *
 * Binance counts request weight per IP per minute (header X-MBX-USED-WEIGHT-1M). Two lanes:
 *   'normal' — scout OI polls, verifier lookups, bootstrap. Stops at normalCeilingPct of the budget.
 *   'risk'   — the risk agent's 10s polling and every order. May use up to riskCeilingPct, so the
 *              headroom between the two ceilings is reserved for survival traffic. Risk requests
 *              also ignore 429 back-off windows: a flatten order is worth more than a ban warning.
 */
export type Lane = 'normal' | 'risk';

export class WeightLimiter {
  private readonly limit: number;
  private readonly normalCeiling: number;
  private readonly riskCeiling: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private minute = -1;
  private used = 0;
  private blockedUntil = 0;

  constructor(
    limitPerMinute: number,
    normalCeilingPct: number,
    riskCeilingPct: number,
    now: () => number = Date.now,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.limit = limitPerMinute;
    this.normalCeiling = limitPerMinute * normalCeilingPct;
    this.riskCeiling = limitPerMinute * riskCeilingPct;
    this.now = now;
    this.sleep = sleep;
  }

  private roll(): void {
    const m = Math.floor(this.now() / 60_000);
    if (m !== this.minute) {
      this.minute = m;
      this.used = 0;
    }
  }

  usedWeight(): number {
    this.roll();
    return this.used;
  }

  /** Wait until `weight` fits in the lane's ceiling, then reserve it. */
  async acquire(weight: number, lane: Lane): Promise<void> {
    for (;;) {
      this.roll();
      const t = this.now();
      if (lane === 'normal' && t < this.blockedUntil) {
        await this.sleep(this.blockedUntil - t);
        continue;
      }
      const ceiling = lane === 'risk' ? this.riskCeiling : this.normalCeiling;
      if (this.used + weight <= ceiling || (lane === 'risk' && this.used + weight <= this.limit)) {
        this.used += weight;
        return;
      }
      await this.sleep((this.minute + 1) * 60_000 - t + 50);
    }
  }

  /** Sync with the server's view from the response header. */
  observe(usedWeightHeader: string | null): void {
    const n = usedWeightHeader ? Number(usedWeightHeader) : NaN;
    if (!Number.isFinite(n)) return;
    this.roll();
    this.used = Math.max(this.used, n);
  }

  /** 429/418: block the normal lane until Retry-After. */
  backoff(retryAfterSec: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, this.now() + Math.max(1, retryAfterSec) * 1000);
  }
}
