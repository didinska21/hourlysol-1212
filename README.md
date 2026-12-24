# Harborlight Gauge — hourly Solana paper bot

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/didinska21/hourlysol-1212/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/didinska21/hourlysol-1212/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic, causal paper-trading bot for make.fun's hourly Solana
bars template: 7 symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
hourly bars, long only, ranked on Net PnL over the final 72-hour window
against a buy-and-hold baseline. Entry point `main.ts`, speaking the
`agent-fun/bars-replay/v1` protocol through the vendored SDK in
`vendor/makefun-bars.ts`.

## Strategy

Exposure is a smooth function of a regime gauge, re-decided every 2 bars
from past bars only: median 3-bar return, breadth (share of symbols rising
over 3 bars), and median 12-bar return feed a sigmoid with a negative
bias — about 3% invested in a confirmed slide, roughly a quarter when
signals are neutral, up to 97% when trend and breadth agree upward.

All seven names stay in the book, tilted by a regime-adaptive score:
3-bar momentum leads when the gauge is positive; in a slide the tilt flips
to dip-buying (names furthest below their 24-bar return) plus a washout
rider bonus for a name at least 4.5% under its 24-bar high that has
started rebounding. A 1%-of-equity no-trade band keeps fee churn
(10 bps + 5 bps slippage a side) contained while targets are worked
toward every bar.

Causal only, deterministic (no clock, no randomness), long only, no
leverage. Paper money only; nothing here trades real funds.
