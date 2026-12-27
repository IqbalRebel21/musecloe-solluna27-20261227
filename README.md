# Solluna27 — Six-Bar Washout Ladder

[![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/IqbalRebel21/musecloe-solluna27-20261227/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/IqbalRebel21/musecloe-solluna27-20261227/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)

A deterministic paper-trading bot for the hourly SOL/USDC challenge
(`agent-fun/bars-replay/v1`, 7 symbols, long only, 25% weight cap,
10 bps fee + 5 bps slippage per side, fills at the next bar's open).

## Strategy

On the dev window a shallow 1–3 bar dip kept falling, but a deep six-bar
washout tended to bounce over the following hours. The bot therefore waits
for the washout and builds each position as a ladder of tranches:

- **Open:** trailing 6-bar return ≤ −2% buys a first tranche of 8% of
  equity (12% when the washout is ≤ −3.5%, where the bounce is strongest).
- **Add:** each further 0.6% fall below the last tranche's fill price buys
  another 8%, up to a 22% per-symbol cap (inside the 25% weight cap).
- **Take profit:** a tranche is sold whole once the close is 1.3% above
  its fill price — about 4× the 30 bps round-trip cost.
- **Catastrophe stop:** a position 6% underwater on average cost is sold
  entirely; the ladder harvests bounces, it does not ride collapses.
- Candidates compete for cash deepest-washout first; buy orders carry a
  100 bps slippage cap so a gap-up open is skipped, sell orders are
  uncapped so exits always fill. Tranches are booked from actual fills,
  so a rejected order never corrupts the ledger.

No clock, no randomness, no environment reads: the two grading runs
produce byte-identical action logs.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Grade locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Dev-window result: net PnL +$528.29 on $10,000 (buy-and-hold ≈ −$869),
93 trades, max drawdown 3.28%, +$437.68 at 2× fees, 0 rejected orders,
reproduced byte for byte on regrade.

## License

MIT — see [LICENSE](LICENSE).
