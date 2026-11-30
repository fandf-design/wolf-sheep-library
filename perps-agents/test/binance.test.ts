import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WeightLimiter } from '../src/binance/ratelimit.ts';
import { BinanceRest, sign } from '../src/binance/rest.ts';
import { parseKline } from '../src/binance/marketData.ts';
import { loadConfig, LIVE_CONFIRM_PHRASE } from '../src/config.ts';

function clock(start = 0) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    get t() {
      return t;
    },
  };
}

test('HMAC signature matches the Binance documentation vector', () => {
  const secret = 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j';
  const q = 'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559';
  assert.equal(sign(q, secret), 'c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71');
});

test('normal lane stops at 60% of the budget; risk lane keeps going', async () => {
  const c = clock(1_000);
  const l = new WeightLimiter(100, 0.6, 0.95, c.now, c.sleep);
  for (let i = 0; i < 6; i++) await l.acquire(10, 'normal');
  assert.equal(c.t, 1_000);
  await l.acquire(30, 'risk'); // 90 ≤ 95
  assert.equal(c.t, 1_000);
  await l.acquire(10, 'normal'); // over 60 → waits for the next minute
  assert.ok(c.t >= 60_000);
});

test('server-reported weight is respected and 429 back-off blocks only the normal lane', async () => {
  const c = clock(1_000);
  const l = new WeightLimiter(100, 0.6, 0.95, c.now, c.sleep);
  l.observe('59');
  assert.equal(l.usedWeight(), 59);
  l.backoff(5);
  await l.acquire(1, 'risk');
  assert.equal(c.t, 1_000);
  await l.acquire(1, 'normal');
  assert.ok(c.t >= 6_000);
});

test('signed requests carry key header, timestamp and signature; errors surface Binance codes', async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: init.headers as Record<string, string> });
    if (url.includes('/fail')) return new Response(JSON.stringify({ code: -2019, msg: 'Margin is insufficient.' }), { status: 400 });
    return new Response('{"ok":true}', { status: 200, headers: { 'x-mbx-used-weight-1m': '42' } });
  }) as typeof fetch;
  const limiter = new WeightLimiter(2400, 0.6, 0.95);
  const rest = new BinanceRest({ baseUrl: 'https://x', limiter, apiKey: 'k', apiSecret: 's', fetchImpl });
  await rest.signed('POST', '/fapi/v1/order', { symbol: 'BTCUSDT', quantity: '0.001' }, 1);
  const u = new URL(seen[0].url);
  assert.equal(seen[0].headers['X-MBX-APIKEY'], 'k');
  assert.ok(u.searchParams.get('timestamp'));
  const sig = u.searchParams.get('signature')!;
  const unsigned = seen[0].url.split('?')[1].replace(/&signature=.*$/, '');
  assert.equal(sig, sign(unsigned, 's'));
  assert.equal(limiter.usedWeight(), 42);
  await assert.rejects(rest.signed('POST', '/fail', {}, 1), /-2019.*Margin is insufficient/);
});

test('kline parsing marks the open bar as not closed', () => {
  const k = parseKline([1000, '1', '2', '0.5', '1.5', '10', 1999], 1500);
  assert.equal(k.closed, false);
  assert.equal(k.high, 2);
  assert.equal(parseKline([1000, '1', '2', '0.5', '1.5', '10', 1999], 2500).closed, true);
});

test('config: paper by default, keys only from env, live requires explicit confirmation', () => {
  assert.equal(loadConfig([], {}).mode, 'paper');
  assert.throws(() => loadConfig(['--mode', 'testnet'], {}), /BINANCE_API_KEY/);
  const keys = { BINANCE_API_KEY: 'k', BINANCE_API_SECRET: 's' };
  assert.equal(loadConfig(['--mode', 'testnet'], keys).endpoints.rest, 'https://demo-fapi.binance.com');
  assert.throws(() => loadConfig(['--mode', 'live'], keys), /locked/);
  assert.equal(loadConfig(['--mode', 'live'], { ...keys, PERPS_LIVE_CONFIRM: LIVE_CONFIRM_PHRASE }).mode, 'live');
  assert.deepEqual(loadConfig(['--symbols', 'btcusdt, ethusdt'], {}).symbols, ['BTCUSDT', 'ETHUSDT']);
});
