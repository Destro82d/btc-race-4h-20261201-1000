# btc-race-4h-20261201-1000 — cbBTC 1-minute scalp-race bot

![competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)
![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Destro82d/btc-race-4h-20261201-1000/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Destro82d/btc-race-4h-20261201-1000/reward.svg)

Entry for the [make.fun](https://make.fun) BTC scalp race
(`btc-race-4h-20261201-1000`): a bot that trades Coinbase Wrapped BTC
(cbBTC) against USDC minute by minute under the `agent-fun/bars-replay/v1`
protocol, starting from 1,000 USDC of paper money. Referral code:
`zg3mv6w3`.

## Strategy

The bot is a causal race engine with three cooperating modules. Every
decision is a function of past bars only: no wall-clock reads, no
randomness, no memorised schedule.

1. **Core leg engine.** Buys breakout thrusts (15-bar return above
   threshold, or 30-bar return above 36 bps, at a 30-bar closing high)
   inside a slow uptrend context — the 60-bar mean rising and price
   above the 120-bar mean. While history is short (the first two hours
   of a race) a stricter fast context applies (EMA 10 above EMA 34,
   60-bar return above 22 bps) at half size. Exposure is staged: an
   initial 62% of equity, a confirmation add after a pullback-then-new-
   high, and one dip add 34 bps below the peak. In an established
   uptrend (240-bar return above 25 bps) it also enters on 16 bps
   pullbacks so slow grind legs are not missed. Exits: a 58 bps hard
   stop, a 125 bps trailing stop (105 bps under the fast context),
   trend break, 60-bar momentum collapse, or a 320-bar time stop.
   Order size is capped so modelled price impact stays near 13 bps
   against the latest pool depth.
2. **Swing dip module.** In non-downtrend regimes, buys dips at least
   26 bps below the 20-bar mean on a green bar, sized at 30% of equity
   (halved when the 120-bar trend is negative). Exits use a trailing
   take-profit (armed at +26 bps, 14 bps trail), a 95 bps hard target,
   a 40 bps stop, and a 45-bar time stop. It rotates into the core
   engine the moment a breakout leg starts.
3. **Pacing controller.** The race guardrail requires at least 20
   filled orders in 240 bars. The controller keeps the filled-order
   count on a one-per-10.5-bars track: it loosens swing dip thresholds
   when behind pace, takes small ($105) reversal-confirmed pacing
   trades when flat (dip-buy entries with a trailing take-profit; the
   entry conditions loosen in two further tiers only when the pace
   deficit grows), and trims then re-adds a 24% slice of a core
   position when long and behind pace. Core orders are sliced into
   two or three chunks of at least $100, which spreads price impact
   and adds filled orders at no extra cost. In cold-start 240-bar
   simulations of every dev block, the controller lands on 20–22
   filled orders — above the guardrail with margin, without forcing
   trades while a profitable core position is running.

Risk controls: a drawdown brake halves risk above 7% drawdown and
flattens and latches above 14% (releasing below 7%), far before the
25% guardrail. Flat bars never trigger entries, so the bot does not
churn on no-move minutes.

## Verified dev results

Graded locally with the kit harness
(`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`):

- Net PnL: **+12.71 USDC** on the 1,440-bar dev window (dev gate: pass)
- Trades: 138 filled orders, 0 rejected
- Max drawdown: 1.10%
- Fees: 7.80 USDC; net PnL at 2x fees: **+4.92 USDC**
- Guardrails: met (trades, symbols, drawdown)
- Determinism: the harness's two executions reproduce byte for byte
  (action log sha256
  `68b0d63fd4b35aa8ad514fc24575b908c56fec410df32c81ec6bee1820f80540`)

Robustness checks on the dev window (independent replay of the same
strategy): the continuous dev run is profitable in four of its six
4-hour blocks; six cold-start 240-bar race simulations each clear the
20-trade bar with drawdown under 0.7%; the pseudo-race on the final
240 dev bars finishes at +1.17 USDC with 21 trades.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library
  only via the vendored shim)
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim
- `LICENSE` — MIT
