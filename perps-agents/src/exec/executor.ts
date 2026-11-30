import type { Logger } from '../log.ts';
import type { Broker, Candidate } from '../types.ts';

/**
 * Places an approved, gate-passed candidate: isolated margin + leverage, market entry,
 * then a reduce-only stop and target. If the protective stop can't be placed the position is
 * closed immediately — nothing is ever left open without a stop.
 */
export class Executor {
  private readonly broker: Broker;
  private readonly logger: Logger;

  constructor(broker: Broker, logger: Logger) {
    this.broker = broker;
    this.logger = logger;
  }

  async execute(c: Candidate): Promise<boolean> {
    await this.broker.prepare(c.symbol, c.leverage);
    const fill = await this.broker.marketOpen(c.symbol, c.direction, c.qty);
    this.logger.log('info', 'executor', 'entry filled', { candidate: c.id, symbol: c.symbol, side: c.direction, qty: fill.qty, price: fill.avgPrice });
    try {
      await this.broker.placeBracket(c.symbol, c.direction, c.stop, c.target);
      this.logger.log('info', 'executor', 'bracket placed', { symbol: c.symbol, stop: c.stop, target: c.target });
      return true;
    } catch (e) {
      this.logger.log('critical', 'executor', 'bracket failed — closing unprotected position', { symbol: c.symbol, error: String(e) });
      try {
        await this.broker.marketReduce(c.symbol, c.direction, fill.qty);
      } catch (e2) {
        this.logger.log('critical', 'executor', 'emergency close failed; risk agent will act next tick', { symbol: c.symbol, error: String(e2) });
      }
      return false;
    }
  }
}
