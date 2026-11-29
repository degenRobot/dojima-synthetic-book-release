# Synthetic book: the queue design

Agreed with the owner on 13 November 2026. **Live on RISE testnet since 13 November 2026** behind proxy `0xb070893EC0a416AC72ddD77D226f9513B327B1f1`, which was upgraded in place from the earlier design and kept RISEx's order role. The implementation was replaced once more on 14 November to add order expiry. The contract is `contracts/src/synthetic-book/SyntheticQueueBook.sol`, with fork tests in `contracts/test/synthetic-book/`. The earlier design (`SyntheticBook.sol`, described in [synthetic-book.md](../archive/synthetic-book.md)) filled every trader at once against the pool and hedged with an immediate RISEx order; it is no longer deployed. It follows the earlier hybrid-book research.

## The rule

There is only ever one queue, on one side, and one resting order on RISEx. The order's size always equals the queue's total.

A trader in the queue has no position yet. They get one when a trader on the other side arrives, or when RISEx fills the resting order. The book's positions and its RISEx position are therefore always equal, so liquidity providers hold no price exposure.

| | Deployed today | Queue design |
|---|---|---|
| When the trader gets a position | At once, at mark | When matched, or when the resting order fills |
| Counterparty | The pool | Another trader, or RISEx through the resting order |
| RISEx order | Immediate, up to 0.5% from mark | One resting, post-only order at the mid, sized to the queue |
| Pool exposure | Up to 0.2 ETH, plus hedge slippage on every trade | None |
| Slippage | On every hedge | On liquidation, and on a close the trader sends to market |

## A trade, in order

One transaction. A short is the same with the sides swapped.

1. **Settle what RISEx filled.** Read the resting order's filled size. Give positions to the traders at the front of the queue, oldest first, at the resting order's price. They leave the queue.
2. **Check the trade is allowed:** order cap, the side's total cap, and RISEx's mid and mark within the gate.
3. **Match against the other side's queue,** oldest first, at the current mid. Nothing is traded on RISEx.
4. **Whatever is left joins the queue** at the back.
5. **Replace the resting order:** cancel the old one, place a new post-only order at the current mid for the queue's new total. No order if the queue is empty.
6. **Hold the trader's margin** for the whole order.

## Cases for a long

| Queue before | What happens | Resting order after |
|---|---|---|
| Empty | The long joins the queue | Buy, the long's size |
| Shorts, larger than the long | The long matches the oldest shorts at the current mid | Sell, reduced by the long's size |
| Shorts, smaller than the long | All shorts are matched; the rest of the long starts a long queue | Buy, the leftover |
| Longs | The long joins the back | Buy, the new total, at the new mid |

RISEx can fill the resting order, fully or partly, between two of our transactions. Step 1 handles that: the filled size is handed out from the head of the queue. A view function runs the same arithmetic, so a trader whose share has filled is reported as holding a position before anyone transacts.

## Prices

| Fill | Price |
|---|---|
| Matched with a trader waiting in the queue | RISEx mid at the moment of the match, for both traders |
| The resting order filled on RISEx | The resting order's price |
| Close sent to market | The RISEx order's fill price |
| Liquidation | The RISEx order's fill price |

The mid is the middle of RISEx's best bid and best ask, read on chain in the same transaction. `OrdersManager.getBestPrice(protocol, marketId, side, stepPrice)` returns them; on testnet (13 November 2026, ETH, market 2) it returned 1,963.42 and 1,965.68 while the mark was 1,965.56. With `stepPrice` set to 1 it returns the price in ticks.

When best bid and best ask are one tick apart there is no middle. A resting buy then sits at the best bid and a resting sell at the best ask. Accepted for now.

## Functions

| Function | Who | What it does |
|---|---|---|
| `open(long, size)` | Trader | The six steps above |
| `close(size)` | Trader | An order on the other side, through the queue. No slippage; may wait. |
| `closeAtMarket(size, worstPrice)` | Trader | Matches the queue first, then sends the rest to RISEx as an immediate order. Reverts if the average price is worse than `worstPrice`. |
| `cancelQueued()` | Trader | Settles fills, then removes what is still waiting and shrinks the resting order |
| `tendOrder()` | Keeper, or anyone | Settles fills, cancels the resting order and places it again at the current mid. Takes no price: the mid is read on chain. |
| `setRestingTtl(units)` | Owner | Life of the resting order in RISEx's 5-minute units; 0 means until cancelled |
| `liquidate(trader)` | Anyone | Closes a position below the line with an immediate RISEx order |
| `queueView()`, `orderOf(trader)` | Read only | Compare the queue with what RISEx has filled, for the whole queue and for one trader |

Invariants to enforce at the end of each function:

- The resting order's open size equals the queue's total, and the queue is on one side only.
- The book's net position equals its RISEx position.
- `closeAtMarket` leaves the trader's equity at or above zero. If the fill would cost more than the trader has, it reverts and the position can only be closed through the queue or by liquidation.

## Decisions

- Queue matches use the current mid; only RISEx fills use the resting order's price.
- A keeper re-prices a stale order with `tendOrder()`. No timeout sends a waiting trader to market.
- A stale resting order filling after the market has moved is handled by the keeper, which re-prices on every meaningful move of the mid, not on a slow timer.
- Since 14 November the resting order can also carry an expiry on RISEx, as a backstop for a keeper that has stopped (`setRestingTtl`, below).
- A trader can close through the queue or at market.
- Slippage on a liquidation is paid from the trader's remaining margin, then by the pool.

## Open

- Fees. The working assumption is the Paper Trade model from [synthetic-book.md](../archive/synthetic-book.md): 2% of the profit on a winning close. The pool also pays RISEx's maker fee on each resting fill.
- Funding on the RISEx position, and whether traders are charged it.
- How far below the line a liquidation fires, which sets the margin left to pay its slippage.
- Whether a position that fills from the queue while the trader's margin has become too thin should be refused.

## More than one market: one book per market, one router

Decided by the owner on 14 November 2026: each market gets its own book with its own pool, so a lender to the BTC pool carries no ETH risk and the reverse. RISEx grants its order role per address, and only proxy 2 holds it. So proxy 2 does two jobs.

| Contract | Role | Where the money is |
|---|---|---|
| `SyntheticQueueBook` (proxy 2) | The ETH book. Places its own orders on RISEx directly. Also the order router for the other books. | Its own RISEx account |
| `SyntheticQueueBookRouted` (one proxy per further market; BTC first) | A full book for one market: pool, traders' margin, queue, resting order. Holds no RISEx role. | Its own RISEx account |
| `SyntheticQueueBookCore` | The shared logic of both: everything on this page | n/a |
| `BookOrderRouter` | The part of proxy 2 that places and cancels orders for registered books | Holds nothing |

How a routed book's order reaches RISEx:

1. The book calls `routePlace` (or `routeCancel`) on proxy 2. Only a book the owner registered with `setChildBook` may call, and the order is always for the caller's own account.
2. Proxy 2 builds a RISEx router request carrying a permit whose signer is the book itself, and approves that one permit for the length of the call.
3. RISEx's router asks the book to confirm the permit (`isValidSignature`). The book says yes only for the permit proxy 2 is presenting for it at that moment.
4. RISEx places the order on the book's own account. The position, the margin and the fills are the book's, never proxy 2's.

Nothing else changes between the two kinds of book. The whole test suite runs twice, once on a direct book and once on a routed one, with the same assertions.

What the split costs:

- A routed book stops being able to place or cancel orders if proxy 2 is paused, broken or un-registers it. Its traders can still settle fills and move margin; a market close then fills nothing.
- Proxy 2's upgrade key can change the router for every book. The owner has deferred a multisig for upgrade keys until before mainnet.
- Each book needs its own keeper, liquidity and parameters.

Testnet's BTC market is thin: the order book is about 2% wide, so the mid sits about 1% from the mark and the best bid about 2% under it. The BTC book therefore runs at 10× leverage with 5% maintenance, a 1.5% mid-to-mark gate and a 3% limit on market closes, against 20×, 2.5%, 1% and 1% on ETH. A market close on BTC costs the trader about 1%. That is a property of the testnet venue, not of the design.

The gate and the leverage are tied together. A queue match happens at a mid up to the gate away from mark, and only the arriving trader's margin is checked. If the gate were as wide as the gap between initial and maintenance margin, a match alone could leave the waiting trader liquidatable. `setParams` therefore refuses a gate that does not fit inside that gap.

Three things found on the first live day with two books:

- **Gas estimates and tolerated failures.** Exits tolerate a refused cancel or order so that a trader can always leave. A gas estimator looks for the least gas at which a transaction succeeds, so it settled on an amount that starved the cancel, and the first live `cancelQueued` on the BTC book left its order resting. The order then filled with nobody waiting behind it. The contract now reverts with `GasTooLow` when a tolerated failure came back with less than half the gas it was given, which is what running out of gas looks like; a real refusal comes back with most of it.
- **A stray position needs a way out.** When RISEx changes the book's position without the queue (the fill above, or a liquidation of the book's account), the pool carries it. `flattenToNet()`, owner only, sells it at market within the book's price limit.
- **Testnet's BTC book moves a lot.** Within an hour its best bid went from 2% to 6% under the mark. With a 3% limit a market sale then fills nothing, so closes at market and `flattenToNet()` wait for bids to return.

Two rules for operating a routed book:

- Before removing a book from the router, pause its opens and let its queue empty. A removed book cannot cancel an order it has resting. Its traders can still leave, and the order lapses on RISEx when its expiry passes.
- If the router refuses a cancel for any reason, exits and liquidations carry on without it. The uncancelled order stays the only order until a later call removes it; the book never places a second one beside it.

## Order expiry: the backstop for a stopped keeper

Added 14 November 2026 and live the same day: proxy 2 was upgraded in place to implementation `0x4a03365385c1F353A615665e7a126c93171677D2` (`0x83aafcfd9733aaa1f092d96828ce838bc47df4048b5bd49f5be4f314cb4ca598`, block 59,548,957) and the life set to two units (`0x2c0bb428ae2fbe773e9af415b3a93a28f9608aae58a9a0935ebf9226fbdd32e8`). Balances and pool value were unchanged. A live 0.1 ETH order (`0xf75b91c6d9e164512229e6f865cf0f3a8d8cc4e52d457dc13bfd8e96f8713e22`) rested with an expiry 345 seconds ahead, RISEx filled it in about 16 seconds and the keeper settled it. An order actually lapsing has not been seen live, because testnet fills resting orders within seconds. The owner sets a life for the resting order with `setRestingTtl(units)`; 0, the default, leaves it resting until cancelled.

How RISEx expiry behaves, measured on a fork:

- Orders expire on fixed 5-minute clock boundaries, not five minutes after they are placed. With a life of `n` units the order stops filling at the `n`-th boundary, so it lives between `n − 1` and `n` times five minutes. A life of one unit can be a few seconds.
- RISEx's boundary ran 3 seconds after the round time on testnet.
- An expired order is not removed. It stays in the open-order list, and even shows as the best bid, until something touches it: a taker that hits it gets nothing and the order disappears. Cancelling it works and does not revert.

What the book does with it:

- `_placeResting` places the order good-till-time with the configured life and records the boundary in `restingExpiresAt()`.
- Nothing else changes: fills are still read from the position, and every trade still cancels and re-places the order, which also renews its expiry.
- The keeper tends the order when it enters its last 5-minute unit, so with a life of two units a running keeper always keeps a live order in the book, and a stopped keeper leaves one for at most 10 minutes. The app offers "Update the book" when the order has expired.

What it is worth: on 90 days of 1-minute ETH data, a fall below the resting price within 5 minutes reached 60 bp at the 99th percentile and 146 bp at the 99.9th; a 20× trader has 500 bp to bankruptcy. Stalls of minutes rarely cost the pool; stalls of an hour do. The expiry caps the stall. It does nothing for positions already open, which still need the keeper to liquidate them.

## What building it established

Each of these was found by running the contract against RISEx's own code on a fork.

- **Fills are read from the position, not the order.** RISEx deletes an order when it is filled or cancelled and reuses its id. The book therefore settles from the change in its RISEx position since the last settlement, and cancels by listing its open orders, never by a remembered id.
- **A post-only order that would cross reverts.** A resting buy rounds the mid down and a resting sell rounds it up, so on a one-tick spread each rests at the touch.
- **The minimum order is 0.1 ETH.** When what is left in the queue is smaller, there is no resting order: that remainder waits for a trader on the other side. RISEx does take a smaller order when it only reduces the account's position. So a position under 0.1 ETH can still be closed at market or liquidated while the book's RISEx position is on the same side and at least as large. When it is not (for example the small long is offset by another trader's short), that position can only leave through the queue.
- **Resting fills pay the pool a rebate on testnet.** The maker fee there is negative (0.5 bp), so each resting fill adds slightly to the pool. Traders are filled at the order's price exactly.
- **A market fill's cost has to be read from two places.** RISEx moves a position's cost basis through `quoteAmount` and realised profit through the collateral balance. The book adds the two changes; that sum includes the taker fee, so the trader who asked for the market order pays it.
- **The book's own order moves the mid.** A match uses the mid read after the book's order is cancelled, which is the venue's mid without us. The `midPrice()` view is read while the order rests and can differ by a few ticks.
- **An account RISEx has never seen has no position to read.** The book treats that as zero until its first deposit.

Measured on the fork (ETH, mark about 2,064):

| Case | Result |
|---|---|
| 2% price move with one hedged 1 ETH long | Pool value changed by under 0.05 USDC |
| Market close of 0.5 ETH | The trader paid under 20 bp; the pool lost nothing |
| Liquidation after a 4% drop, 120 USDC of margin | Sold on RISEx in the same transaction; the pool lost nothing |
| Liquidation after a 7% drop, 120 USDC of margin | The pool absorbed the shortfall (under 40 USDC) |

## Live on testnet

The proxy was upgraded on 13 November 2026 with `script/synthetic-book/UpgradeToQueueBook.s.sol`. The migration ran in the upgrade transaction: it carried over the one LP's 600 shares and four traders' margin (39.44 USDC), and pool value was 601.995694 USDC before and after.

| Step | Transaction | Result |
|---|---|---|
| Deploy implementation `0x101023768E973AEde3b00521BbF03291153C7f6d` | `0x6194fed87feffa800a88a7a14f555a0e9d34a09feeb6c772714646a67bef5c4a` | Block 59,494,967 |
| Upgrade and migrate | `0x3bac37341191b0a588268e3fb4c4647f223acc2d20911f4a379751787e094b29` | Block 59,494,968 |
| `open(long, 0.1 ETH)` | `0x2d3269ef86982db5612038ed7b4ce5ffd2bda46e742b19ca88850fdcafb250bf` | Queued; resting buy placed at 1,934.42, the mid of 1,933.49 and 1,934.38 |
| RISEx filled the resting buy | (a RISEx trader, seconds later) | The view reported 0.1 ETH filled and unsettled |
| `tendOrder()` | `0x037cbe120fd0209561bcfad86638f02ab7fdb3d36507e7b55a1e7f68997dacd2` | Position 0.1 ETH at 1,934.42; pool up 0.0097 USDC, the maker rebate |
| `closeAtMarket(0.1 ETH)` | `0xe8e313f3f75c9d284ba6d0fa4165e3bd5ea6ab0232730d2c020c2308a1790707` | RISEx position back to 0; the trader paid 0.134 USDC (about 7 bp); pool value unchanged to the last digit |

Gas: 993,354 to open and place the order, 257,096 to settle, 799,452 to close at market.

Later the same day, during the rollout of the keeper and the app:

| Step | Transaction | Result |
|---|---|---|
| Keeper in execute mode settles a fill | `0xd2261fc57c35bc305ddfc5485a15828dca663eaeb945abdc1c60706c5727a57d` | Block 59,497,199. Traders' net and the RISEx position both 0.1 ETH afterwards. |
| Two traders match in the queue | `0x16d2630824f8fbd61d6c573f7353cba226e125a638f1b6f2ba316095dbef0957` | One trader's market close of a 0.1 ETH long was taken by another trader waiting to buy, at the mid of 1,932.11, with no RISEx trade for that part. |
| The app, real browser and wallet: open | `0x5069a544d93233aaa4103e11dae83708f442bcfb3f90e3fc879682506d8f884c` | 0.1 ETH long queued from the page |
| The app: "Update the book" | `0xd5478995dd070d92e46843f2f05ecca9ce5d1c188504e3bdc2d24315320ab713` | `tendOrder()` from the page after RISEx filled the order |
| The app: close now | `0xb49ce1e3b84365498247c5dadbdba3bc29d175cd6430608278f3457342c2ce50` | Position closed at market from the page |

On 14 November 2026 the ETH book became the order router and a BTC book went live behind it. Two upgrades ran: the first (`script/synthetic-book/UpgradeToBookRouter.s.sol`, since removed, broadcast record kept) added the router and deployed the BTC book; the second (`script/synthetic-book/UpgradeBooks.s.sol`) added the gas guard and `flattenToNet()` to both books.

| Step | Transaction | Result |
|---|---|---|
| ETH book upgraded to the router version | `0xcd38aecd209817f6f16651ad5bef4eebc74bd4d9b342efbd5df88277746423c8` | Block 59,561,428. Pool value, traders and expiry setting unchanged. |
| BTC book proxy `0x4CebD759CE967967Ca922eA63B6FB96d8fa4B8fb` deployed | `0x695706033dd34723615956593a5e22b311e06b9bfce2e1d1fed5dfdbff85ec06` | Block 59,561,429. Market 1, its own RISEx account, no RISEx role. |
| BTC book registered with the router | `0xc28d1688d19f257bec8894c92bac0cdea18aa109a40d2ca63c5ac319dbf50d0f` | `isChildBook` true |
| ETH book upgraded again, to `0x432e0fB7621390b84Ea7Aa5b75D9DB83D12eb936` | `0xa9316d34a244490d2c9306d4545992473f5e5f32b06792c920ce6c880cfdd352` | Block 59,562,517. Router code now in a linked library, `0xbc78Dc1adAB97251D1e7350b28c55fadd403E7Df`. |
| BTC book upgraded, to `0xf8033390DFd50E7deFB0111A847b705A32077351` | `0x4b019d73319d94fe14d013e469343a7834a5f027e96601b38776fbfedc49cd47` | Block 59,562,518 |
| `flattenToNet()` on the BTC book | `0xa59fa7dd6432c1a12a55bc9e0b533bec62c9d21142bf7a193b42bf39e413083c` | The stray long went from 0.001 to 0.000257 BTC: RISEx had bids for part of it inside the 3% limit. The rest waits for bids. |

After the second upgrade the ETH book was flat with a pool of 602.07 USDC, and the standing keeper carried on reading it without a restart. Later the same day, with BTC bids back near the mark, a second `flattenToNet()` (`0x6df326ffa90dbe5ab89c85b5b62c918a1fe5055bdc79ec2e550f56569f4b9f76`) sold the rest of the stray long: the BTC book is flat with a pool of 100.60 USDC and no traders. Its keeper is the `book-btc` lane on Fly.

## Not verified

- Live so far: open, a resting fill, settlement by `tendOrder()` (by hand, by the keeper and from the app), a match between two traders in the queue, market closes, margin and liquidity in and out. A partial fill, `cancelQueued` and a liquidation have run on a fork only; on testnet RISEx filled every resting order within seconds, so nothing waited long enough to cancel.
- The keeper's book lane now settles fills and re-prices the order with `tendOrder()`, and liquidates; its decisions are unit-tested and rehearsed on a fork, and one settle ran live in execute mode (`0xd2261fc57c35bc305ddfc5485a15828dca663eaeb945abdc1c60706c5727a57d`). It is not deployed as a standing service, so on testnet nothing re-prices a stale order unless someone runs it.
- Many small orders make settlement loop over many queue entries. There is a 0.1 ETH minimum on opens but no cap on queue length.
- RISEx liquidating or deleveraging the book's own account. The book reports a position change the queue cannot explain (`VenueMismatch`) and leaves it with the pool.
- Moving the mid on purpose. Matches settle at a mid anyone can quote into. The guards are the mid-to-mark gate, which now covers opens, exits and the resting order's price, and the size caps. Inside the gate (1% on testnet) a push is still possible.

## Risks an independent review found

The review found no way to make the traders' net differ from the RISEx position, and no way to corrupt the queue. It did find ways the pool can lose money. Two were fixed in the contract; the rest are open.

| Finding | Status |
|---|---|
| Exits and `tendOrder` used the mid without the mid-to-mark gate, so a pushed book could set a match or the resting price | Fixed: outside the gate, exits match at mark and no resting order is placed |
| Repeated open-and-cancel left cancelled entries for later settlements to walk | Fixed: a cancelled tail entry is removed, and an empty queue resets |
| **A resting order fills at its own price however far the market has moved.** Margin is checked when the order is queued, not when it fills. A 7% drop before the keeper re-prices left a 20× trader bankrupt on arrival and cost the pool about 25 USDC per ETH in the test. | Mitigated: the keeper re-prices promptly, and since 14 November the order can expire on RISEx (`setRestingTtl`), which bounds how long a stopped keeper leaves it exposed. Margin is still not re-checked at fill time. |
| Traders are not charged funding; the pool carries it on the RISEx position | Open (already listed above) |
| A trader past bankruptcy counts at negative equity in pool value until liquidated, so an LP can withdraw ahead of the loss | Open |
| A queued close can fill after the trader has gone under; the pool absorbs it without a liquidation | Open, small |
| A position under 0.1 ETH cannot be liquidated on RISEx when the sale would open a new RISEx position instead of reducing one | Open, narrow (see the minimum order note above) |
