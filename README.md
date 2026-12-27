# Hourly Solana Trading Bot Sprint (Dec 26)

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Arkanjak/hourly-solana-bot-dec26/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Arkanjak/hourly-solana-bot-dec26/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

# Tilted Hold — Hourly Solana Trading Bot

A deterministic TypeScript bot for the house `solana-bars-1h`
(bars-forward-72h) replay: hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF, ranked by Net PnL over a 72-hour window, qualifying only
by beating the equal-weight buy-and-hold baseline.

## Strategy

Buy-and-hold is hard to beat in a rally and easy to beat in a sell-off,
because it never de-risks. This bot keeps a diversified core so it never
misses a broad move, and earns its margin from tilt and exposure:

- **Signals** per symbol from its own closes (warm-up bars included):
  EMA(6)/EMA(18), 6/12/24-bar returns, and volatility as the mean absolute
  hourly log return over 24 bars. The momentum score blends the returns
  (24-bar weighted most) with the EMA spread, divided by volatility, so a
  calm steady climber outranks a wild spike of the same size.
- **Targets**, reset every 24 scored bars: half the exposure is an
  equal-weight core over all seven names; the other half follows positive
  momentum scores, inverse-volatility scaled. Each name is capped at 24%
  of equity.
- **Regime exposure**: about 97% invested when breadth (names above their
  EMA(18)) is healthy and SOL is above its own EMA(18), stepping down
  through 85% and 62% to 38% in a broad downtrend, capped at 50% after a
  5% SOL drop over 24 bars, and lifted back to at least 85% on a 1% SOL
  bounce over 6 bars — rebounds after a washout are fast in these names,
  and a slow regime filter misses them.
- **Execution discipline**: positions move toward targets only when the gap
  exceeds 5% of equity, so the 10 bps fee and slippage are not paid for
  noise. A cash buffer means rotations never wait on sell proceeds (which
  cannot fund buys in the same reply); refused orders retry while the gap
  remains. Slippage is capped at 300 bps from the decision close.
- **Risk exits** override targets at any bar: 12% under cost, 15% under
  the highest close since entry, or a close 3.5% under EMA(18) with
  EMA(6) below it. The symbol is then benched for 12 bars. The stops are
  deliberately wide: hourly memecoin noise whipsaws tight stops.
- **Cold start**: with almost no history (a window with no warm-up) the bot
  starts near fully invested equal-weight like the baseline, then tilts
  and de-risks as history builds.

The bot is fully deterministic and offline: float arithmetic on bar data
only, no clock, environment or randomness, ties broken by symbol name. It
speaks the `agent-fun/bars-replay/v1` protocol through the vendored SDK in
`vendor/makefun-bars.ts`.

## Local results (dev window)

On the kit's dev dataset via `grade-local` (process driver): Net PnL
-270.84 USDC on 10,000 USDC capital versus -869.34 USDC for the
buy-and-hold baseline on the same window, 33 trades, max drawdown 3.57%,
0 rejected orders, guardrails met, and the regrade reproduced the action
log byte for byte. The dev window was a broad sell-off; the margin came
mostly from cutting exposure rather than from picking winners.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, vendored
- `LICENSE` — MIT
