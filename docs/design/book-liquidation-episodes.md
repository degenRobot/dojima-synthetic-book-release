# Synthetic book: liquidation episodes

Status: design, 20 November 2026, revised after two independent reviews the same day. Measurement only: no contract change, no Ponder schema change, no change to the bots' size or leverage, and no change to how the keeper decides.

## What an episode is

An episode is everything between a position first being seen below maintenance and that position leaving the liquidation path. Each episode belongs to one **position lifecycle**: the run of a trader's `Filled` events on one book, from the fill that moves the size off zero to the fill that brings it back. A fill cannot flip a position through zero (`FlipNotAllowed`), so lifecycles never overlap.

**Key**: `chainId:book:trader:open:n`.
- `open` is the `tx:logIndex` of the lifecycle's opening fill.
- When that fill is older than the indexed history, `open` is `u` plus the first covered row's `block:logIndex`, and the episode carries `openKnown: false`. It is never silently a different fill.
- `n` counts episodes inside the lifecycle, from 1. A liquidation event (`Liquidated` or `LiquidationQueued`) starts episode `n+1` when no episode of that lifecycle is open.
- Every part comes from final logs, so rebuilding gives the same key.

## Chain half: derived from Ponder's `activity` table, never stored

Ponder already stores every book event of both books with its raw arguments: `Filled.source`, `Liquidated.size` and `equity`, `LiquidationQueued`, `Queued`, `QueueCancelled`, `MarginDeposited`, `BadDebt`. Ponder's build ID leaves out `src/api/`, so a new read route does not re-index. The episodes survive the RPC pruning around 11 December wherever the Ponder database survives. The API's in-memory scanner is not used: it drops those arguments, rescans from the chain on every start, and trims old rows.

The episodes are rebuilt per trader in log order (block, then log index). Fills are attributed to a liquidation as follows:

- **Market or matched close.** A `Liquidated` log owns the trader's reducing fills immediately before it in the same transaction, up to `|Liquidated.size|`. Fills earlier in that transaction are not owned. `_liquidate` settles first (`_sync`), so the trader's own earlier queued order can settle there as a `Resting` fill. This rule also handles two `Liquidated` logs in one transaction.
- **Queued close.** The book allows one pending entry per trader, and the logs say who owns it. `Queued` followed by `LiquidationQueued` in the same transaction makes it the liquidation's, with `|size|` remaining. `QueueCancelled` ends any entry; the contract emits it from `cancelQueued`, `closeAtMarket` and `_liquidate` alike. While the liquidation's entry is open, the trader can place nothing else (`OrderPending`), so their reducing `Queue`/`Resting` fills consume it until it is used up or cancelled.

An episode closes as:
- `completed`: the position is flat;
- `intervened`: the trader made a fill the liquidation does not own;
- `topped-up`: a `MarginDeposited` arrived.

Otherwise it is `queued` (the liquidation's entry still waits) or `partial` (a `Liquidated` left size and nothing waits). Several liquidation transactions with none of those between them are one episode with several attempts.

## Keeper half: legs, persisted on the volume

Only the keeper sees what never reaches the chain: when it first read a trader below maintenance, refusals (`NothingFilled`, `OrderPending`), waits on the queue route, and sends whose fate came later.

Each book lane writes its own file, scoped by chain and book: `/data/book-episodes.json` and `/data/book-btc-episodes.json`. Writes use temp-and-rename. They happen when something material changes; a collapsed refusal's count alone is written at most once a minute. The recorder can never stop the lane: every call goes through a guard that logs `episodes_error`, a failed write keeps the record for the next one, and a file that does not parse is moved aside at start. Errors are logged at most once a minute per kind, with a count of those suppressed. The file has no single-writer lock: each lane owns its own path (`KEEPER_EPISODES`), and one process runs per lane.

One record, a **leg**, covers one continuous stretch in which one process saw one trader below maintenance:
- `id`: `chainId:book:trader:firstBlock`;
- `first`: the pass's head block, block time, mark, size, equity, margin bps and maintenance bps. The lane's decision reads stay at the latest block, unpinned as before, so the head is the lowest block the read can have seen. For a new leg the recorder makes one read of its own, pinned to that head and after the liquidations. If the trader is below there, the head is exact (`blockExact`); otherwise the next pass's head is the upper end (`blockAtMost`);
- `lastHealthyBlock`: the head of this process's previous healthy read of the trader, `null` after a restart. A read that failed (`readMany` gives null, and the size then reads as zero) is unknown: it marks nothing healthy and closes nothing;
- `readGapBlocks`: the block distance between those two heads;
- `attempts`: function, head block, wall time, outcome, transaction hash, nonce and receipt block. The hash and its later fate (`tx_confirmed`, `tx_reverted`, `tx_dropped_nonce_consumed`) come from the sender's own log events. Identical consecutive refusals collapse into one row with a count and the first and last block;
- `closed`: block and reason. A leg closes on the first read that finds the trader healthy or flat, or with a size that grew or changed sign;
- the lane's liquidation route and settings, and the book's implementation address.

On restart the file is loaded. An open leg whose trader is still below maintenance with the same size sign stays open. Any other open leg is closed as `restart` at the first read.

**Join**: a leg attaches to the chain episode of the same trader whose block interval (from the episode's lifecycle open to its close) overlaps the leg's. One episode can carry several legs: a partial liquidation, then healthy, then below again. Attempts with a hash are matched to the chain transactions directly. A leg that overlaps no chain episode is reported as `observed-only` under its own `id`. An episode with no leg has `legs: []`.

## Time: the crossing is a bound

The crossing is reported as `(lower, upper]` with its source, from the episode's earliest leg:
- `keeper`: that leg's `lastHealthyBlock`, and `first.block` when exact, else `blockAtMost`, else unknown;
- `keeper-open-below`: the earliest leg had no healthy read; the lower end is the lifecycle open, or unknown;
- `walk`: the export reads `isLiquidatable(trader)` at the blocks before the first liquidation, one block at a time, back to the first `false`. Capped at 2,000 blocks; past the cap it reports `more than 2,000 blocks`. This finds the start of the run that ended in the liquidation, not an earlier excursion. The results are written to the export file, because archive state is pruned too;
- `none`: the lower bound is the lifecycle open, or unknown when `openKnown` is false.

Delays are ranges taken from the bound. `first observed → first attempt` is exact in keeper wall time. Nothing defaults to 30 seconds.

## Cost after the line

All figures are per episode, in USD and in bp of the notional at the first liquidation.

- **Observed:** the `equity` in each `Liquidated`, the fills with their source, price and fee, the `reward`, and the `BadDebt` booked in the episode's transactions.
- **`lineOvershoot`:** at the first `Liquidated` log, (size × mark × `maintenanceBps`) − `equity`. The size is the position just before that log's own fills, so after any queue fills. The mark is that block's, and the `maintenanceBps` is the one in force there (the latest `ParamsSet` in `book_event_raw`). It is `null` without a mark, and for a queued close with no `Liquidated` yet.
- **`executionCost`:** Σ |closed| × (mark − price) for a long, or (price − mark) for a short, over `Market` and `Queue` fills, signed so that a favourable match reduces it. `Market` prices include the RISEx taker fee, and the response says so. `Resting` fills are excluded: they are logged at settlement, at the resting tick, so the mark at that block measures drift instead.
- **`waitDrift`:** Σ |closed| × (mark at the first liquidation − mark at the fill), signed by side, for fills that came through the queue. This is the cost of waiting.
- **Estimated:** the liquidation fee on order size, from the `liquidation` table's `estFee` and marked estimated.

`BadDebt` is the part of these losses the trader's margin did not cover. It is reported beside them, never added to them.

## Where it is served

- **Ponder:** `GET /labs/ponder/book/episodes?market=ETH|BTC[&toBlock=]` returns the chain half. Its pure derivation lives in `packages/labs/src/episodes.mjs`.
- **API:** `GET /labs/book/pool/episodes?market=ETH|BTC[&toBlock=]` joins the legs. It adds the parameters in force (from `ParamsSet`), the head block's parameters, each leg's route and settings, and coverage. The flows response links to it.
- **Bases for bp:** every term but the overshoot is in bp of the whole position at the episode's first event, and the size buckets use that too. The overshoot is in bp of what was left at the first `Liquidated`, where it is measured.
- **Paging:** the Ponder route answers newest first, `limit` (default 200, at most 1,000) per page, `before=<startBlock>` to page back. At the head it re-derives at most once every 30 blocks.
- **Route label:** `route` is `queue` when a `LiquidationQueued` was emitted or the keeper's attempt was `liquidateToQueue`. A `liquidateToQueue` that matched in full leaves the same logs as `liquidate`, so without a keeper leg it reads `market` with `evidence: chain`.
- **Two simplifications, counted rather than changed:** an episode does not close on price recovery alone, and a tiny deposit ends one. The export counts episodes with several attempts or legs (`multiAttemptOrLeg`) and episodes ended by a deposit under 1 USDC that the same position's next liquidation follows (`possibleDustSplit`).
- **Export:** `backend/indexer/scripts/episodes-export.mjs` runs the walk-back, reads marks at the fill blocks, and writes distributions by route and size bucket. These carry sample counts, bound widths, and counts of episodes with no leg, no bound, an unknown open or no mark.

## First run, 20 November 2026

The export was run over each book's whole history (ETH from block 59,494,968 and BTC from block 59,561,429, both to about 60,101,800), with the chain half rebuilt from the RPC's logs because the route was not yet deployed. There are no keeper legs yet: those start when the lanes run this change. The walk-back found every crossing.

- **ETH:** 46 episodes, one per position, each completed by a single market liquidation. That is the same 46 `Liquidated` events the flows route counts, so no position was liquidated twice. Their bad debt totals 172.868257 USDC, which matches the flows totals.
- **BTC:** no episodes.
- **Crossing to last fill:** median 1 block, 90th percentile 3, longest 22.
- **Execution cost against the mark** (all sizes): median 7.1 bp (7.5 bp against the end-of-block mark), 90th percentile 18.0 bp, highest 20.7 bp. Overshoot below the line: median 2.1 bp. Bad debt: median 0.5 bp, 90th percentile 10.4 bp.
- **The eight positions over $10,000:** execution median 14.8 bp, bad debt median 6.4 bp.

The ETH book runs at 10 bp maintenance. A one-block delay plus a market sale that costs about 7 bp at the median and 18 bp at the 90th percentile is enough to turn many liquidations into bad debt. This sample (simulated traders plus a few manual stress trades) cannot calibrate a maintenance schedule, which is issue 105's controlled drills.
