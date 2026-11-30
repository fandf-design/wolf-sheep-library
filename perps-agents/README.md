# perps-agents

Four-agent pipeline for Binance USDⓈ-M perpetual futures:

```
 websockets ──► Scout ──flag──► Analyst ──candidate──► Verifier ──approved/modified──► Risk gate ──► Executor
 (mark, funding,                                                                         ▲
  15m/1h klines)                                                                         │
 OI REST poll ─┘                                    Risk monitor (own 10s REST loop) ────┘ overrides everything
```

Every agent is deterministic code, not an LLM prompt. Each rule here is a number, and the risk
agent's whole job is that "you do not negotiate". Code is testable, it doesn't hallucinate, and it can't
be argued with.

**Default mode is paper trading.** Testnet needs API keys. Live needs keys *and* an explicit confirmation phrase.

## Agent charters

### Scout (`src/agents/scout.ts`)
Detection only. It never recommends, never gives an opinion, never says hold. It emits a structured flag
(`symbol`, `trigger`, `timestamp`, `raw` numbers) when one of these fires. Otherwise it emits nothing.

| Trigger | Rule | Data |
|---|---|---|
| `OI_SURGE` | open interest up > 15% within 15 min | REST `openInterest` poll every 60 s, staggered across symbols |
| `LIQ_CLUSTER` | liquidation cluster within 2% of price | estimated heatmap (see below) |
| `FUNDING_EXTREME` | funding moves *into* the pair's own top or bottom decile (edge-triggered) | WS `markPrice@1s` + last 500 settlements |
| `LEVEL_BREAK` | closed 15m bar closes through a key level on ≥ 2× its 20-bar average volume | WS `kline_15m`, `kline_1h` |

Each (symbol, trigger, level) has a 30-minute cooldown, so one event produces one flag.

### Analyst (`src/agents/analyst.ts`)
- Direction: OI surge follows the price move, a liquidation cluster pulls price toward it, extreme funding is faded, a level break is followed.
- **Size is a percentage of available margin, never equity.** The loss at the stop, including fees, is ≤ 1% of available margin, and initial margin is capped at 15% of available margin.
- Leverage is the **lowest** that fits that margin cap. It is accepted only if a **3σ adverse wick leaves ≥ 30% of the entry→liquidation distance** (σ = stdev of 15m log returns over 96 bars, scaled to a 4-bar wick). The stop must also sit inside that 70%.
- The stop goes beyond the most recent 15m swing, plus 0.15 ATR. The target is the next 1h key level (or the cluster price). The entry zone is ±0.25 ATR.
- **Rejects RR after fees < 1.5.** Taker fee applies on both legs: `(Q|T−E| − fees) / (Q|E−S| + fees)`.
- Records the current funding rate and whether holding past the next settlement `COSTS` or `EARNS` (with the amount).
- If the math fails, it writes one line and moves on.

### Verifier (`src/agents/verifier.ts`)
Stateless, so every candidate is evaluated fresh. It fetches its own data and takes only the analyst's
*plan* (side, entry, stop, target, leverage, qty) as input. It then:
1. Checks the stop and target are on the correct side of entry.
2. **Re-derives the liquidation price, notional, margin, entry and exit fees, and RR after fees from scratch.** Every number must match the analyst within 1%, or the candidate is rejected and the specific mismatch is named.
3. Re-checks the 3σ wick buffer using fresh volatility.
4. Checks staleness: the flag is under 10 minutes old, mark is still inside the entry zone, and the last hour of 1m bars hasn't already hit the target or the stop. A level break that closed back through its level counts as failed.
5. Checks the stop is beyond recent swing structure *and* beyond the last hour's extreme.
6. Rejects if OI rose while price moved against the position, or if funding has risen against a position that would pay it.
7. Walks the order book. If the size would push price > 0.5%, it downsizes to what fits (**MODIFY**). If what fits is under 25% of the original or below exchange minimums, it kills the candidate.

Output: `APPROVE` / `MODIFY` / `REJECT` with a one-sentence reason.

### Risk agent (`src/agents/risk.ts`)
Its authority overrides all other agents. It starts first, runs on its own timer, and never waits for the scout.

**Pre-trade gate**, run immediately before any order posts. Every check must pass:
- total initial margin (open positions + candidate) < 40% of margin balance
- candidate initial margin ≤ 15% of margin balance
- every position's liquidation distance, including the candidate's, > 5%
- no two positions share a directional thesis (same side and 1h-return correlation ≥ 0.7, or correlation unknown) unless the candidate carries an explicit `diversification` reason
- not already holding the symbol, a fresh account snapshot exists (≤ 30 s old), and trading is not halted

**Monitor**, polling every 10 s. The first rule that fires wins each cycle:

| # | Condition | Action |
|---|---|---|
| 1 | session drawdown ≥ 25% from session high | **flatten everything**, halt new entries |
| 2 | any position margin ratio ≥ 40% | **flatten everything**, halt new entries |
| 3 | aggregate margin ratio ≥ 25% (warning tier) | close the most leveraged position first |
| 4 | position unrealized ≤ −25% | market-close, regardless of thesis |
| 5 | position unrealized ≤ −15% | reduce by half (once per position) |
| 6 | funding paid > 2% of position value in rolling 24 h | reduce by half (once per 24 h) |

Flattening means cancel resting orders, then send a reduce-only market order. There is one attempt per
cycle and no retry loop. While halted, any position that survived a failed order is flattened again on the next cycle.
Every intervention is appended with a timestamp and cause to `logs/interventions.jsonl`, and also goes to stdout.

> You do not trade for profit. You trade for survival.

## How your two versions were merged

You sent the Verifier and Risk agent twice. The second version adds checks rather than replacing the first, so both are implemented:

- **Verifier**: the second version's math re-derivation with a 1% tolerance comes first, then the first version's order-book, staleness and swing-structure checks, then the second version's OI and funding check.
- **Risk**: the first version's kill switches (margin ratio 40% → flatten all, 25% drawdown → flatten all, funding bleed → halve) plus the second version's pre-trade gate, the −15%/−25% ladder, and "flatten most leveraged" in the warning tier. The second version didn't give the warning tier a number. I set it to **25% aggregate margin ratio**, below the 40% kill. It's `risk.aggregateMarginRatioWarn` in config.

## Interpretations to review

These are choices where the spec left room. Each one is a config value.

| Spec phrase | Implemented as |
|---|---|
| "3σ wick leaves ≥ 30% margin buffer before liquidation" | `3σ·√4 bars ≤ 0.70 × |entry − liq| / entry` |
| "position size as % of available margin" | initial margin ÷ `availableBalance`; risk 1% of available per trade |
| "exposure under 40% of margin", "no single position over 15%" | Σ initial margin ÷ margin balance (wallet + uPnL) |
| "minus fifteen percent unrealized" | uPnL ÷ initial margin at entry (Binance's ROE) |
| "margin ratio" | isolated: maint ÷ (isolated wallet + uPnL). Aggregate: Σ maint ÷ Σ (isolated wallet + uPnL) |
| "net liquidation distance beyond 5%" | min over positions of `|mark − liq| / mark` |
| "same directional thesis" | same side + 72 × 1h return correlation ≥ 0.7 (unknown counts as correlated) |
| "liquidation heatmap" | Binance has no heatmap API, so it's **estimated**: each OI increase is split long/short across 10/25/50/100× leverage, placed at the approximate liquidation price, and wiped when price trades through it. Seeded with 24 h of 5m OI history. A cluster is a 0.25% band holding ≥ 1% of OI notional. You can swap in a paid feed (e.g. Coinglass) at `LiquidationHeatmap`. |
| "key level" | 1h pivot swing highs and lows (strength 3) + previous UTC day high/low |

## Rate limits

As you suggested, market data goes over websockets: one combined stream with `markPrice@1s`, `kline_15m` and `kline_1h` per symbol.
Binance has no OI websocket, so the scout polls `openInterest` once a minute per symbol, staggered (≈1 weight per symbol per minute).

All REST goes through one `WeightLimiter` (`src/binance/ratelimit.ts`), which syncs to `X-MBX-USED-WEIGHT-1M`:
- **normal lane** (scout, verifier, bootstrap) stops at **60%** of the 2400/min budget and backs off on 429/418
- **risk lane** (the risk agent's 10 s account and position polls, and every order) may use up to **95%** and ignores back-off. A flatten order is worth more than a ban warning.

## Running

Requires Node ≥ 22.18. TypeScript runs natively, with no build step.

```bash
cd perps-agents
npm install            # dev deps only (typescript, @types/node)
npm test               # 52 tests, offline, synthetic market data
npm run typecheck

# paper trading against live public market data (default)
npm start -- --symbols BTCUSDT,ETHUSDT,SOLUSDT

# Binance futures testnet
BINANCE_API_KEY=... BINANCE_API_SECRET=... npm start -- --mode testnet

# live — real money
BINANCE_API_KEY=... BINANCE_API_SECRET=... PERPS_LIVE_CONFIRM=I_ACCEPT_REAL_MONEY_RISK npm start -- --mode live
```

You can override thresholds with `--config my.json`, a partial `Config` such as `{"analyst":{"maxLeverage":5}}`.
API keys are read from the environment only, never from the config file. Use a key with futures trading
enabled, withdrawals **disabled**, and IP-whitelisted.

The account must be in **one-way position mode**; startup refuses hedge mode. Positions use **isolated margin**.

## Not yet verified against the exchange

The build environment is geo-blocked by Binance (HTTP 451), so nothing here has touched a real endpoint.
Everything is covered by offline tests, including the HMAC signature against Binance's documented test vector.
Before running live, run on **testnet** and confirm:

- **Conditional orders**: the stop and target are placed through `POST /fapi/v1/algoOrder` (`algoType=CONDITIONAL`, `triggerPrice`), following Binance's late-2025 move of STOP_MARKET and TAKE_PROFIT_MARKET to the Algo Order API. If that call fails, the code falls back to the legacy `/fapi/v1/order` with `stopPrice`. **If both fail, the executor closes the position immediately.** Nothing is ever left open without a stop.
- `/fapi/v3/account` and `/fapi/v3/positionRisk` field mapping (`src/exec/binanceBroker.ts`).
- Websocket base URL (`wss://fstream.binance.com/stream?streams=…`). Binance has been reorganising futures WS routing, and the URL is set in `src/config.ts`.
- Without API keys, maintenance brackets fall back to deliberately harsh defaults (1% MMR, max 20×). With keys, the real per-symbol brackets are loaded from `/fapi/v1/leverageBracket`.

## Layout

```
src/
  agents/    scout.ts  analyst.ts  verifier.ts  risk.ts
  math/      perp.ts (liq price, fees, RR, funding)  stats.ts  levels.ts  orderbook.ts  heatmap.ts
  binance/   rest.ts (signing)  ratelimit.ts  ws.ts  marketData.ts
  market/    store.ts (shared state)  feed.ts (WS + OI poll)
  exec/      paperBroker.ts  binanceBroker.ts  executor.ts
  pipeline.ts  config.ts  log.ts  main.ts
test/        one file per agent + math, binance, pipeline
```
