import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Analyst, directionFor } from '../src/agents/analyst.ts';
import { liquidationPrice, rrAfterFees } from '../src/math/perp.ts';
import type { Flag } from '../src/types.ts';
import { scenario } from './helpers.ts';

function flag(s: ReturnType<typeof scenario>, over: Partial<Flag> = {}): Flag {
  return { id: 'f1', symbol: s.symbol, trigger: 'OI_SURGE', timestamp: s.now, raw: { priceChangePct: 1.2 }, ...over };
}

test('candidate satisfies sizing, buffer, RR and funding rules', () => {
  const s = scenario({ fundingRate: 0.0003 });
  const avail = 5000;
  const r = new Analyst(s.store, s.cfg, () => avail, () => s.now).analyze(flag(s));
  assert.ok(r.ok, !r.ok ? r.line : '');
  const c = r.candidate;
  const a = s.cfg.analyst;

  assert.equal(c.direction, 'LONG');
  assert.ok(c.stop < c.entry && c.entry < c.target);
  assert.ok(c.entryZone[0] <= c.entry && c.entry <= c.entryZone[1]);
  // % of AVAILABLE margin, capped at 15%
  assert.equal(c.availableMargin, avail);
  assert.ok(Math.abs(c.sizePctOfAvailable - (c.initialMargin / avail) * 100) < 1e-9);
  assert.ok(c.initialMargin <= avail * a.maxPositionMarginPct + 1e-9);
  // loss at stop (incl. fees) within the risk budget
  const lossAtStop = c.qty * (c.entry - c.stop) + c.fees.entry + c.fees.exitAtStop;
  assert.ok(lossAtStop <= avail * a.riskPerTradePct + 1e-6, `loss ${lossAtStop}`);
  // 3σ wick leaves ≥ 30% of the liquidation distance
  assert.ok(c.wick3SigmaPct <= 0.7 * c.liqDistancePct);
  assert.ok(c.bufferAfterWickPct >= 30);
  // liquidation is the exchange formula
  assert.equal(c.liqPrice, liquidationPrice({ side: 'LONG', qty: c.qty, entry: c.entry, leverage: c.leverage, brackets: s.store.get(s.symbol).info!.brackets }));
  assert.ok(c.stop > c.liqPrice);
  // RR after fees
  assert.ok(c.rrAfterFees >= 1.5);
  assert.equal(c.rrAfterFees, rrAfterFees({ qty: c.qty, entry: c.entry, stop: c.stop, target: c.target, feeRate: s.cfg.takerFee }));
  // funding note: long paying positive funding
  assert.equal(c.funding.holdingPastNext, 'COSTS');
  assert.ok(Math.abs(c.funding.amountPerInterval - 0.0003 * c.notional) < 1e-9);
  // lowest leverage that fits: one step lower must exceed the margin cap at full risk size
  if (c.leverage > 1) assert.ok(c.notional / (c.leverage - 1) > avail * a.maxPositionMarginPct);
});

test('sizing follows available margin, not equity', () => {
  const s = scenario();
  const small = new Analyst(s.store, s.cfg, () => 1000, () => s.now).analyze(flag(s));
  const big = new Analyst(s.store, s.cfg, () => 4000, () => s.now).analyze(flag(s));
  assert.ok(small.ok && big.ok);
  assert.ok(Math.abs(big.candidate.qty / small.candidate.qty - 4) < 0.01);
});

test('rejects with one line when RR after fees is under 1.5', () => {
  const s = scenario();
  // cluster target barely above entry → tiny reward
  const r = new Analyst(s.store, s.cfg, () => 5000, () => s.now).analyze(
    flag(s, { trigger: 'LIQ_CLUSTER', raw: { clusterPrice: s.mark.markPrice * 1.002 } }),
  );
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.line, /RR after fees .* < 1\.5 — rejected\./);
    assert.ok(!r.line.includes('\n'));
  }
});

test('rejects when no leverage keeps a 30% buffer above exchange minimums', () => {
  const s = scenario();
  s.store.get(s.symbol).info!.minNotional = 1e9;
  const r = new Analyst(s.store, s.cfg, () => 5000, () => s.now).analyze(flag(s));
  assert.equal(r.ok, false);
});

test('short funding fade earns funding', () => {
  const s = scenario({ fundingRate: 0.002 });
  const k = s.store.get(s.symbol).k15;
  // rebuild a falling market: mirror price so a swing high sits just above
  for (const b of k) {
    const m = (x: number) => 200 - x;
    Object.assign(b, { open: m(b.open), close: m(b.close), high: m(b.low), low: m(b.high) });
  }
  for (const b of s.store.get(s.symbol).k1h) {
    const m = (x: number) => 200 - x;
    Object.assign(b, { open: m(b.open), close: m(b.close), high: m(b.low), low: m(b.high) });
  }
  s.store.setMark(s.symbol, { ...s.mark, markPrice: Number((200 - s.mark.markPrice).toFixed(2)) });
  const f = flag(s, { trigger: 'FUNDING_EXTREME', raw: { fundingRate: 0.002 } });
  assert.equal(directionFor(f, 101), 'SHORT');
  const r = new Analyst(s.store, s.cfg, () => 5000, () => s.now).analyze(f);
  assert.ok(r.ok, !r.ok ? r.line : '');
  assert.equal(r.candidate.direction, 'SHORT');
  assert.ok(r.candidate.stop > r.candidate.entry && r.candidate.target < r.candidate.entry);
  assert.equal(r.candidate.funding.holdingPastNext, 'EARNS');
});
