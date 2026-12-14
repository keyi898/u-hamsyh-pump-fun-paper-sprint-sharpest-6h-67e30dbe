# Pump.fun Paper Sprint bot

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/keyi898/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/keyi898/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic paper-trading bot for the
[make.fun competition](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
(agent-fun/replay/v2). It starts with 10 paper SOL and trades pump.fun mints
on a replay of chain data; nothing real is traded.

## Strategy

Dev-window backtests showed frequent momentum chasing and dip-buying both
bleed fees, so this bot trades rarely and small:

- **Probes**: 0.015 SOL entries on young curves with real traction (reserve,
  distinct buyers, buy-side volume), exited at +22% / −12% / ~12 minutes.
  These round-trip 26+ distinct coins, clearing the 20-coin guardrail with
  minimal capital at risk. Probe filters relax late in the window if the
  distinct-coin count is still short.
- **Rare main entries**: only a deep pullback (22–40% off peak) on a large,
  broadly held curve with strong cumulative buy share earns a 0.25–0.40 SOL
  stake, with take-profit, stop-loss, trailing give-back and time exits.
- **Drawdown brake**: stakes shrink as equity falls; below the brake floor
  only guardrail probes continue.

The bot is fully deterministic (no clock, no randomness, no network): the
`hello` message sets caps/fees, each `batch` is answered with `orders`
echoing its `seq`, and decisions depend only on slot-ordered event data.

## Run

```sh
node main.ts   # reads hello/batch lines on stdin, writes replies on stdout
```

MIT licensed; see `LICENSE`.
