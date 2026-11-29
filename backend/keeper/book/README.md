# Synthetic book keeper

The keeper lane for the synthetic perps queue book (`contracts/src/synthetic-book/SyntheticQueueBook.sol`), whose waiting traders are mirrored by one resting order on RISEx. One process; it starts in observe mode and needs no key. The keeper's shared runtime, configuration, logging, health and recovery are described in the [keeper README](../../../docs/operations.md).

Files: `main.ts` (the loop), `core.ts` (pure decisions: `planTend`, trader health, alerts), `rehearsal.ts` (fork rehearsal), `core.test.ts`. They use `../shared/` .

## What it watches and sends

| Lane | Watches | Does | Never does |
|---|---|---|---|
| Synthetic book (`book/main.ts`) | The book: the queue against its resting RISEx order (side, waiting, filled but unsettled, resting price), RISEx's best bid, ask and mid, the mark, traders' net against the RISEx position, pool value, the book's RISEx equity and maintenance margin, RISEx order role 14, and every trader's margin and queued order | `tendOrder()` when RISEx has filled part of the resting order, when the order has gone stale against the mark or the mid, or when a queue at or above RISEx's minimum has no order; `liquidate(trader)` when the contract says the trader is liquidatable | Trade for a trader or for the pool. Place a RISEx order itself (the contract does, inside `tendOrder()`). Change parameters. Liquidate its own address. Act on a `VenueMismatch`, a negative pool value or a gap between the RISEx position and the traders' net: those are reported only |

## Run it

Commands run from `backend/keeper`. Check the configuration and the connection (prints one `config_ok` line and exits):

```sh
RISEX_NETWORK=testnet KEEPER_CHAIN_ID=11155931 KEEPER_BOOK=0xb070893EC0a416AC72ddD77D226f9513B327B1f1 KEEPER_CHECK_CONFIG=YES npx vite-node book/main.ts
```

Run it (observe mode):

```sh
cd backend/keeper
RISEX_NETWORK=testnet KEEPER_CHAIN_ID=11155931 \
KEEPER_BOOK=0xb070893EC0a416AC72ddD77D226f9513B327B1f1 \
KEEPER_JOURNAL=./state/book-testnet.json npx vite-node book/main.ts
```

From the repository root: `npm run keeper:book` with the same environment. The contract is `SyntheticQueueBook` ([design](../../../docs/design/synthetic-book-queue.md)): a trader's order matches waiting traders on the other side at RISEx's mid, and what is left waits in a one-sided queue mirrored by one resting post-only order on RISEx at the mid. When RISEx fills that order, the head of the queue gets positions at its price, at the start of the next state-changing call. Traders are discovered from `Filled` logs since the upgrade block, 59,494,968, and only those with an open position are read on each pass.

Each pass reads two multicalls (`readBook`, `readBookTraders` in `@dojima/labs/state`) and logs one `book_state` line: mark, mid, best bid and ask, the queue (`side`, `waiting`, `unsettled`, `restingPrice`, `openOrders`), net size and open interest, the RISEx position and `mirrorGap`, pool value, the book's RISEx equity and maintenance margin, the order role, the `tend` decision, each open trader's size, equity, margin in bps against `maintenanceBps`, queued order and `action`, and `alerts`. A per-block read that decides the same as the last one logs nothing.

**`tendOrder()`** (`planTend` in `book/core.ts`). The owner decided on 13 November 2026 that a resting order going stale is the keeper's job alone, with no guard in the contract: a resting buy fills at its own price however far the market has fallen. The lane calls `tendOrder()`, in priority order, when:

| `why` | When |
|---|---|
| `settle` | RISEx has filled some or all of the resting order and it is not settled. Settling gives the traders their positions, so their margin and liquidation are checked against them, and re-places the remainder |
| `stale` | The mark has moved against the order since the lane first saw it (down under a resting buy, up over a resting sell) by more than the tolerance |
| `mark-moved` | The mark has moved the other way by more than the tolerance: the order is too far from the market to fill |
| `mid-moved` | RISEx's mid is more than the tolerance from the order |
| `place` | At least RISEx's minimum order (0.1 ETH) is waiting, no order rests, and the mid is inside the contract's mid-to-mark gate |

The tolerance is `KEEPER_TEND_BPS` of mark (default 5) or `KEEPER_TEND_TICKS` ticks, whichever is larger. Two calls are never closer than `KEEPER_TEND_MIN_INTERVAL_MS` (default 3,000); a due tend inside that window is retried when it ends. When nothing above holds, nothing is sent: a current order, an empty queue, a remainder under the minimum (it waits for a trader on the other side) and a mid outside the gate (the contract would place nothing) all log `tend.kind = "none"` with the reason. Without order role 14 a due tend is logged as `book_tend_blocked` and not sent.

Why the mark and not only the mid: `midPrice()` and best bid and ask are read while our order rests, so when it is at the touch the mid is pulled toward it by about a quarter of the spread, and a resting buy at the touch cannot see the market fall through the mid. The mark is not moved by our order. It is compared with itself when the order was placed, not with the order's price, because RISEx's mid and mark sit a few bps apart for minutes at a time (1.9 bps on 13 November) and a level check would re-price on every pass. The tolerance must be wider than a quarter of the spread (about 1 bp on testnet ETH) or the lane chases its own order. After a restart the reference starts from the current mark, so a move made while the lane was down is caught only through the mid.

**Trigger.** RISEx fills the resting order in its own transactions, which emit nothing on the book, and the mark and mid move with no event at all. The lane therefore reads the book once a block (`KEEPER_HEAD_EVERY`, default 1; about one second on RISE) whenever a position or a queue exists, on the WebSocket's `newHeads`. That one multicall already holds the unsettled fill, best bid and ask, the mid and the mark, so it is the cheapest trigger that sees every case; subscribing to RISEx's order-book events would need their layout (RISE has not documented it) and still miss mark moves. Book events (subscription on the book's address) and the 15-second poll also wake a pass. With no queue and no position, only events and the poll run.

**Trader liquidation.** A trader whose `isLiquidatable` is true gets `liquidate(trader)`, before any tend (a liquidation re-places the resting order itself). Waiting traders on the other side take what they can at mid; the rest is sold on RISEx. RISEx refuses a new order under its 0.1 ETH minimum but accepts one that only reduces the account's position, so a position under the minimum can still be sold there while the book's RISEx position is on the same side and at least as large. Otherwise, with nobody waiting on the other side, the position is marked `unfillable` (and counted in `alerts`). The simulation decides either way: the lane sends `liquidate` when it simulates, and logs `book_liquidation_blocked` instead when it reverts `NothingFilled`. The reward is credited to the keeper's own margin balance in the book (`withdrawMargin` pays it out). The keeper never liquidates itself.

**Two liquidation routes.** `KEEPER_LIQUIDATION_ROUTE` picks one; `market` is the default and is what the paragraph above describes.

| Route | What the keeper sends | What it costs |
|---|---|---|
| `market` | `liquidate(trader)`: waiting traders on the other side take what they can at mid, the rest is sold on RISEx in the same transaction | The sale walks RISEx's book. On a thin book a large position sells well under mark, and past the trader's margin the pool pays |
| `queue` | `liquidateToQueue(trader)`: waiting traders take what they can at mid, the rest goes to the front of the queue, ahead of every waiting order, and leaves through the resting order or the next trader on the other side. Then `liquidate(trader)` if it has not finished | No order walks the book. The position stays open while it waits and can lose more |

On the queue route the wait is bounded twice. The keeper sends `liquidate(trader)` once the queued liquidation has waited `KEEPER_LIQUIDATION_QUEUE_TIMEOUT_MS` (default 60,000), or once the trader's margin is under `KEEPER_LIQUIDATION_QUEUE_FLOOR_BPS` of maintenance (default 5,000, half). A trader already under the floor is sold on RISEx without queueing. While it waits the lane logs `book_liquidation_waiting`. A position RISEx would refuse to sell (`unfillable`) has no market route and waits in the queue for as long as it takes. The keeper remembers which liquidations it queued in memory only: after a restart it sends `liquidateToQueue` again, which moves the order to the front and restarts the clock. The reward is paid on the part that matched in the liquidating transaction; the part that waits pays none. `liquidateToQueue` needs the book contract from PR "queue liquidation" behind the proxy; until that upgrade the route must stay `market`.

**Reported, never acted on.** `book_venue_mismatch` for every `VenueMismatch` the book emits (from the stream, and from discovery's log scan in case the stream missed it); and in `alerts`: a negative pool value, a nonzero `mirrorGap` (RISEx position minus traders' net minus unsettled fills), pool value under the cover for open interest, a mid outside the gate, a missing order role, a queue under the minimum with no order, the book's RISEx account within 1.5× of maintenance, traders past bankruptcy, and liquidatable positions that can only leave through the queue.

**Liquidation episodes.** Telemetry only: it changes nothing the lane decides or sends, and its decision reads stay at the latest block as before. Every call into it goes through `safely`, so a failed write or a bug there logs `episodes_error` and the pass carries on. A failed write is kept and retried on the next one, and a corrupt file is moved aside at start (`episodes_file_reset`). `book/episodes.ts` keeps one record (a leg) per stretch in which this lane read a trader below maintenance. A leg holds the first read (the pass's head, the lowest block that read can have seen, with mark, size, equity, margin and maintenance bps). It holds the previous healthy read's head and the gap between the two. For a new leg the recorder reads the trader once more, pinned to that head, after the liquidations: below there makes the head exact (`blockExact`); otherwise the next pass's head bounds it (`blockAtMost`). A read that failed counts as unknown and changes nothing. A leg also holds every attempt: sent, refused (`NothingFilled` and `OrderPending`), or waiting on the queue route. Identical refusals collapse into one row whose count is written at most once a minute. Each attempt carries the transaction hash, nonce and receipt block from the sender's own log events, including a receipt settled after a restart, and a nonce lost to another transaction reads `dropped`. A leg closes when a read finds the trader healthy, flat, or with a size that grew or changed side. After a restart, a leg left open survives only if the first read still finds the trader below on the same side. The file is `KEEPER_EPISODES` (on Fly `/data/book-episodes.json` and `/data/book-btc-episodes.json`). The API joins the legs with the chain's episodes at `/labs/book/pool/episodes` ([design](../../../docs/design/book-liquidation-episodes.md)).

**Live on testnet, 13 November 2026.** One run in execute mode with a throwaway key against the proxy: a 0.1 ETH long was queued (`0x85f94be5…bf41`, resting buy at 1,932.34); RISEx filled it within seconds; the lane's first poll read it as unsettled and sent `tendOrder()` with `why: "settle"` (`0xd2261fc5…a57d`, block 59,497,199). Afterwards the queue was empty, the trader held 0.1 ETH at 1,932.34, the RISEx position was 0.1 ETH and `mirrorGap` was 0; the next per-block read decided `none`. The position was then closed at market and the margin withdrawn. A re-price and a liquidation have run on the fork only.

| Variable | Default | Meaning |
|---|---|---|
| `KEEPER_BOOK` | none | The `SyntheticQueueBook` proxy |
| `KEEPER_FROM_BLOCK` | 59,494,968 | Where trader discovery starts (the upgrade to the queue design) |
| (none) | | The lane also tends when the resting order carries a RISEx expiry (`setRestingTtl` on the book) and is in its last 5-minute unit or past it: `why: "expiring"` |
| `KEEPER_LANE` | `book` | Name of this lane in logs, the key lock and health. Set it when a second book runs beside the first (`book-btc` on Fly) |
| `KEEPER_TEND_BPS` | `5` | Re-price tolerance in bps of mark, 0 to 1000 |
| `KEEPER_TEND_TICKS` | `0` | Re-price tolerance in price ticks (0.01 on testnet ETH); the larger of the two applies. Both 0 is refused |
| `KEEPER_TEND_MIN_INTERVAL_MS` | `3000` | Least time between two `tendOrder()` calls |


## Fork rehearsal

```sh
cd backend/keeper
anvil --host 127.0.0.1 --port 18603 --fork-url https://testnet.riselabs.xyz --auto-impersonate --compute-units-per-second 100 &
FORK_RPC=http://127.0.0.1:18603 npm run rehearse:book    # ends with "book rehearsal PASS"
```

See [Fork rehearsals](../../../docs/operations.md#fork-rehearsals) for what every rehearsal shares and what a fork cannot show.

- **`book/rehearsal.ts`**: runs against the live queue book as it is at the fork block (flat, empty queue, role 14 held). A stand-in RISEx trader (an Anvil dev key given role 14 in AccessManager storage, as the contract fork tests do) fills the book's resting order and moves the best bid. A trader opens 0.2 ETH long: it queues behind one resting buy and observe has nothing to do. The stand-in sells 0.1 ETH into the resting buy: `queueView` and `orderOf` show it filled and unsettled, observe names `settle` and simulates `tendOrder()`, execute sends it and the trader holds 0.1 ETH at the resting price with the RISEx position equal to the net. The stand-in posts a higher bid: observe and execute name `mid-moved`, the order is re-priced upward, and a second run sends nothing. Crash recovery: a signed `tendOrder()` is written into the journal as if the process had died before sending it; the next start resends those exact bytes (`tx_pending`), the one after settles them, and the keeper's nonce moves by one. The stand-in fills the rest and the keeper settles it; the owner raises maintenance over the trader's margin, the keeper liquidates on RISEx, is credited the reward, and the book is flat on both sides. The tolerance is set in ticks from the fork's spread, since the fork's mark never moves.
