import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aggregateMarginRatio, RiskAgent } from '../src/agents/risk.ts';
import { PaperBroker } from '../src/exec/paperBroker.ts';
import { InterventionLog, silentLogger } from '../src/log.ts';
import { MarketStore } from '../src/market/store.ts';
import type { Candidate, Side } from '../src/types.ts';
import { info, T0, testConfig } from './helpers.ts';

function setup(opts: { corr?: number | null } = {}) {
  const cfg = testConfig();
  const store = new MarketStore(cfg);
  let now = T0;
  for (const s of ['AUSDT', 'BUSDT', 'CUSDT']) {
    store.get(s).info = info(s);
    store.setMark(s, { markPrice: 100, fundingRate: 0, nextFundingTime: T0 + 3600_000, time: T0 });
  }
  const broker = new PaperBroker(store, { initialBalance: 10_000, feeRate: 0, slippageBps: 0 }, silentLogger, () => now);
  const log = new InterventionLog(null, silentLogger, () => now);
  const corr = opts.corr === undefined ? 0.9 : opts.corr;
  const risk = new RiskAgent(broker, cfg.risk, log, silentLogger, () => corr, () => now);
  const open = async (sym: string, side: Side, qty: number, lev: number) => {
    await broker.prepare(sym, lev);
    await broker.marketOpen(sym, side, qty);
  };
  const mark = (sym: string, px: number) => store.setMark(sym, { markPrice: px, fundingRate: 0, nextFundingTime: T0 + 3600_000, time: now });
  return { cfg, store, broker, log, risk, open, mark, advance: (ms: number) => (now += ms), now: () => now };
}

function candidate(over: Partial<Candidate> = {}): Candidate {
  return {
    id: 'c1',
    flag: { id: 'f', symbol: 'BUSDT', trigger: 'OI_SURGE', timestamp: T0, raw: {} },
    symbol: 'BUSDT',
    direction: 'LONG',
    entry: 100,
    entryZone: [99.9, 100.1],
    stop: 98,
    target: 105,
    leverage: 5,
    qty: 20,
    notional: 2000,
    initialMargin: 400,
    availableMargin: 10_000,
    sizePctOfAvailable: 4,
    liqPrice: 80,
    liqDistancePct: 20,
    wick3SigmaPct: 2,
    bufferAfterWickPct: 90,
    fees: { entry: 1, exitAtTarget: 1, exitAtStop: 1 },
    rrAfterFees: 2.4,
    funding: { rate: 0, nextFundingTime: T0, intervalHours: 8, holdingPastNext: 'NEUTRAL', amountPerInterval: 0 },
    thesis: { direction: 'LONG', trigger: 'OI_SURGE', note: '' },
    createdAt: T0,
    ...over,
  };
}

test('-15% unrealized → reduce by half, once; every intervention logged with timestamp and cause', async () => {
  const { broker, log, risk, open, mark } = setup();
  await open('AUSDT', 'LONG', 10, 10); // margin 100
  mark('AUSDT', 98.4); // -16 → -16% ROE
  await risk.tick();
  assert.equal(broker.positions.get('AUSDT')!.qty, 5);
  await risk.tick();
  assert.equal(broker.positions.get('AUSDT')!.qty, 5, 'no second halving at the same tier');
  const e = log.entries.filter((x) => x.action === 'REDUCE_HALF');
  assert.equal(e.length, 1);
  assert.match(e[0].cause, /-16\.00% ≤ -15\.00%/);
  assert.ok(!Number.isNaN(Date.parse(e[0].ts)));
});

test('-25% unrealized → market close regardless of thesis', async () => {
  const { broker, log, risk, open, mark } = setup();
  await open('AUSDT', 'LONG', 10, 10);
  mark('AUSDT', 97.4); // -26%
  await risk.tick();
  assert.equal(broker.positions.size, 0);
  assert.equal(log.entries.at(-1)!.action, 'CLOSE');
});

test('session drawdown ≥ 25% → flatten everything and halt new entries', async () => {
  const { broker, log, risk, open, mark } = setup();
  await risk.tick(); // session high = 10_000
  await open('AUSDT', 'LONG', 150, 10); // margin 1500
  await open('BUSDT', 'LONG', 150, 10);
  mark('AUSDT', 91);
  mark('BUSDT', 91); // -1350 each → -27% equity
  await risk.tick();
  assert.equal(broker.positions.size, 0);
  assert.ok(risk.halted);
  assert.deepEqual(log.entries.map((e) => e.action), ['HALT', 'FLATTEN_ALL']);
  assert.match(log.entries[1].result!, /AUSDT closed .*BUSDT closed/);
  const g = risk.gate(candidate({ symbol: 'CUSDT' }));
  assert.equal(g.ok, false);
  assert.match(g.reason, /halted/);
});

test('any position margin ratio ≥ 40% → flatten everything', async () => {
  const { broker, log, risk, open, mark } = setup();
  await open('AUSDT', 'LONG', 100, 20); // margin 500
  await open('BUSDT', 'SHORT', 5, 5);
  mark('AUSDT', 95.6); // eq 60, maint 38.2 → MR 0.64; drawdown only 4.4%
  await risk.tick();
  assert.equal(broker.positions.size, 0);
  assert.equal(log.entries.find((e) => e.action === 'FLATTEN_ALL')?.cause.includes('margin ratio'), true);
});

test('aggregate margin ratio in warning tier → close most leveraged position first', async () => {
  const { broker, log, risk, open, mark } = setup();
  await open('AUSDT', 'LONG', 100, 20); // MR at 96 → 38.4/100 = 0.384
  await open('BUSDT', 'LONG', 50, 10); //  MR at 92 → 18.4/100 = 0.184
  mark('AUSDT', 96);
  mark('BUSDT', 92); // aggregate = 56.8 / 200 = 0.284
  const snap = await broker.snapshot();
  assert.ok(aggregateMarginRatio(snap.positions) >= 0.25);
  assert.ok(snap.positions.every((p) => p.marginRatio < 0.4));
  await risk.tick();
  assert.ok(!broker.positions.has('AUSDT'), 'the 20x position goes first');
  assert.ok(broker.positions.has('BUSDT'));
  assert.match(log.entries.at(-1)!.cause, /aggregate margin ratio .* most leveraged \(20x\)/);
});

test('funding paid > 2% of position value in 24h → reduce by half', async () => {
  const { broker, log, risk, open, now } = setup();
  await open('AUSDT', 'SHORT', 10, 5); // notional 1000
  broker.income.push({ time: now() - 3600_000, symbol: 'AUSDT', amount: -12 }, { time: now() - 600_000, symbol: 'AUSDT', amount: -9 });
  await risk.pollFunding();
  await risk.tick();
  assert.equal(broker.positions.get('AUSDT')!.qty, 5);
  assert.match(log.entries.at(-1)!.cause, /funding paid 21\.0000 in 24h/);
});

test('pre-trade gate: concentration, exposure, liquidation distance, thesis', async () => {
  const { risk, open, advance } = setup();
  await risk.tick();
  assert.equal(risk.gate(candidate()).ok, true);
  assert.match(risk.gate(candidate({ initialMargin: 1600 })).reason, /single-position cap/);
  assert.match(risk.gate(candidate({ liqDistancePct: 4 })).reason, /liquidation distance/);

  await open('AUSDT', 'LONG', 175, 5); // initial margin 3500 = 35%
  await risk.tick();
  assert.match(risk.gate(candidate({ direction: 'SHORT', stop: 102, target: 95, initialMargin: 600 })).reason, /total exposure/);
  // same direction + correlated → rejected; explicit diversification → allowed
  assert.match(risk.gate(candidate({ initialMargin: 100 })).reason, /shares the directional thesis/);
  assert.equal(risk.gate(candidate({ initialMargin: 100, diversification: 'idiosyncratic catalyst, beta-hedged' })).ok, true);
  // opposite direction → fine
  assert.equal(risk.gate(candidate({ initialMargin: 100, direction: 'SHORT', stop: 102, target: 95 })).ok, true);
  assert.match(risk.gate(candidate({ symbol: 'AUSDT' })).reason, /already holding/);

  advance(60_000);
  assert.match(risk.gate(candidate()).reason, /no fresh account snapshot/);
});

test('uncorrelated same-direction positions pass the thesis check', async () => {
  const { risk, open } = setup({ corr: 0.1 });
  await open('AUSDT', 'LONG', 10, 5);
  await risk.tick();
  assert.equal(risk.gate(candidate()).ok, true);
});

test('halted agent keeps flattening positions that survived a failed order', async () => {
  const { broker, risk, open, mark, log } = setup();
  await risk.tick();
  await open('AUSDT', 'LONG', 280, 10); // margin 2800
  mark('AUSDT', 90.5); // -2660 → 26.6% drawdown
  const real = broker.marketReduce.bind(broker);
  let fail = true;
  broker.marketReduce = async (...a) => {
    if (fail) throw new Error('exchange timeout');
    return real(...a);
  };
  await risk.tick();
  assert.ok(broker.positions.has('AUSDT'));
  assert.match(log.entries.at(-1)!.result!, /FAILED: Error: exchange timeout/);
  fail = false;
  await risk.tick();
  assert.equal(broker.positions.size, 0);
});
