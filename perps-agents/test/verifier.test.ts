import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Analyst } from '../src/agents/analyst.ts';
import { Verifier } from '../src/agents/verifier.ts';
import { rrAfterFees } from '../src/math/perp.ts';
import type { Candidate } from '../src/types.ts';
import { barsFromCloses, book, FakeMarketData, scenario } from './helpers.ts';

function setup() {
  const s = scenario();
  const r = new Analyst(s.store, s.cfg, () => 5000, () => s.now).analyze({
    id: 'f1', symbol: s.symbol, trigger: 'OI_SURGE', timestamp: s.now - 60_000, raw: { priceChangePct: 1 },
  });
  assert.ok(r.ok);
  const data = new FakeMarketData(s.store);
  const v = new Verifier(data, s.cfg, () => s.now);
  return { s, c: r.candidate, data, v };
}

test('approves a clean candidate after fetching its own data', async () => {
  const { c, data, v } = setup();
  const out = await v.verify(c);
  assert.equal(out.decision, 'APPROVE', out.reason);
  assert.ok(!out.reason.includes('\n'));
  for (const k of ['info', 'mark', 'klines:15m', 'klines:1m', 'depth', 'oiHist', 'funding']) assert.ok(data.calls.includes(k), k);
});

test('stateless: verifying the same candidate twice gives the same answer', async () => {
  const { c, v } = setup();
  const a = await v.verify(c);
  const b = await v.verify(c);
  assert.deepEqual(a, b);
});

test('rejects with the specific mismatch when analyst numbers diverge by more than 1%', async () => {
  const { c, v } = setup();
  const bad: Candidate = { ...c, liqPrice: c.liqPrice * 1.02 };
  const out = await v.verify(bad);
  assert.equal(out.decision, 'REJECT');
  assert.match(out.reason, /liqPrice analyst .* vs verifier .*Δ1\.9/);
  const fees: Candidate = { ...c, fees: { ...c.fees, exitAtStop: c.fees.exitAtStop * 0.95 } };
  const out2 = await v.verify(fees);
  assert.equal(out2.decision, 'REJECT');
  assert.ok(out2.mismatches?.some((m) => m.startsWith('fees.exitAtStop')));
  // within tolerance passes
  const ok = await v.verify({ ...c, liqPrice: c.liqPrice * 1.005 });
  assert.equal(ok.decision, 'APPROVE');
});

test('rejects a stop on the wrong side of entry', async () => {
  const { c, v } = setup();
  const out = await v.verify({ ...c, stop: c.entry + 1 });
  assert.equal(out.decision, 'REJECT');
  assert.match(out.reason, /wrong side/);
});

test('rejects stale signals', async () => {
  const { s, c, data, v } = setup();
  data.overrides.mark = { ...s.mark, markPrice: c.entryZone[1] + 0.5 };
  assert.match((await v.verify(c)).reason, /left the entry zone/);

  data.overrides.mark = undefined;
  const old = { ...c, flag: { ...c.flag, timestamp: s.now - 30 * 60_000 } };
  assert.match((await v.verify(old)).reason, /min old/);

  data.overrides.k1m = barsFromCloses([c.entry, c.target + 0.1, c.entry], s.now - 3 * 60_000, 60_000);
  assert.match((await v.verify(c)).reason, /already traded the target/);
});

test('stop inside swing low is rejected on structure grounds when the math is consistent', async () => {
  const { s, c } = setup();
  const stop = Number((c.stop + 0.3).toFixed(2));
  const moved: Candidate = {
    ...c,
    stop,
    fees: { ...c.fees, exitAtStop: c.qty * stop * s.cfg.takerFee },
    rrAfterFees: rrAfterFees({ qty: c.qty, entry: c.entry, stop, target: c.target, feeRate: s.cfg.takerFee }),
  };
  const out = await new Verifier(new FakeMarketData(s.store), s.cfg, () => s.now).verify(moved);
  assert.equal(out.decision, 'REJECT');
  assert.match(out.reason, /inside recent swing low/);
});

test('rejects when OI rises while price moves against the position', async () => {
  const { s, c, data, v } = setup();
  data.overrides.oiHist = [
    { time: s.now - 15 * 60_000, oi: 1000, price: c.entry * 1.01 },
    { time: s.now, oi: 1050, price: c.entry },
  ];
  assert.match((await v.verify(c)).reason, /Open interest rose/);
});

test('rejects when funding keeps rising against a position that pays it', async () => {
  const { s, c, data, v } = setup();
  data.overrides.mark = { ...s.mark, fundingRate: 0.0004 };
  data.overrides.funding = [{ time: 1, rate: 0.0001 }, { time: 2, rate: 0.0002 }, { time: 3, rate: 0.0003 }];
  assert.match((await v.verify(c)).reason, /Funding has risen/);
});

test('downsizes when the order would move price more than 0.5%', async () => {
  const { s, c, data, v } = setup();
  // levels every 0.1%, 10 contracts each: 0.5% cap → 5 levels → 50 contracts (< the ~71.6 requested)
  data.overrides.depth = book(s.mark.markPrice, 30, 0.001, 10);
  assert.ok(c.qty > 50);
  const out = await v.verify(c);
  assert.equal(out.decision, 'MODIFY', out.reason);
  assert.equal(out.candidate!.qty, 50);
  assert.ok(out.candidate!.initialMargin < c.initialMargin);
  assert.match(out.reason, /Downsized/);
});

test('kills the candidate when the book is too thin to downsize meaningfully', async () => {
  const { s, c, data, v } = setup();
  data.overrides.depth = book(s.mark.markPrice, 30, 0.001, 2);
  const out = await v.verify(c);
  assert.equal(out.decision, 'REJECT');
  assert.match(out.reason, /Book too thin/);
});
