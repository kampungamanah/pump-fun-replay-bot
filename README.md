# pump-fun-replay-bot

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/kampungamanah/pump-fun-replay-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/kampungamanah/pump-fun-replay-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)

A paper-trading bot for the [Pump.fun Replay Sprint — Paper Bot, Real Ranking](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122) bounty on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 24h replay of pump.fun bonding-curve activity. Best net PnL wins.

## Strategy: early-flow scalper

Most pump.fun coins die within minutes; a few run hard. This bot buys very young coins that already show genuine early demand, then gets out fast — take profit on a pop, cut the loser before it bleeds.

**Entry** (2–3 slots after the `CreateEvent`):
- Curve holds 0.2–30 real SOL, so the 1%-of-reserve size cap lets a real order through.
- Creator's own buy in the create slot is ≤ 0.5 SOL (a big dev buy is usually the first leg of a dump).
- At most 3 distinct non-creator buyers so far (a crowd in the first slots means a bundle waiting to dump).
- Creator has not sold; net flow over the last 12 slots is not negative; no single outsider sell was bigger than 40% of the real reserve.
- Price has not already run away (≤ +20% over the create price) or collapsed (≥ −10%).

**Sizing:** one 0.08 SOL buy per coin (the 1%-of-reserve cap usually binds first). No adds.

**Exits:** take profit +15%, hard stop −12%, max hold 10 slots, immediate exit if the creator sells while held, exit if the coin goes 600 slots without a trade.

## Dev-window result

Graded with the kit's local grader (`grade-local --driver process`) on the frozen dev window:

| metric | value |
|---|---|
| Net PnL | −0.017 SOL |
| Max drawdown | 0.002 |
| Fills | 197 |
| Distinct mints | 34 |

Deterministic: the two grading runs reproduce byte-identical action logs. For comparison, the kit's pilot sniper scores −0.047 SOL and pilot momentum −9.49 SOL on the same window.

## Layout

- `main.ts` — entrypoint (the grader runs `node /bot/main.ts`).
- `strategy.ts` — the strategy; tunable `Params` with `DEFAULT_PARAMS` chosen on the dev window.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts` shim, vendored byte for byte.

No network, no clock, no randomness — the only entropy is the harness seed, and the bot does not use it. Pure stdlib TypeScript, runs on Node 22+.

## License

MIT — see [LICENSE](LICENSE).
