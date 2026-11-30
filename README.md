[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/HifiKun/stork-sprint-bot/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/HifiKun/stork-sprint-bot/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Stork — Fresh-Launch Tape Reader

A paper-trading bot for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve data; the best net PnL above holding cash wins.

## Idea

Almost every new pump.fun coin either dies in its first minutes or runs on genuine
early demand. Stork watches each curve from its `CreateEvent` and reads only the
opening tape — who bought, who sold, how much real SOL the curve holds, and how far
the price has already run — then buys a small stake in launches whose tape looks
honest (the creator put money in and has not sold, a handful of distinct wallets
piling in, net SOL flowing in, price not already vertical) and gets out fast.

- **Entry:** age 2–5 slots after creation, real SOL 0.2–50, creator bought in
  (≥0.02 SOL) and hasn't sold, 3–4 distinct non-creator buyers, net flow
  ≥0.08 SOL over the last 10 slots, run-up within −5%…+50% of the create price,
  and the buy must fill within 3% slippage of the decision price.
- **Sizing:** 0.06 SOL first buy, one 0.06 SOL add into strength (price +3% above
  the last buy, flow still positive). Every buy is capped at 1% of the curve's
  real SOL reserve.
- **Exits:** take profit +8%, stop loss −5%, trailing stop (arms at +8%, 6%
  pullback), max hold 300 slots (waived while the position is a winner above
  the trail arm), exit the moment the creator sells, exit when the coin goes
  quiet for 300 slots, exit when the recent net flow turns to −0.03 SOL.
- **Guardrail probes:** tiny 0.012 SOL round trips keep the run above the
  competition's 20-coin minimum when honest entries run dry.

A round trip costs ~1.25% of volume in curve fees per side plus a flat tx fee, so
a trade only pays when the move beats ~3%. Small stakes, quick exits, and many
coins keep any single rug cheap.

## Layout

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`.
- `strategy.ts` — the whole strategy (no dependencies beyond the SDK shim).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts` SDK shim, vendored
  byte for byte; it speaks the `agent-fun/replay/v2` protocol on stdin/stdout.

Deterministic by construction: no clock, no randomness, no I/O; iteration only
over insertion-ordered maps fed by the batch stream. The bot runs twice in the
grader and must produce byte-identical action logs.

## Local grading

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
