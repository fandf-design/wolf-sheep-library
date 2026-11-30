import type { Analyst } from './agents/analyst.ts';
import type { RiskAgent } from './agents/risk.ts';
import type { Verifier } from './agents/verifier.ts';
import type { Executor } from './exec/executor.ts';
import type { Logger } from './log.ts';
import type { Flag } from './types.ts';

export type Outcome =
  | { stage: 'analyst'; line: string }
  | { stage: 'verifier'; decision: 'REJECT'; reason: string }
  | { stage: 'risk'; reason: string }
  | { stage: 'executed'; ok: boolean; decision: 'APPROVE' | 'MODIFY'; reason: string }
  | { stage: 'busy' }
  | { stage: 'error'; error: string };

/** Scout flag → Analyst → Verifier → Risk gate → Executor. One candidate per symbol at a time. */
export class Pipeline {
  private readonly analyst: Analyst;
  private readonly verifier: Verifier;
  private readonly risk: RiskAgent;
  private readonly executor: Executor;
  private readonly logger: Logger;
  private readonly inFlight = new Set<string>();

  constructor(analyst: Analyst, verifier: Verifier, risk: RiskAgent, executor: Executor, logger: Logger) {
    this.analyst = analyst;
    this.verifier = verifier;
    this.risk = risk;
    this.executor = executor;
    this.logger = logger;
  }

  async handle(flag: Flag): Promise<Outcome> {
    if (this.inFlight.has(flag.symbol)) return { stage: 'busy' };
    this.inFlight.add(flag.symbol);
    try {
      this.logger.log('info', 'scout', 'flag', { ...flag });

      const a = this.analyst.analyze(flag);
      if (!a.ok) {
        this.logger.log('info', 'analyst', a.line);
        return { stage: 'analyst', line: a.line };
      }
      this.logger.log('info', 'analyst', 'candidate', { ...a.candidate, flag: a.candidate.flag.id });

      const v = await this.verifier.verify(a.candidate);
      this.logger.log('info', 'verifier', v.decision, { candidate: a.candidate.id, reason: v.reason, mismatches: v.mismatches });
      if (v.decision === 'REJECT' || !v.candidate) return { stage: 'verifier', decision: 'REJECT', reason: v.reason };

      const g = this.risk.gate(v.candidate);
      if (!g.ok) return { stage: 'risk', reason: g.reason };

      const ok = await this.executor.execute(v.candidate);
      return { stage: 'executed', ok, decision: v.decision, reason: v.reason };
    } catch (e) {
      this.logger.log('error', 'pipeline', 'handling failed', { flag: flag.id, error: String(e) });
      return { stage: 'error', error: String(e) };
    } finally {
      this.inFlight.delete(flag.symbol);
    }
  }
}
