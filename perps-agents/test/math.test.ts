import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LiquidationHeatmap } from '../src/math/heatmap.ts';
import { keyLevels, recentProtectiveSwing, swings } from '../src/math/levels.ts';
import { impactPct, maxQtyWithinImpact, walk } from '../src/math/orderbook.ts';
import { fundingPerInterval, liquidationPrice, maintenanceMargin, rrAfterFees, stopOnCorrectSide, unrealizedPnl } from '../src/math/perp.ts';
import { decimalsOf, quantile, relDiff, roundDown } from '../src/math/stats.ts';
import { BRACKETS, barsFromCloses, book, H1, M15, T0 } from './helpers.ts';

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);

test('isolated liquidation price: long and short closed form', () => {
  const b = [{ notionalFloor: 0, notionalCap: 1e9, maintMarginRatio: 0.005, cum: 0, maxLeverage: 100 }];
  close(liquidationPrice({ side: 'LONG', qty: 1, entry: 100, leverage: 10, brackets: b }), (100 * 0.9) / 0.995);
  close(liquidationPrice({ side: 'SHORT', qty: 1, entry: 100, leverage: 10, brackets: b }), (100 * 1.1) / 1.005);
});

test('at the liquidation price, isolated equity equals maintenance margin (incl. cum)', () => {
  for (const side of ['LONG', 'SHORT'] as const) {
    for (const [qty, entry, lev] of [[1, 100, 10], [800, 100, 5], [12_000, 100, 3]] as const) {
      const lp = liquidationPrice({ side, qty, entry, leverage: lev, brackets: BRACKETS });
      const equity = (qty * entry) / lev + unrealizedPnl(side, qty, entry, lp);
      // bracket chosen by entry notional, so evaluate maint with that bracket at the liq notional
      const br = BRACKETS.find((x) => qty * entry >= x.notionalFloor && qty * entry < x.notionalCap)!;
      close(equity, qty * lp * br.maintMarginRatio - br.cum, 1e-9);
    }
  }
});

test('maintenance margin uses bracket cum', () => {
  close(maintenanceMargin(100_000, BRACKETS), 100_000 * 0.005 - 50);
});

test('RR after fees', () => {
  // reward = 10 - 0.001*(100+110) = 9.79; risk = 5 + 0.001*(100+95) = 5.195
  close(rrAfterFees({ qty: 1, entry: 100, stop: 95, target: 110, feeRate: 0.001 }), 9.79 / 5.195);
  close(rrAfterFees({ qty: 1, entry: 100, stop: 105, target: 90, feeRate: 0.001 }), (10 - 0.19) / (5 + 0.205));
});

test('funding sign: longs pay positive funding, shorts earn it', () => {
  assert.equal(fundingPerInterval('LONG', 1000, 0.0001), 0.1);
  assert.equal(fundingPerInterval('SHORT', 1000, 0.0001), -0.1);
  assert.equal(fundingPerInterval('SHORT', 1000, -0.0002), 0.2);
});

test('stop side', () => {
  assert.ok(stopOnCorrectSide('LONG', 100, 95, 110));
  assert.ok(!stopOnCorrectSide('LONG', 100, 101, 110));
  assert.ok(stopOnCorrectSide('SHORT', 100, 105, 90));
  assert.ok(!stopOnCorrectSide('SHORT', 100, 95, 90));
});

test('stats helpers', () => {
  close(quantile([1, 2, 3, 4, 5], 0.9), 4.6);
  assert.equal(roundDown(0.1239, 0.001), 0.123);
  assert.equal(roundDown(71.56599, 0.001), 71.565);
  assert.equal(roundDown(0.3, 0.1), 0.3); // no float drift down to 0.2
  assert.equal(decimalsOf(0.00001), 5);
  assert.equal(decimalsOf(1), 0);
  close(relDiff(100, 101), 1 / 101);
});

test('order book walk, impact and max size', () => {
  const b = book(100, 10, 0.001, 5); // asks at 100.05, 100.15, ... 5 each
  const w = walk(b, 'LONG', 12);
  assert.equal(w.filledQty, 12);
  close(w.worstPrice, 100 * (1 + 0.001 * 2.5));
  close(impactPct(b, 'LONG', 12), 0.0025);
  assert.equal(impactPct(b, 'LONG', 51), Infinity);
  assert.equal(maxQtyWithinImpact(b, 'LONG', 0.005), 25); // levels at 0.05..0.45%
  assert.equal(maxQtyWithinImpact(b, 'SHORT', 0.002), 10);
});

test('swings have no look-ahead and protective swing is the most recent one', () => {
  const k = barsFromCloses([10, 9, 8, 9, 10, 11, 10, 9, 7, 9, 10, 11, 12], T0, M15, { wickPct: 0 });
  const s = swings(k, 2);
  assert.deepEqual(s.map((x) => [x.kind, x.index]), [['LOW', 2], ['HIGH', 5], ['LOW', 8]]);
  assert.equal(recentProtectiveSwing(k, 2, 'LONG', 12)?.price, 7);
  assert.equal(recentProtectiveSwing(k, 2, 'LONG', 7.5)?.index, 8); // 7 < 7.5
  assert.equal(recentProtectiveSwing(k, 2, 'SHORT', 10)?.price, 11);
  // last two bars can never be swings
  assert.ok(s.every((x) => x.index <= k.length - 3));
});

test('key levels include previous UTC day high/low', () => {
  const k = barsFromCloses(Array.from({ length: 48 }, (_, i) => 100 + (i < 24 ? i : 48 - i)), Date.UTC(2026, 10, 1), H1, { wickPct: 0 });
  const lv = keyLevels(k, 3);
  assert.ok(lv.some((l) => l.source === 'prev_day_high' && l.price === 123));
  assert.ok(lv.some((l) => l.source === 'prev_day_low' && l.price === 100));
});

test('heatmap places leveraged liquidations, finds clusters, and wipes traded levels', () => {
  const h = new LiquidationHeatmap(0.0005, [50], [1]);
  h.applyOiChange(1_000_000, 100, 0.005);
  // long liq ≈ 100*(1-0.02+0.005) = 98.5 ; short ≈ 101.5
  const cl = h.clusters(100, 0.02, 0.0025, 100_000);
  assert.equal(cl.length, 2);
  for (const c of cl) {
    close(c.notional, 500_000, 1e-9);
    assert.ok(Math.abs(c.price - (c.side === 'LONG_LIQS' ? 98.5 : 101.5)) < 0.3, `${c.side} at ${c.price}`);
  }
  h.applyOiChange(-500_000, 100, 0.005); // half the OI closed
  close(h.total(), 500_000, 1e-9);
  h.consume(98.3, 100.2); // traded down through 98.5 → long liqs gone, short liqs untouched
  assert.equal(h.long.size, 0);
  assert.ok(h.short.size > 0);
  assert.equal(h.clusters(100, 0.01, 0.0025, 1).length, 0); // 101.5 is outside ±1%
});
