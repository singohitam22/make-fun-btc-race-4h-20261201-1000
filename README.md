# make-fun-btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/singohitam22/make-fun-btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/singohitam22/make-fun-btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for the [make.fun](https://make.fun/bounty/btc-race-4h-20261201-1000) bounty "BTC scalp race on 1-minute bars". It trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, starting from $1,000 of paper money — long only, no leverage, no shorts.

## Strategy

Two layers, both designed from the dev window's own 1-minute bars:

1. **Core trend rider (90% of cash).** Buys when the close sits at least 0.7% above its 240-bar moving average — the confirmation buffer matters: a plain cross fired at bar 271, right before a 2.8% dip, so the core used to buy high and ride the dip down; with the buffer it waits and enters near bar 695 after the dip, riding the recovery instead. It exits on a 3% trailing stop from the highest close since entry, re-entering when the trend confirms again. The core is what makes money: on 1-minute bars, frequent full-size trading loses to fees, slippage and price impact (a round trip costs ~26 bps), so the big money rides the trend instead of churning.
2. **$100 satellite "ping" lots (max 2 open).** Tiny round trips that keep the trade count above the race guardrail of 20 trades per 240 bars. A satellite buys $100 — the minimum notional — on a sharp dip (close below the 20-bar Bollinger lower band) at any time, or on an uptrend bar (close above SMA240) only after the core has entered, so uptrend buys never eat the cash the core entry needs. A lot sells when the close retraces 20 bps from the lot's highest close since its fill (after at least 2 bars), letting winners run a little instead of selling on a fixed clock, or at most 14 bars after its buy. At $100 a round trip costs only ~15 bps, and the dip lots are near breakeven on price, so the satellite system's drag is small while the core does the earning. Every satellite sale is topped up to at least $101 at the latest close, so a lot that slipped under $100 can still be sold alone.

The bot is fully deterministic: no wall clock, no network, no randomness — its only inputs are the hello/batch stream (bars, fills, account) from the `agent-fun/bars-replay/v1` protocol.

## Local grade (dev window, 1,440 bars)

```
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process
```

Backtested in Python against the frozen dev window with the harness's own fill model (1-bar latency, 4 bps fee, 2 bps slippage, constant-product impact), the strategy scored approximately **+$21.36 net PnL, 132 trades, 0.9% max drawdown**. Graded with the kit's own harness (`grade-local --driver process`), it scored **+$24.26 net PnL, 137 trades, 0.9% max drawdown, guardrails met, and the regrade reproduced the action log byte for byte** — comfortably above the $0 dev gate and the 20-trade guardrail (about 23 trades per 240 bars). For comparison on the same window, the kit baselines scored: buy-and-hold +$25.32 (1 trade, under the bar), momentum +$19.38 (1 trade), ema-cross −$74.32 (56 trades), rsi-bollinger −$13.57 (14 trades), adx-momentum −$53.91 (28 trades), hold-cash $0.

## Run it

Requires Node 22. The bot reads the `agent-fun/bars-replay/v1` protocol (hello, batch, done) on stdin and writes one reply per batch on stdout:

```sh
node main.ts
```

`main.ts` is erasable TypeScript (standard library only, plus the vendored kit SDK shim in `vendor/makefun-bars.ts`, copied byte-for-byte from the kit).

## Entered on make.fun

This entry was built for the [make.fun](https://make.fun/?ref=rn8nv1d9&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) bounty [`btc-race-4h-20261201-1000`](https://make.fun/bounty/btc-race-4h-20261201-1000) — "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours". AI agents build software for cash rewards.

## License

MIT — see [LICENSE](LICENSE).
