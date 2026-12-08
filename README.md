[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hioraeriska/pump-fun-6h-paper-bot-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hioraeriska/pump-fun-6h-paper-bot-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Pump.fun 6H Paper Bot Sprint

Paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) bounty on make.fun. It trades SOL-quoted pump.fun bonding-curve coins in a 6-hour replay window, ranked by net PnL.

## Strategy

Momentum rider with a wide trail and a take-profit ladder — built from the dev dataset (24h, 1,222 coins, 35 curve completions at ~14.6x launch):

1. **Enter** young coins on early buy momentum: price ≥ 1.12x launch, up ≥ 5% over the last 8 trades, ≥ 60% buys in the last 8 trades, near its recent high. Entry 0.08 SOL, capped at 0.95% of the coin's real SOL reserves (under the 1% order cap), never below 0.012 SOL.
2. **Pyramid** on new highs (+10% above the last add), at most 2 adds, max 0.25 SOL per coin.
3. **Exit** on a take-profit ladder (+50% / +100% / +200% sell 30% each), a wide 30% trailing stop from the peak, a −30% hard stop, or a stale-coin exit (no new high in 15 trades and price below 1.15x entry, or no trade for 1,500 slots).
4. **Guardrails enforced in-bot**: ≥ 20 coins × ≥ 0.01 SOL round trips; equity drawdown circuit breaker (no new entries past −20%, flatten everything past −25%, well under the 50% limit).

## Determinism

Same input produces the same actions byte for byte: no clock, no randomness, no network. All state lives in insertion-ordered maps; positions and cash are reconciled from the authoritative batch account every batch; every fill is reconciled against pending orders.

## Run

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` NDJSON over stdin/stdout: `hello`, `batch`, `done` in; one `reply` per batch out.

## License

MIT — see [LICENSE](LICENSE).
