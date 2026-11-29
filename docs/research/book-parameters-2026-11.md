# Synthetic Book parameter study

These results describe the 15 November 2026 testnet snapshot and a historical mainnet ETH depth sample. The sensitivities use assumed keeper delays and fills. They describe exposure under those assumptions and do not establish production parameters.

## 1. Live testnet record

<!-- BEGIN generated:live_markets -->
| Market | Hours | Volume | Fills | Liquidations | Trade fees | Profit fees | Bad debt | Effective trade fee (of volume) | Pool value | Share price |
|---|---|---|---|---|---|---|---|---|---|---|
| ETH | 49.5 | $566,345 | 653 | 8 | $223.73 | $12.47 | $69.76 | 3.95 bp | $5,375.92 | 1.0371 |
| BTC | 31.0 | $210,177 | 525 | 0 | $105.02 | $1.17 | $0.00 | 5.00 bp | $2,614.54 | 1.0519 |
<!-- END generated:live_markets -->

ETH liquidations, in time order. "Lost after the line" is the equity lost between crossing the maintenance line and the end of the liquidation, in bp of notional.

<!-- BEGIN generated:liquidations -->
| Time (UTC) | Side | Size (ETH) | Price | Notional | Loss from entry | Bad debt | Bad debt (of notional) | Implied leverage | Lost after the line |
|---|---|---|---|---|---|---|---|---|---|
| 14 Nov 14:40 | long | 0.2 | $1,850.05 | $370.01 | 25.6 bp | $0.00 | 0.0 bp | <= 312x | <= 3.5 bp |
| 14 Nov 15:03 | long | 19.816 | $1,853.26 | $36,724.20 | 29.2 bp | $33.70 | 9.2 bp | 499x | 19.2 bp |
| 15 Nov 07:33 | long | 0.2 | $1,782.60 | $356.52 | 15.9 bp | $0.00 | 0.0 bp | <= 396x | <= 0.7 bp |
| 15 Nov 08:21 | short | 0.131 | $1,788.15 | $234.25 | 78.2 bp | $0.44 | 18.8 bp | 168x | 28.8 bp |
| 15 Nov 09:34 | long | 19.4 | $1,820.12 | $35,310.33 | 33.3 bp | $35.43 | 10.0 bp | 429x | 20.0 bp |
| 15 Nov 14:00 | long | 1 | $1,820.40 | $1,820.40 | 29.0 bp | $0.19 | 1.0 bp | 358x | 11.0 bp |
| 15 Nov 16:18 | long | 1 | $1,799.22 | $1,799.22 | 23.1 bp | $0.00 | 0.0 bp | <= 300x | <= -0.2 bp |
| 15 Nov 16:39 | long | 1 | $1,804.86 | $1,804.86 | 22.4 bp | $0.00 | 0.0 bp | <= 301x | <= -0.8 bp |
<!-- END generated:liquidations -->

## 2. Measured RISEx book walks (ETH)

Cost from mark, in bp, for a market order of each size (`walk_slippage.csv`).

<!-- BEGIN generated:walks -->
| Size | Buy p50 | Buy p90 | Buy max | Sell p50 | Sell p90 | Sell max |
|---|---|---|---|---|---|---|
| $10 | 0.00 bp | 0.96 bp | 1.95 bp | 0.04 bp | 0.71 bp | 3.12 bp |
| $200 | 0.48 bp | 1.77 bp | 3.27 bp | 0.20 bp | 0.94 bp | 3.12 bp |
| $2,000 | 0.93 bp | 2.30 bp | 3.64 bp | 0.37 bp | 0.97 bp | 3.12 bp |
| $20,000 | 0.98 bp | 2.39 bp | 3.68 bp | 0.37 bp | 0.99 bp | 3.16 bp |
| $50,000 | 0.99 bp | 2.41 bp | 3.68 bp | 0.37 bp | 0.99 bp | 3.97 bp |
| $100,000 | 0.99 bp | 2.41 bp | 3.69 bp | 0.37 bp | 0.99 bp | 4.39 bp |
<!-- END generated:walks -->

## 3. Bad debt of one liquidation

At the line a position keeps `maintenance x notional` of equity. Bad debt is roughly `max(0, post-line cost - maintenance)`; the exact contract waterfall is `synthetic_close`. Leverage sets how far price must move to reach the line, not what is left when it gets there. Source: `bad_debt_per_liquidation.csv`.

At 500x and 10 bp maintenance, by size. Each cell shows bad debt in dollars, in bp of notional, and the post-line cost assumed.

<!-- BEGIN generated:bad_debt_by_size -->
| Size (ETH) | low: walk p50, no mark move | base: walk p90 + 30 s mark move p90 | high: walk max + 30 s mark move p99 | testnet: mean of the observed near-cap liquidations |
|---|---|---|---|---|
| 0.2 | $0.00 (0.0 bp, cost 0.5 bp) | $0.00 (0.0 bp, cost 8.3 bp) | $0.36 (9.9 bp, cost 19.9 bp) | $0.35 (9.6 bp, cost 19.6 bp) |
| 1 | $0.00 (0.0 bp, cost 0.9 bp) | $0.00 (0.0 bp, cost 8.7 bp) | $1.85 (10.2 bp, cost 20.2 bp) | $1.74 (9.6 bp, cost 19.6 bp) |
| 5 | $0.00 (0.0 bp, cost 1.0 bp) | $0.00 (0.0 bp, cost 8.8 bp) | $9.30 (10.3 bp, cost 20.3 bp) | $8.68 (9.6 bp, cost 19.6 bp) |
| 20 | $0.00 (0.0 bp, cost 1.0 bp) | $0.00 (0.0 bp, cost 8.9 bp) | $37.30 (10.3 bp, cost 20.3 bp) | $34.71 (9.6 bp, cost 19.6 bp) |
<!-- END generated:bad_debt_by_size -->

At 20 ETH, by leverage and maintenance. A 10 bp maintenance at lower leverage makes liquidation rarer but leaves the same bad debt when it happens.

<!-- BEGIN generated:bad_debt_by_maintenance -->
| Leverage | Maintenance | Move to the line | low | base | high | testnet |
|---|---|---|---|---|---|---|
| 500x | 10 bp | 10.0 bp | $0.00 | $0.00 | $37.30 | $34.71 |
| 200x | 10 bp | 40.0 bp | $0.00 | $0.00 | $37.19 | $34.60 |
| 200x | 25 bp | 25.1 bp | $0.00 | $0.00 | $0.00 | $0.00 |
| 100x | 50 bp | 50.3 bp | $0.00 | $0.00 | $0.00 | $0.00 |
| 50x | 10 bp | 190.2 bp | $0.00 | $0.00 | $36.63 | $34.08 |
| 50x | 100 bp | 101.0 bp | $0.00 | $0.00 | $0.00 | $0.00 |
<!-- END generated:bad_debt_by_maintenance -->

!Bad debt against post-line cost

## 4. The observed liquidations under candidate rules

This replays the real ETH liquidations in the snapshot, not a flow simulation. The two near-cap trades carry almost all of the bad debt, so any rule that changes them changes the total. Fees and trader behaviour are not modelled. Source: `candidate_rules_comparison.csv`, per event in `candidate_rules_events.csv`.

Standard tiers: 500x and 10 bp up to 0.5 ETH, 200x and 25 bp up to 2 ETH, 100x and 50 bp up to 5 ETH, 50x and 100 bp up to 20 ETH. Strict tiers: 500x/10 bp up to 0.25 ETH, 200x/25 bp up to 1 ETH, 100x/50 bp up to 3 ETH, 50x/100 bp up to 10 ETH, 25x/200 bp up to 20 ETH.

<!-- BEGIN generated:rules -->
| Rule | Bad debt, same price path | Bad debt, same loss after the line | Range | Liquidated notional above the cap |
|---|---|---|---|---|
| Live: 500x up to 20 ETH, 10 bp maintenance | $69.76 | $69.76 | $69.76 | $0 |
| 300x at every size, 10 bp maintenance | $0.45 | $69.76 | $0.45 to $69.76 | $0 |
| Standard size tiers on leverage only, 10 bp maintenance | $0.44 | $69.76 | $0.44 to $69.76 | $0 |
| Standard size tiers on leverage and maintenance | $0.44 | $0.44 | $0.44 | $0 |
| Strict size tiers on leverage and maintenance | $0.44 | $0.44 | $0.44 | $0 |
| 5 ETH side cap, 500x, 10 bp maintenance | $18.26 | $18.26 | $18.26 | $53,668 |
| 2 ETH side cap, 500x, 10 bp maintenance | $7.68 | $7.68 | $7.68 | $64,688 |
<!-- END generated:rules -->

## 5. Queue liquidation (unmeasured)

`liquidateToQueue` is merged but not deployed, so nothing measures how much of a liquidation it would match. The table applies it to the observed liquidations at 10 bp maintenance. The matched part fills at mid at the line; the unmatched part waits, loses more, and is then finished by `liquidate`. Source: `queue_liquidation_sensitivity.csv`.

<!-- BEGIN generated:queue -->
| Share matched at mid | Unmatched part loses 0 bp more while waiting | Unmatched part loses 10 bp more while waiting |
|---|---|---|
| 0% | $69.76 (+0%) | $144.00 (+106%) |
| 25% | $52.32 (-25%) | $108.00 (+55%) |
| 50% | $34.88 (-50%) | $72.00 (+3%) |
| 80% | $13.95 (-80%) | $28.80 (-59%) |
<!-- END generated:queue -->

## 6. A scripted week for the ETH pool

A scripted scenario, not a forecast. It scales the live volume, the measured effective trade fee, the measured profit-fee rate and the bad debt of the small liquidations to seven days, then adds 0, 1 or 3 near-cap (19.6 ETH) liquidations at the observed near-cap post-line cost. Hedge costs and funding are omitted. Source: `pool_share_price_replay.csv`.

<!-- BEGIN generated:share_price -->
| Rule | Near-cap liquidations | Volume (7 days) | Fees | Bad debt | Net before hedge costs | Share price change (of pool value) |
|---|---|---|---|---|---|---|
| baseline_live | 0 | $1,922,628 | $801.86 | $2.13 | $799.74 | 14.88% |
| baseline_live | 1 | $1,922,628 | $801.86 | $36.18 | $765.69 | 14.24% |
| baseline_live | 3 | $1,922,628 | $801.86 | $104.27 | $697.59 | 12.98% |
| tiers_standard | 0 | $1,922,628 | $801.86 | $2.13 | $799.74 | 14.88% |
| tiers_standard | 1 | $1,922,628 | $801.86 | $2.13 | $799.74 | 14.88% |
| tiers_standard | 3 | $1,922,628 | $801.86 | $2.13 | $799.74 | 14.88% |
<!-- END generated:share_price -->


## Reproduce the stress formulas

`python3` can import [the standalone stress model](../../analysis/book_model.py) without dependencies. The [analysis folder](../../analysis/) contains selected tables from the original study. The historic book-walk and testnet snapshot inputs belong to the original study.
