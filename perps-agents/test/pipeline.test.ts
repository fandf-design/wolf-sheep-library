import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Analyst } from '../src/agents/analyst.ts';
import { RiskAgent } from '../src/agents/risk.ts';
import { Verifier } from '../src/agents/verifier.ts';
import { Executor } from '../src/exec/executor.ts';
import { PaperBroker } from '../src/exec/paperBroker.ts';
import { InterventionLog, silentLogger } from '../src/log.ts';
import { Pipeline } from '../src/pipeline.ts';
import type { Flag } from '../src/types.ts';
import { book, FakeMarketData, scenario } from './helpers.ts';

function rig() {
  const s = scenario();
  const broker = new PaperBroker(s.store, { initialBalance: 5_000, feeRate: s.cfg.takerFee, slippageBps: 0 }, silentLogger, () => s.now);
  const log = new InterventionLog(null, silentLogger, () => s.now);
  const risk = new RiskAgent(broker, s.cfg.risk, log, silentLogger, () => null, () => s.now);
  const data = new FakeMarketData(s.store);
  const pipe = new Pipeline(
    new Analyst(s.store, s.cfg, () => risk.availableMargin(), () => s.now),
    new Verifier(data, s.cfg, () => s.now),
    risk,
    new Executor(broker, silentLogger),
    silentLogger,
  );
  const flag: Flag = { id: 'f1', symbol: s.symbol, trigger: 'OI_SURGE', timestamp: s.now - 30_000, raw: { priceChangePct: 0.8, oiChangePct: 17 } };
  return { s, broker, risk, pipe, data, flag, log };
}

test('flag → candidate → verified → gated → executed with a protective bracket', async () => {
  const { broker, risk, pipe, flag } = rig();
  await risk.tick();
  const out = await pipe.handle(flag);
  assert.equal(out.stage, 'executed', JSON.stringify(out));
  const p = broker.positions.get(flag.symbol)!;
  assert.equal(p.side, 'LONG');
  assert.ok(p.stop! < p.entry && p.target! > p.entry);
  // within risk limits on the post-trade snapshot
  await risk.tick();
  const snap = risk.latest!;
  assert.ok(snap.positions[0].initialMargin / snap.marginBalance <= 0.15 + 1e-9);
});

test('verifier modification flows through: thin book → smaller position', async () => {
  const { s, broker, risk, pipe, flag, data } = rig();
  data.overrides.depth = book(s.mark.markPrice, 30, 0.001, 10); // 5 levels within 0.5% → 50 fits
  await risk.tick();
  const out = await pipe.handle(flag);
  assert.equal(out.stage, 'executed');
  if (out.stage === 'executed') assert.equal(out.decision, 'MODIFY');
  assert.equal(broker.positions.get(flag.symbol)!.qty, 50);
});

test('risk gate blocks execution after a halt', async () => {
  const { broker, risk, pipe, flag, log } = rig();
  await risk.tick();
  risk.halted = true;
  risk.haltReason = 'test';
  const out = await pipe.handle(flag);
  assert.equal(out.stage, 'risk');
  assert.equal(broker.positions.size, 0);
  assert.equal(log.entries.at(-1)!.action, 'GATE_REJECT');
});

test('a failed protective bracket closes the position immediately', async () => {
  const { broker, risk, pipe, flag } = rig();
  await risk.tick();
  broker.placeBracket = async () => {
    throw new Error('algo order rejected');
  };
  const out = await pipe.handle(flag);
  assert.equal(out.stage, 'executed');
  if (out.stage === 'executed') assert.equal(out.ok, false);
  assert.equal(broker.positions.size, 0);
});

test('paper broker: stop triggers on mark, funding settles at rollover', async () => {
  const { s, broker, risk, pipe, flag } = rig();
  await risk.tick();
  await pipe.handle(flag);
  const p = broker.positions.get(flag.symbol)!;
  const qty = p.qty;
  // funding rollover with positive rate: long pays
  broker.onMark(flag.symbol, { ...s.mark });
  broker.onMark(flag.symbol, { ...s.mark, fundingRate: 0.0001, nextFundingTime: s.mark.nextFundingTime + 8 * 3600_000 });
  assert.equal(broker.income.length, 1);
  assert.ok(broker.income[0].amount < 0);
  const paid = (await broker.fundingPaid24h(s.now)).get(flag.symbol)!;
  assert.ok(Math.abs(paid - 0.0001 * qty * s.mark.markPrice) < 1e-9);
  // stop
  s.store.setMark(flag.symbol, { ...s.mark, markPrice: p.stop! - 0.01 });
  broker.onMark(flag.symbol, s.store.get(flag.symbol).mark!);
  await new Promise((r) => setImmediate(r));
  assert.equal(broker.positions.size, 0);
});
