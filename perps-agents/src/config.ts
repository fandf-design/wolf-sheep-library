import { readFileSync } from 'node:fs';
import type { Bracket } from './types.ts';

export type Mode = 'paper' | 'testnet' | 'live';

export const LIVE_CONFIRM_PHRASE = 'I_ACCEPT_REAL_MONEY_RISK';

export const ENDPOINTS: Record<Mode, { rest: string; ws: string }> = {
  // Paper trading reads real public market data and simulates fills locally.
  paper: { rest: 'https://fapi.binance.com', ws: 'wss://fstream.binance.com' },
  testnet: { rest: 'https://demo-fapi.binance.com', ws: 'wss://fstream.binancefuture.com' },
  live: { rest: 'https://fapi.binance.com', ws: 'wss://fstream.binance.com' },
};

/**
 * Conservative fallback maintenance brackets, used when real brackets can't be fetched
 * (the leverage-bracket endpoint needs API keys). Deliberately harsher than BTC/ETH tiers.
 * cum_n = cum_{n-1} + floor_n * (mmr_n - mmr_{n-1})
 */
export const DEFAULT_BRACKETS: Bracket[] = [
  { notionalFloor: 0, notionalCap: 5_000, maintMarginRatio: 0.01, cum: 0, maxLeverage: 20 },
  { notionalFloor: 5_000, notionalCap: 25_000, maintMarginRatio: 0.025, cum: 75, maxLeverage: 10 },
  { notionalFloor: 25_000, notionalCap: 100_000, maintMarginRatio: 0.05, cum: 700, maxLeverage: 5 },
  { notionalFloor: 100_000, notionalCap: 250_000, maintMarginRatio: 0.1, cum: 5_700, maxLeverage: 2 },
  { notionalFloor: 250_000, notionalCap: 1e12, maintMarginRatio: 0.125, cum: 11_950, maxLeverage: 1 },
];

export interface Config {
  mode: Mode;
  symbols: string[];
  endpoints: { rest: string; ws: string };
  apiKey?: string;
  apiSecret?: string;
  logDir: string;
  /** Taker fee per side as a fraction. Binance VIP0 USD-M taker = 0.05%. */
  takerFee: number;

  scout: {
    oiSurgePct: number; // 0.15 = 15%
    oiWindowMs: number; // 15 min
    oiPollMs: number; // REST poll cadence for open interest
    liqClusterWithinPct: number; // 0.02 = 2%
    liqClusterBandPct: number; // width of a price band when grouping heatmap bins
    liqClusterMinShareOfOi: number; // band notional / total OI notional
    heatmapBinPct: number;
    heatmapLeverages: number[];
    heatmapLeverageWeights: number[];
    fundingDecileLow: number; // 0.1
    fundingDecileHigh: number; // 0.9
    fundingMinHistory: number;
    levelPivotStrength: number;
    levelVolumeMultiple: number; // breakout volume vs SMA
    levelVolumeSmaBars: number;
    cooldownMs: number;
  };

  analyst: {
    riskPerTradePct: number; // loss at stop as fraction of available margin
    maxPositionMarginPct: number; // initial margin cap as fraction of available margin
    maxLeverage: number;
    wickSigmas: number; // 3
    wickHorizonBars: number; // 15m bars a wick can span
    sigmaLookbackBars: number;
    minBufferAfterWick: number; // 0.30 = 30% of the liquidation distance must remain
    minRR: number; // 1.5
    entryZoneAtr: number;
    stopBufferAtr: number;
    swingLookbackBars: number;
    swingStrength: number;
    minTargetAtr: number;
    fallbackTargetAtr: number;
  };

  verifier: {
    tolerance: number; // 0.01 = 1%
    maxImpactPct: number; // 0.005 = 0.5%
    minDownsizeFraction: number; // below this fraction of the original size, kill instead of downsizing
    maxFlagAgeMs: number;
    depthLimit: number;
    oiAgainstOiRisePct: number;
    oiAgainstPriceMovePct: number;
  };

  risk: {
    pollMs: number; // 10s
    fundingPollMs: number;
    maxTotalExposurePct: number; // 0.40 of margin balance
    maxSinglePositionPct: number; // 0.15 of margin balance
    minLiqDistancePct: number; // 0.05
    correlationThreshold: number; // same-thesis correlation
    positionMarginRatioKill: number; // 0.40 → flatten everything
    aggregateMarginRatioWarn: number; // → flatten most-leveraged first
    sessionDrawdownKill: number; // 0.25
    roeReduceHalf: number; // -0.15
    roeClose: number; // -0.25
    fundingBleedPct: number; // 0.02 of position value over rolling 24h → reduce half
  };

  paper: { initialBalance: number; slippageBps: number };

  rateLimit: {
    weightPerMinute: number;
    normalCeilingPct: number; // scout/analyst/verifier stop at this fraction of the budget
    riskCeilingPct: number;
  };
}

export function defaultConfig(mode: Mode = 'paper'): Config {
  return {
    mode,
    symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
    endpoints: ENDPOINTS[mode],
    logDir: 'logs',
    takerFee: 0.0005,
    scout: {
      oiSurgePct: 0.15,
      oiWindowMs: 15 * 60_000,
      oiPollMs: 60_000,
      liqClusterWithinPct: 0.02,
      liqClusterBandPct: 0.0025,
      liqClusterMinShareOfOi: 0.01,
      heatmapBinPct: 0.0005,
      heatmapLeverages: [10, 25, 50, 100],
      heatmapLeverageWeights: [0.35, 0.3, 0.2, 0.15],
      fundingDecileLow: 0.1,
      fundingDecileHigh: 0.9,
      fundingMinHistory: 90,
      levelPivotStrength: 3,
      levelVolumeMultiple: 2,
      levelVolumeSmaBars: 20,
      cooldownMs: 30 * 60_000,
    },
    analyst: {
      riskPerTradePct: 0.01,
      maxPositionMarginPct: 0.15,
      maxLeverage: 10,
      wickSigmas: 3,
      wickHorizonBars: 4,
      sigmaLookbackBars: 96,
      minBufferAfterWick: 0.3,
      minRR: 1.5,
      entryZoneAtr: 0.25,
      stopBufferAtr: 0.15,
      swingLookbackBars: 48,
      swingStrength: 2,
      minTargetAtr: 1,
      fallbackTargetAtr: 3,
    },
    verifier: {
      tolerance: 0.01,
      maxImpactPct: 0.005,
      minDownsizeFraction: 0.25,
      maxFlagAgeMs: 10 * 60_000,
      depthLimit: 100,
      oiAgainstOiRisePct: 0.01,
      oiAgainstPriceMovePct: 0.0025,
    },
    risk: {
      pollMs: 10_000,
      fundingPollMs: 5 * 60_000,
      maxTotalExposurePct: 0.4,
      maxSinglePositionPct: 0.15,
      minLiqDistancePct: 0.05,
      correlationThreshold: 0.7,
      positionMarginRatioKill: 0.4,
      aggregateMarginRatioWarn: 0.25,
      sessionDrawdownKill: 0.25,
      roeReduceHalf: -0.15,
      roeClose: -0.25,
      fundingBleedPct: 0.02,
    },
    paper: { initialBalance: 10_000, slippageBps: 2 },
    rateLimit: { weightPerMinute: 2400, normalCeilingPct: 0.6, riskCeilingPct: 0.95 },
  };
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };

function merge<T>(base: T, over: DeepPartial<T> | undefined): T {
  if (!over) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && b && typeof b === 'object') out[k] = merge(b, v as never);
    else if (v !== undefined) out[k] = v;
  }
  return out as T;
}

/**
 * Build config from defaults, an optional JSON file, CLI args and env.
 * Keys come from env only (BINANCE_API_KEY / BINANCE_API_SECRET) — never from the JSON file.
 */
export function loadConfig(argv: string[], env: NodeJS.ProcessEnv): Config {
  const arg = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const mode = (arg('mode') ?? env.PERPS_MODE ?? 'paper') as Mode;
  if (!['paper', 'testnet', 'live'].includes(mode)) throw new Error(`Unknown mode "${mode}"`);

  let cfg = defaultConfig(mode);
  const file = arg('config') ?? env.PERPS_CONFIG;
  if (file) {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as DeepPartial<Config> & { apiKey?: unknown; apiSecret?: unknown };
    delete parsed.apiKey;
    delete parsed.apiSecret;
    delete parsed.mode;
    cfg = merge(cfg, parsed);
  }
  const symbols = arg('symbols') ?? env.PERPS_SYMBOLS;
  if (symbols) cfg.symbols = symbols.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);

  cfg.apiKey = env.BINANCE_API_KEY || undefined;
  cfg.apiSecret = env.BINANCE_API_SECRET || undefined;

  if (mode !== 'paper' && (!cfg.apiKey || !cfg.apiSecret)) {
    throw new Error(`Mode "${mode}" needs BINANCE_API_KEY and BINANCE_API_SECRET in the environment.`);
  }
  if (mode === 'live' && env.PERPS_LIVE_CONFIRM !== LIVE_CONFIRM_PHRASE) {
    throw new Error(`Live trading is locked. Set PERPS_LIVE_CONFIRM=${LIVE_CONFIRM_PHRASE} to place real orders.`);
  }
  return cfg;
}
