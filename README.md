# Pump.fun Paper Sprint — Second-Wave Breadth Bot

[![make.fun bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/silver-wren-74/pumpfun-azazex-sprint-entry-2/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/silver-wren-74/pumpfun-azazex-sprint-entry-2/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the [make.fun](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
pump.fun replay sprint. It does not snipe launches: it waits for second-wave
breadth (many distinct buyers, real SOL in the curve, dev still holding,
fresh positive flow, limited runup), stakes modestly inside the harness
order cap, and exits fast on take-profit, stop-loss, trailing stop, time
stop, or a dev sell. A late probe mode relaxes filters so the
20-coin guardrail is met in quiet windows.

Run: `node main.ts` (Node 22.18+, speaks agent-fun/replay/v2 on stdin/stdout).
