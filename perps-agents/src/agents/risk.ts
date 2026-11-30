/**
 * RISK AGENT — final gate and continuous monitor. Its authority overrides every other agent.
 * It does not trade for profit. It trades for survival.
 *
 * Pre-trade gate (before any order posts):
 *   - total initial margin across positions + candidate < 40% of margin balance
 *   - candidate initial margin ≤ 15% of margin balance
 *   - every position's liquidation distance (incl. the candidate) > 5%
 *   - no two positions share a directional thesis (same side + correlated) without explicit diversification logic
 *
 * Monitor (own timer, polls the broker every 10s — never waits for the scout):
 *   1. session drawdown ≥ 25% from session high      → FLATTEN ALL, halt new entries
 *   2. any position margin ratio ≥ 40%                → FLATTEN ALL, halt new entries
 *   3. aggregate margin ratio in the warning tier     → close the most leveraged position first
 *   4. position ROE ≤ -25%                            → market close regardless of thesis
 *   5. position ROE ≤ -15%                            → reduce by half (once per position)
 *   6. funding paid > 2% of position value in 24h     → reduce by half (once per 24h)
 * Flattening = cancel resting orders + reduce-only market order, one attempt per tick, no retry loop.
 * Every intervention is logged with cause and timestamp.
 */
import type { Config } from '../config.ts';
import type { InterventionLog, Logger } from '../log.ts';
import type { AccountSnapshot, Broker, Candidate, PositionSnapshot } from '../types.ts';

export interface GateResult {
  ok: boolean;
  reason: string;
}

export class RiskAgent {
  private readonly broker: Broker;
  private readonly cfg: Config['risk'];
  private readonly interventions: InterventionLog;
  private readonly logger: Logger;
  private readonly correlation: (a: string, b: string) => number | null;
  private readonly now: () => number;

  latest: AccountSnapshot | null = null;
  sessionHigh = 0;
  halted = false;
  haltReason = '';
  private funding = new Map<string, number>();
  private readonly roeReduced = new Set<string>();
  private readonly fundingReducedAt = new Map<string, number>();
  private timers: NodeJS.Timeout[] = [];
  private busy = false;

  constructor(
    broker: Broker,
    cfg: Config['risk'],
    interventions: InterventionLog,
    logger: Logger,
    correlation: (a: string, b: string) => number | null,
    now: () => number = Date.now,
  ) {
    this.broker = broker;
    this.cfg = cfg;
    this.interventions = interventions;
    this.logger = logger;
    this.correlation = correlation;
    this.now = now;
  }

  async start(): Promise<void> {
    await this.pollFunding();
    await this.tick();
    this.timers.push(setInterval(() => void this.tick(), this.cfg.pollMs));
    this.timers.push(setInterval(() => void this.pollFunding(), this.cfg.fundingPollMs));
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  availableMargin(): number | null {
    return this.latest ? this.latest.availableBalance : null;
  }

  async pollFunding(): Promise<void> {
    try {
      this.funding = await this.broker.fundingPaid24h(this.now());
    } catch (e) {
      this.logger.log('error', 'risk', 'funding poll failed', { error: String(e) });
    }
  }

  /** One monitoring cycle. Safe to call directly (tests) or from the timer. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      let snap: AccountSnapshot;
      try {
        snap = await this.broker.snapshot();
      } catch (e) {
        this.logger.log('error', 'risk', 'account snapshot failed', { error: String(e) });
        return;
      }
      this.latest = snap;
      await this.evaluate(snap);
    } finally {
      this.busy = false;
    }
  }

  async evaluate(snap: AccountSnapshot): Promise<void> {
    const c = this.cfg;
    this.sessionHigh = Math.max(this.sessionHigh, snap.marginBalance);
    const dd = this.sessionHigh > 0 ? 1 - snap.marginBalance / this.sessionHigh : 0;

    // Halted with positions still open (e.g. a flatten order failed): flatten again this cycle.
    if (this.halted && snap.positions.length) {
      await this.flattenAll(`halted (${this.haltReason}); positions still open`, { drawdownPct: pct(dd) }, snap);
      return;
    }

    if (dd >= c.sessionDrawdownKill) {
      this.halt(`session drawdown ${pct(dd)}% ≥ ${pct(c.sessionDrawdownKill)}%`);
      await this.flattenAll(this.haltReason, { marginBalance: snap.marginBalance, sessionHigh: this.sessionHigh }, snap);
      return;
    }

    const hot = snap.positions.find((p) => p.marginRatio >= c.positionMarginRatioKill);
    if (hot) {
      this.halt(`${hot.symbol} margin ratio ${pct(hot.marginRatio)}% ≥ ${pct(c.positionMarginRatioKill)}%`);
      await this.flattenAll(this.haltReason, { symbol: hot.symbol, marginRatio: hot.marginRatio }, snap);
      return;
    }

    const agg = aggregateMarginRatio(snap.positions);
    if (agg >= c.aggregateMarginRatioWarn && snap.positions.length) {
      const target = [...snap.positions].sort((a, b) => b.leverage - a.leverage || b.marginRatio - a.marginRatio)[0];
      await this.close(target, `aggregate margin ratio ${pct(agg)}% in warning tier (≥ ${pct(c.aggregateMarginRatioWarn)}%); closing most leveraged (${target.leverage}x)`);
      return;
    }

    for (const p of snap.positions) {
      const key = positionKey(p);
      if (p.roe <= c.roeClose) {
        await this.close(p, `unrealized ${pct(p.roe)}% ≤ ${pct(c.roeClose)}%`);
        continue;
      }
      if (p.roe <= c.roeReduceHalf && !this.roeReduced.has(key)) {
        this.roeReduced.add(key);
        await this.reduceHalf(p, `unrealized ${pct(p.roe)}% ≤ ${pct(c.roeReduceHalf)}%`);
        continue;
      }
      const paid = this.funding.get(p.symbol) ?? 0;
      const last = this.fundingReducedAt.get(key);
      if (paid > c.fundingBleedPct * p.notional && (last === undefined || this.now() - last > 86_400_000)) {
        this.fundingReducedAt.set(key, this.now());
        await this.reduceHalf(p, `funding paid ${paid.toFixed(4)} in 24h = ${pct(paid / p.notional)}% of position value > ${pct(c.fundingBleedPct)}%`);
      }
    }

    // forget bookkeeping for positions that no longer exist
    const live = new Set(snap.positions.map(positionKey));
    for (const k of this.roeReduced) if (!live.has(k)) this.roeReduced.delete(k);
    for (const k of this.fundingReducedAt.keys()) if (!live.has(k)) this.fundingReducedAt.delete(k);
  }

  /** Pre-trade gate. Must pass immediately before any order posts. */
  gate(c: Candidate): GateResult {
    const r = this.cfg;
    const no = (reason: string): GateResult => {
      this.interventions.record({ action: 'GATE_REJECT', symbol: c.symbol, cause: reason, details: { candidate: c.id } });
      return { ok: false, reason };
    };
    if (this.halted) return no(`trading halted: ${this.haltReason}`);
    const snap = this.latest;
    if (!snap || this.now() - snap.time > 3 * r.pollMs) return no('no fresh account snapshot');
    const mb = snap.marginBalance;
    if (!(mb > 0)) return no('margin balance is zero');

    if (snap.positions.some((p) => p.symbol === c.symbol)) return no(`already holding ${c.symbol}`);

    const totalIm = snap.positions.reduce((s, p) => s + p.initialMargin, 0) + c.initialMargin;
    if (totalIm / mb >= r.maxTotalExposurePct) {
      return no(`total exposure ${pct(totalIm / mb)}% of margin would reach the ${pct(r.maxTotalExposurePct)}% cap`);
    }
    if (c.initialMargin / mb > r.maxSinglePositionPct) {
      return no(`position margin ${pct(c.initialMargin / mb)}% of margin exceeds the ${pct(r.maxSinglePositionPct)}% single-position cap`);
    }
    const dists = [...snap.positions.map(liqDistance), c.liqDistancePct / 100];
    const minDist = Math.min(...dists);
    if (minDist <= r.minLiqDistancePct) {
      return no(`portfolio liquidation distance ${pct(minDist)}% is inside the ${pct(r.minLiqDistancePct)}% floor`);
    }
    for (const p of snap.positions) {
      if (p.side !== c.direction) continue;
      const corr = this.correlation(p.symbol, c.symbol);
      if ((corr === null || corr >= r.correlationThreshold) && !c.diversification) {
        return no(`${c.direction} ${c.symbol} shares the directional thesis of open ${p.side} ${p.symbol} (corr ${corr === null ? 'unknown' : corr.toFixed(2)}) with no diversification logic`);
      }
    }
    return { ok: true, reason: 'within exposure, concentration, liquidation-distance and thesis limits' };
  }

  // ---------------------------------------------------------------- actions

  private halt(reason: string): void {
    if (this.halted) return;
    this.halted = true;
    this.haltReason = reason;
    this.interventions.record({ action: 'HALT', cause: reason });
  }

  async flattenAll(cause: string, details: Record<string, unknown>, snap: AccountSnapshot): Promise<void> {
    const results = await Promise.all(
      snap.positions.map(async (p) => {
        try {
          await this.broker.cancelAll(p.symbol);
        } catch (e) {
          this.logger.log('error', 'risk', 'cancelAll failed during flatten', { symbol: p.symbol, error: String(e) });
        }
        try {
          const f = await this.broker.marketReduce(p.symbol, p.side, p.qty);
          return `${p.symbol} closed ${f.qty} @ ${f.avgPrice}`;
        } catch (e) {
          return `${p.symbol} FAILED: ${String(e)}`;
        }
      }),
    );
    this.interventions.record({ action: 'FLATTEN_ALL', cause, details: { ...details, positions: snap.positions.length }, result: results.join('; ') || 'no positions' });
  }

  private async close(p: PositionSnapshot, cause: string): Promise<void> {
    let result: string;
    try {
      await this.broker.cancelAll(p.symbol).catch(() => undefined);
      const f = await this.broker.marketReduce(p.symbol, p.side, p.qty);
      result = `closed ${f.qty} @ ${f.avgPrice}`;
    } catch (e) {
      result = `FAILED: ${String(e)}`;
    }
    this.interventions.record({ action: 'CLOSE', symbol: p.symbol, cause, details: snapshotDetails(p), result });
  }

  private async reduceHalf(p: PositionSnapshot, cause: string): Promise<void> {
    let result: string;
    try {
      const f = await this.broker.marketReduce(p.symbol, p.side, p.qty / 2);
      result = `reduced ${f.qty} @ ${f.avgPrice}`;
    } catch (e) {
      result = `FAILED: ${String(e)}`;
    }
    this.interventions.record({ action: 'REDUCE_HALF', symbol: p.symbol, cause, details: snapshotDetails(p), result });
  }
}

export function aggregateMarginRatio(ps: PositionSnapshot[]): number {
  const maint = ps.reduce((s, p) => s + p.maintMargin, 0);
  const eq = ps.reduce((s, p) => s + p.isolatedWallet + p.unrealizedPnl, 0);
  if (maint === 0) return 0;
  return eq > 0 ? maint / eq : Infinity;
}

function liqDistance(p: PositionSnapshot): number {
  if (!(p.liquidationPrice > 0)) return 1;
  return Math.abs(p.markPrice - p.liquidationPrice) / p.markPrice;
}

function positionKey(p: PositionSnapshot): string {
  return `${p.symbol}|${p.side}|${p.entryPrice}`;
}

function snapshotDetails(p: PositionSnapshot): Record<string, unknown> {
  return { side: p.side, qty: p.qty, entry: p.entryPrice, mark: p.markPrice, leverage: p.leverage, roe: p.roe, marginRatio: p.marginRatio };
}

function pct(x: number): string {
  return (x * 100).toFixed(2);
}
