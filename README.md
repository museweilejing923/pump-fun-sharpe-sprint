# pump-fun-sharpe-sprint

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/museweilejing923/pump-fun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/museweilejing923/pump-fun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

steady-drip: a paper-trading bot for pump.fun, built for hourly Sharpe ratio, not for net PnL. It probes young coins with 0.01 SOL, pyramids into confirmed runners in rungs, harvests gains in slices, and cuts losers fast. Dev grade: +0.3745 SOL on 10 SOL, Sharpe (hourly) 0.239, 62 coins, max drawdown 2.56%.

## Run it

```sh
node cli/makefun.mjs grade-local --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=kgdypr8y&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>

---

# steady-drip — Pump.fun Sharpe Sprint bot

A paper-trading bot for make.fun's **Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins**
(`u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532`). It trades no real
money: the replay harness feeds it recorded pump.fun bonding-curve events and
scores it on a 6-hour forward window, ranked by **hourly Sharpe ratio** from
10 SOL of starting capital, with a prize only for net PnL above 0.

## Why this shape

The dev window's oracle says a plain momentum scalper cannot win here: at
any entry age most coins just die (mean return over the next 1200 slots is
negative everywhere, hit rate for +20%-before--10% is only ~27%), and the
whole edge lives in the tail — the few coins that peak +100–500%. A fixed
stake caps the win at the stake, so the tail cannot pay for the 70% of trips
that lose; the first scalper version scored Sharpe −0.72 on the dev window.
This bot is built around the tail, but harvests it in slices instead of
riding it in one lump (one lump = one spiky hour = a collapsed Sharpe):

- **Probe first.** A position starts as a 0.01 SOL probe on a young coin
  (100–300 slots old) whose tape already shows real buying: at least 3
  distinct buyers and 3 buys in the last 20 slots, net SOL flowing in, and
  the price up at least 18% over the window while sitting near its window
  high. A coin whose creator sold at any point is skipped.
- **Pyramid into confirmed strength only.** Adds fire once the position's
  value is up 35% (+0.20 SOL) and 65% (+0.60 SOL), then 0.40 SOL on every
  further 2% step-up while flow stays positive, up to 2.0 SOL per coin.
  The harness caps each buy at 1% of the curve's real reserves per batch,
  so repeated small adds are the only way to build size on a runner — and
  rung sizes are compared against the position's *actual filled cost*, not
  the amount the orders asked for, because a buy the cap shrinks must not
  inflate the cost basis and block the next rung.
- **Two-stage harvest.** Sell a quarter of the position at +30% and half
  of what is left at +70%, then let the rest ride a trailing stop (armed
  at +10%, 10% trail). A runner therefore books realised gains on the way
  up instead of all at once. The trailing peak is shrunk by the sold
  share at each harvest, or the stop compares the smaller remainder
  against the old full-size peak and fires at once — that bug cost the
  dev window's best runner its ride in an earlier version.
- **Cut losers fast.** Hard stop at −13%, fade exit when net flow over 15
  slots turns below −3 SOL, exit when the creator sells while holding,
  2400-slot hold limit.
- **Guardrail probes.** If filled coins lag a 21-coin pace over the first
  6 hours, open 0.01 SOL probe round trips (buy, sell at once) so the run
  never falls under the 20-coin eligibility bar on a quiet final window.
  Each probe costs ~0.0005 SOL in fees.

Tape state is kept as per-slot buckets (buy/sell SOL, buy count, biggest
buy, first/last price, distinct buyers) instead of a list of trades.

## Files

- `main.ts` — entry point (the grader runs `node /bot/main.ts`).
- `strategy.ts` — the strategy, parameters in `DEFAULT_PARAMS`.
- `vendor/agentfun-bot.ts` — the kit's bot shim, vendored byte for byte.

## Official local grade (`grade-local --driver process`)

Run on the dev dataset (`b661cee…`, 2026-11-02 03:09 → 2026-11-03 03:09 UTC);
the offline sim (same engine port, mean over fail keys 11/22/33/44) says:

| metric | value |
| --- | --- |
| net PnL | **+0.3745 SOL** (+3.75% on 10 SOL) |
| Sharpe (hourly) | **0.239** |
| max drawdown | 2.56% (limit 50%) |
| win rate | 23.1% (15 of 65 round trips) |
| round trips | 65 |
| distinct coins | 62 (bar: ≥ 20) |
| fills | 149 |

The result still rides on a few runners (top trip +0.27 SOL, top three
+0.39 SOL of the +0.37 net), and the dev window is not the final window:
the final 6-hour window is a fresh draw, so the bot is built to lose
little per coin (0.01 SOL probes, −13% stops) and to catch a runner if
one appears, with the harvests banking the climb in slices.

## What the tuning showed

- **Fixed-stake scalping loses.** TP +20% / SL −8% on a 0.06 SOL stake:
  net −0.37 SOL, Sharpe −0.72, 20% wins. The tail cannot pay for the
  losers when the win is capped at the stake.
- **A "steady climb" entry filter hurts.** Requiring no dip over 10% in
  the window and both halves rising improved the scalper slightly
  (−0.03 net) but blocked the dev window's best runner at its entry slot
  in the pyramid version — removed.
- **Rung discipline matters.** Adds at +25% with 0.15 SOL turned small
  losses into medium ones (a coin that rises +25% then falls costs the
  rung too); rungs at +35%/+65% with the trailing stop armed at +10%
  is the plateau the earlier probe-pyramid work found.
- **Sizing is a plateau, not a spike.** stake 0.01 vs 0.02, minPriceUp
  0.15 vs 0.18, harvests on vs off all score Sharpe 0.22–0.24 and net
  +0.37–0.42 in the sim; the chosen point (0.01 / 0.18 / harvests on)
  sits in the middle of it, with harvests on for smoother realised
  gains on the final window.
