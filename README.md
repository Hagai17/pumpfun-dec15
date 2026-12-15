[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Hagai17/pumpfun-dec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Hagai17/pumpfun-dec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

# Graduation-Zone Momentum

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL of paper money, at most 5 open positions, orders
capped at 1% of a curve's real SOL reserve per batch, 2-slot latency, and curve
fees of about 1.25% per side. Ranked by net PnL on a forward 6-hour window;
the guardrail is a round trip of at least 0.01 SOL on at least 20 coins with
maximum drawdown at most 50%.

## What the dev data showed

On the kit's 24-hour dev window (1,222 coins, 126,801 trades), unconditional
forward returns after the 2-slot latency are negative at every horizon
(25/100/400 slots), and every kit baseline loses after fees in a local replay:
hold-cash 0, equal-weight −0.019 SOL, pilot sniper −0.471, pilot reversion
−4.246, pilot momentum −9.478. The one broad region with positive gross
forward returns was coins in the graduation approach zone — real SOL reserve
roughly 50–65 of the ~85 SOL needed to complete — while price is still near
its peak. A take-profit/stop-loss race there was modestly positive in each of
the four 6-hour quarters; fresh launches, dips far below peak, and reserves
above ~70 all had negative expectancy after fees.

## Strategy

- **Main book** (`strategy.ts`): buy only the graduation zone (real reserve
  51–65 SOL, age at least 50 slots, price within 20% of its peak, non-collapsing
  60-slot net flow with at least 4 distinct buyers, no vertical chase). First
  tranche 0.35 SOL, adds of 0.30 SOL only while price holds at or above the
  first entry, at most 1.0 SOL per coin and 4 main positions — small enough
  that our own price impact stays well under the fee bill.
- **Exits**: whole position on +17% take-profit, −13% stop-loss, a 12% trailing
  stop once up 10%, real reserve collapsing below 38 SOL, or 500 slots held.
  Sells go out with wide slippage so exits are not refused; buys allow 8%.
- **Guardrail probes**: a 6-hour window may not offer 20 graduation-zone coins,
  so on a pace schedule the bot buys 0.012 SOL of a liquid coin (reserve at
  least 8 SOL) and sells as soon as the buy lands. Each probe costs roughly
  the round-trip fees on 0.012 SOL; filling the 20-coin guardrail this way
  costs about a hundredth of a SOL in total, and one position slot is always
  reserved for a probe.

Parameters were chosen from the middle of the region that stayed positive in
all four 6-hour quarters of the dev window, not its single best cell. The
first version traded a wider 45–72 SOL zone and lost in three quarters
(−1.45 SOL overall); narrowing to the graduation zone and softening the stop
was the revision that fixed it.

## Local backtest (kit replay model, dev window)

| bot | full 24h net | Q0 | Q1 | Q2 | Q3 (6h quarters) |
| --- | ---: | ---: | ---: | ---: | ---: |
| this bot | **+2.180 SOL** | +0.183 | +0.626 | +0.363 | +0.751 |
| hold cash | 0 | 0 | 0 | 0 | 0 |
| equal weight | −0.019 | −0.017 | −0.055 | −0.048 | −0.040 |
| pilot sniper | −0.471 | −0.061 | −0.090 | −0.240 | −0.131 |
| pilot reversion | −4.246 | −1.316 | −1.035 | −1.065 | −0.559 |
| pilot momentum | −9.478 | −5.502 | −7.096 | −9.833 | −0.310 |

This bot on the full window: 184 fills, 44 coins, 55 round trips (20 wins),
max drawdown 3.1%; each quarter trades 26–29 distinct coins, above the
20-coin guardrail. Quarters count only coins created inside the quarter, to
mimic the forward final window. The kit's own `grade-local` (process driver)
agrees: net PnL +2.234 SOL, 185 fills over 44 coins, 55 round trips, max
drawdown 3.13%, guardrails met, +1.488 SOL at 2x fees, and the second
execution reproduced the action log byte for byte. Past dev performance is
one sample, not a forecast: the final window is unseen chain data.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the trading logic; a pure function of the batch stream
  (no clock, no randomness), so both graded executions agree byte for byte.
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied byte for byte.
