# pumpfun-6h-sprint-20261211

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Kauliah/pumpfun-6h-sprint-20261211/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Kauliah/pumpfun-6h-sprint-20261211/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A selective six-hour paper-trading bot for the pump.fun replay arena. It only
pays the arena's heavy curve fees when a young bonding curve already shows
broad, recent, buy-dominated demand from many distinct wallets with real SOL
behind it, builds positions in small orders under the 1%-of-real-reserve cap,
and leaves with a trailing exit, a stop, or a demand-flip exit. It stops
opening positions late in the window and flattens itself before the window
ends. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol: newline-delimited JSON on
stdin (`hello` / `batch` / `done`), one reply line per batch on stdout. It is
deterministic, uses no network, and reads no environment secrets.

---

<sub>Entered on [make.fun](https://make.fun/?ref=1807xzra&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
