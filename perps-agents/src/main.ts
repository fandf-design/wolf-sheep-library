import { Analyst } from './agents/analyst.ts';
import { RiskAgent } from './agents/risk.ts';
import { Scout } from './agents/scout.ts';
import { Verifier } from './agents/verifier.ts';
import { BinanceMarketData } from './binance/marketData.ts';
import { WeightLimiter } from './binance/ratelimit.ts';
import { BinanceRest } from './binance/rest.ts';
import { loadConfig } from './config.ts';
import { BinanceBroker } from './exec/binanceBroker.ts';
import { Executor } from './exec/executor.ts';
import { PaperBroker } from './exec/paperBroker.ts';
import { consoleLogger, InterventionLog } from './log.ts';
import { LiveFeed } from './market/feed.ts';
import { MarketStore } from './market/store.ts';
import { Pipeline } from './pipeline.ts';
import type { Broker } from './types.ts';

async function main() {
  const cfg = loadConfig(process.argv.slice(2), process.env);
  const logger = consoleLogger();
  logger.log('info', 'main', 'starting', { mode: cfg.mode, symbols: cfg.symbols, rest: cfg.endpoints.rest });

  const limiter = new WeightLimiter(cfg.rateLimit.weightPerMinute, cfg.rateLimit.normalCeilingPct, cfg.rateLimit.riskCeilingPct);
  const rest = new BinanceRest({ baseUrl: cfg.endpoints.rest, limiter, apiKey: cfg.apiKey, apiSecret: cfg.apiSecret });
  await rest.syncTime();
  const data = new BinanceMarketData(rest);
  const store = new MarketStore(cfg);

  let broker: Broker;
  let paper: PaperBroker | null = null;
  if (cfg.mode === 'paper') {
    paper = new PaperBroker(store, { initialBalance: cfg.paper.initialBalance, feeRate: cfg.takerFee, slippageBps: cfg.paper.slippageBps }, logger);
    broker = paper;
  } else {
    const b = new BinanceBroker(cfg.mode, rest, data, logger);
    await b.assertOneWayMode();
    broker = b;
  }

  // Risk agent comes up first and runs on its own clock. It never waits for the scout.
  const interventions = new InterventionLog(cfg.logDir, logger);
  const risk = new RiskAgent(broker, cfg.risk, interventions, logger, (a, b) => store.correlation(a, b));
  await risk.start();

  const analyst = new Analyst(store, cfg, () => risk.availableMargin());
  const verifier = new Verifier(data, cfg);
  const pipeline = new Pipeline(analyst, verifier, risk, new Executor(broker, logger), logger);
  const scout = new Scout(store, cfg.scout, (flag) => void pipeline.handle(flag));

  const feed = new LiveFeed(cfg, data, store, logger, {
    onMark: (sym, m) => {
      paper?.onMark(sym, m);
      scout.onMark(sym);
    },
    onKlineClosed: (sym, interval) => {
      if (interval === '15m') scout.onKlineClosed(sym);
    },
    onOi: (sym) => scout.onOi(sym),
  });
  await feed.bootstrap();
  feed.start();

  const shutdown = () => {
    logger.log('info', 'main', 'shutting down — open positions keep their exchange-side stops; risk monitor stops now');
    feed.stop();
    risk.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  process.stderr.write(`fatal: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
