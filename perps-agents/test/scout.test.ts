import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectLevelBreak, detectOiSurge, Scout } from '../src/agents/scout.ts';
import { MarketStore } from '../src/market/store.ts';
import type { Flag } from '../src/types.ts';
import { barsFromCloses, info, M15, T0, testConfig } from './helpers.ts';

const MIN = 60_000;

function setup() {
  const cfg = testConfig();
  const store = new MarketStore(cfg);
  store.get('XUSDT').info = info('XUSDT');
  let now = T0;
  const flags: Flag[] = [];
  const scout = new Scout(store, cfg.scout, (f) => flags.push(f), () => now);
  return { cfg, store, scout, flags, setNow: (t: number) => (now = t) };
}

test('OI surge fires above 15% in 15 minutes with raw numbers, not at 14%', () => {
  const cfg = testConfig().scout;
  const series = [0, 5, 10, 15].map((m, i) => ({ time: T0 + m * MIN, oi: [1000, 1040, 1100, 1160][i], price: 100 + i }));
  const r = detectOiSurge(series, T0 + 15 * MIN, cfg);
  assert.ok(r);
  assert.equal(r.oiChangePct, 16);
  assert.equal(r.priceChangePct, 3);
  series[3].oi = 1140;
  assert.equal(detectOiSurge(series, T0 + 15 * MIN, cfg), null);
});

test('OI surge needs a sample near the window start (no false surge from a gap)', () => {
  const cfg = testConfig().scout;
  const series = [{ time: T0, oi: 1000, price: 100 }, { time: T0 + 60 * MIN, oi: 2000, price: 100 }];
  assert.equal(detectOiSurge(series, T0 + 60 * MIN, cfg), null);
});

test('scout emits one flag per surge and respects the cooldown; silence otherwise', () => {
  const { store, scout, flags, setNow } = setup();
  for (let m = 0; m <= 10; m++) {
    store.addOi('XUSDT', { time: T0 + m * MIN, oi: 1000, price: 100 });
    setNow(T0 + m * MIN);
    scout.onOi('XUSDT');
  }
  assert.equal(flags.length, 0, 'flat OI → no output');
  for (let m = 11; m <= 20; m++) {
    store.addOi('XUSDT', { time: T0 + m * MIN, oi: 1000 + (m - 10) * 30, price: 100 });
    setNow(T0 + m * MIN);
    scout.onOi('XUSDT');
  }
  const surges = flags.filter((f) => f.trigger === 'OI_SURGE');
  assert.equal(surges.length, 1);
  const f = surges[0];
  assert.equal(f.symbol, 'XUSDT');
  assert.equal(typeof f.timestamp, 'number');
  assert.ok(Number(f.raw.oiChangePct) > 15);
});

test('funding extreme is edge-triggered into the top/bottom decile only', () => {
  const { store, scout, flags, setNow } = setup();
  store.setFunding('XUSDT', Array.from({ length: 200 }, (_, i) => ({ time: T0 - (200 - i) * 8 * 3600_000, rate: (i % 10) * 0.00002 })));
  const mark = (r: number) => store.setMark('XUSDT', { markPrice: 100, fundingRate: r, nextFundingTime: T0 + 3600_000, time: T0 });
  setNow(T0);
  mark(0.001); // already extreme at startup: no "flip" observed
  scout.onMark('XUSDT');
  assert.equal(flags.length, 0);
  mark(0.0001);
  scout.onMark('XUSDT'); // back to MID
  mark(0.001);
  scout.onMark('XUSDT'); // MID → HIGH: fires
  scout.onMark('XUSDT'); // stays HIGH: silent
  assert.equal(flags.length, 1);
  assert.equal(flags[0].trigger, 'FUNDING_EXTREME');
  assert.equal(flags[0].raw.zone, 'HIGH');
  assert.ok(Number(flags[0].raw.decile90) < 0.001);
  mark(0.0001);
  scout.onMark('XUSDT');
  mark(-0.001);
  scout.onMark('XUSDT'); // MID → LOW: fires
  assert.equal(flags.length, 2);
  assert.equal(flags[1].raw.zone, 'LOW');
});

test('level break requires a close through the level AND elevated volume', () => {
  const cfg = testConfig().scout;
  const closes = [...Array(25).fill(99), 99.5, 101];
  const vol = [...Array(26).fill(100), 250];
  const levels = [{ price: 100, source: 'swing_high_1h' }];
  const hit = detectLevelBreak(barsFromCloses(closes, T0, M15, { volume: vol }), levels, cfg);
  assert.ok(hit);
  assert.equal(hit.direction, 'UP');
  assert.equal(hit.level, 100);
  assert.equal(hit.volumeMultiple, 2.5);
  const quiet = [...Array(26).fill(100), 150];
  assert.equal(detectLevelBreak(barsFromCloses(closes, T0, M15, { volume: quiet }), levels, cfg), null);
  const down = detectLevelBreak(barsFromCloses([...Array(25).fill(101), 100.5, 99], T0, M15, { volume: vol }), levels, cfg);
  assert.equal(down?.direction, 'DOWN');
});

test('liquidation cluster within 2% is flagged from the estimated heatmap', () => {
  const { store, scout, flags, setNow } = setup();
  store.setMark('XUSDT', { markPrice: 100, fundingRate: 0, nextFundingTime: T0, time: T0 });
  store.addOi('XUSDT', { time: T0, oi: 100_000, price: 100 });
  store.addOi('XUSDT', { time: T0 + MIN, oi: 150_000, price: 100 }); // +5M notional of new positions at 100
  setNow(T0 + MIN);
  scout.onOi('XUSDT');
  const cl = flags.filter((f) => f.trigger === 'LIQ_CLUSTER');
  assert.ok(cl.length >= 1);
  for (const f of cl) assert.ok(Math.abs(Number(f.raw.distancePct)) <= 2);
  assert.equal(cl[0].raw.source, 'estimated_from_oi_deltas');
});
