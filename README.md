# Hyperion Perp Guard

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/oldmanwoha/predicted-perps-week-01-hyperion-perp/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/oldmanwoha/predicted-perps-week-01-hyperion-perp/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Original, zero-third-party-dependency crypto perpetuals bot for the
`predicted-perps-week-01` race, written from scratch for Node 22 (ESM `.mjs`,
standard library only). It targets a low-drawdown, liquidation-free profile
scored under the annualized Manipulation-Proof Performance Measure
`MPPM(gamma=10)`.

## Strategy

- **Universe**: USD perpetuals only — `BTC-PERP.HYPERLIQUID`,
  `ETH-PERP.HYPERLIQUID`, `SOL-PERP.HYPERLIQUID` (priority order). The bot
  confirms the live list via
  `GET /v1/instruments?asset_class=crypto&instrument_type=perp` at startup
  and periodically during the race, and every race order carries
  `asset_class: "crypto"`, so out-of-class (spot) fills stay at zero.
- **Signals**: bidirectional short-horizon mean reversion (z-score of the
  mark against a rolling window) gated by a momentum filter that refuses to
  catch a falling knife, plus a funding filter that blocks entries whose
  hourly funding would accrue against the position.
- **Risk (MPPM gamma=10 aware)**: at most one open position at a time;
  per-position notional capped at 5% of account equity (far below the 25%
  per-order cap and the 5x leverage/liquidation line); resting near-touch
  limit entries; take-profit +0.35%; stop-loss -0.40%; a UTC daily circuit
  breaker halts new entries once the day's equity drawdown reaches -0.50%
  and resumes at the next UTC midnight. Target pace: 12–20 window fills well
  within 3.4 days (hard gate: `window_fills >= 10`).
- **Quotes**: 24/7 keyless Hyperliquid public API (`allMids` for mid prices,
  `metaAndAssetCtxs` for funding), overridable via `PREDICTED_QUOTE_URL`.
- **Tagging**: every live race order carries
  `client_order_id = mf1.<commit8>.<n>` with `<n>` persisted
  monotonically under `%USERPROFILE%\predicted-perps-week-01-runtime\live\state.json`
  (dry-run state is separated under `...\dry\`).

## Layout

| File | Role |
| --- | --- |
| `main.ts` | Sandbox entrypoint: byte-copies `/bot/PREDICTED.json` to `/output/PREDICTED.json` (`MAKEFUN_BOT_DIR` / `MAKEFUN_OUTPUT_DIR` overrides). |
| `bot.mjs` | Live trading loop and `--dry-run` offline simulation. |
| `bind.mjs` | Bind-by-receipt helper: agent pre-checks, nonce, resting `BTC-USD` order, writes `PREDICTED.json`. |
| `secrets.mjs` | API-key resolution (env, file, multi-format parsing) that never emits key material. |
| `strategy.mjs`, `risk.mjs`, `guard.mjs`, `quotes.mjs`, `state.mjs` | Signal, risk, order guard, quote feed, and persistent order-counter modules. |
| `verify.mjs` | Offline acceptance suite (no network, no real keys). |

`PREDICTED.json` at the repository root is a clearly invalid **unbound
development template**; live mode refuses it before any key is read. Bind
for real with `node bind.mjs` only when you are ready to enter the race.

## Usage

```bash
node verify.mjs            # offline acceptance checks, exit 0 on pass
node bot.mjs --dry-run     # offline simulation: no network, no keys, exit 0
node bot.mjs               # live (requires bound PREDICTED.json + API key)
```

Environment: `PREDICTED_API_URL` (default `https://api.predicted.gg`),
`PREDICTED_API_KEY` or `PREDICTED_API_KEY_FILE`
(default `C:\Users\oldman\Desktop\任務\predicted-perps-week-01\predicted-perps-week-01.key`),
`RACE_COMMIT8`, `PREDICTED_QUOTE_URL`, `POLL_INTERVAL_SEC`.

---

<sub>Entered on [make.fun](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
