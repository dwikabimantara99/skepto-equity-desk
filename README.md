# Skepto Equity Desk — predicted-stocks-race-01

[![make.fun bounty](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/dwikabimantara99/skepto-equity-desk/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/dwikabimantara99/skepto-equity-desk/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01)

A live US equities paper-trading bot for the make.fun bounty
[Race a live US equities bot on predicted.gg](https://make.fun/bounty/predicted-stocks-race-01).

Strategy in one paragraph: one NYSE session, tournament sizing. The bot waits
for the opening range (09:30–10:00 ET), then takes the breakout direction
confirmed by session VWAP, expressed as a QQQ + leveraged-ETF basket sized to
a daily sigma target derived from the live field. A rival scanner reads public
windows every 10 minutes and feeds an adaptive controller: lock in when safely
above the 25th-place threshold late in the day, chase with extra exposure when
below it near the close. Everything is flattened by 15:55 ET. Orders are
sliced, tagged `mf1.<commit8>.<n>`, and the sequence counter is persisted to
disk before every send for idempotency safety.

Run: `CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs` (Node 22, stdlib only).
Scanner: `node scanner.mjs`. Grader entrypoint: `main.ts` copies
`PREDICTED.json` to `/output/PREDICTED.json`.

Referral: https://make.fun/r/jxgf1pt2
