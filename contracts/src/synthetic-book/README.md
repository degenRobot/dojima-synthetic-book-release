# Synthetic book (testnet experiment 2)

`SyntheticBook` was the first design of the one-market synthetic perps book. It ran behind testnet proxy 2
(`0xb070893EC0a416AC72ddD77D226f9513B327B1f1`) until 13 November 2026. Its source, deploy and exercise scripts and tests were
removed on 21 November 2026 and are kept on the `archive/contracts-2026-11` branch. LPs funded one pool, traders opened synthetic ETH longs and shorts at
RISEx's mark, and the pool was their counterparty. The contract was its own RISEx account. When the traders' net
drifted more than `hedgeThreshold` from its RISEx position, it placed a limit IOC on `PerpsManager.placeOrder` in the
same transaction, which needed AccessManager role 14 on the proxy.

## The queue design (`SyntheticQueueBook`, `SyntheticQueueBookRouted`)

`SyntheticQueueBook` is the contract now live behind testnet proxy 2, upgraded in place from `SyntheticBook` on 13 November 2026 (`script/synthetic-book/UpgradeToQueueBook.s.sol`). Traders match
each other at RISEx's mid, or wait in a one-sided queue mirrored by one resting post-only order on RISEx; the pool
never holds a position. Mechanics, decisions and what the build established are in
[docs/design/synthetic-book-queue.md](../../../docs/design/synthetic-book-queue.md).

Files:

- `SyntheticQueueBookCore.sol`: the book's logic, shared by both kinds of book.
- `SyntheticQueueBook.sol`: the book that holds RISEx's order role and places its own orders (ETH, proxy 2). It is also the order router for the other markets (`BookOrderRouter.sol`, whose order-building code is the linked library `BookRouterLib`).
- `SyntheticQueueBookRouted.sol`: a book for one further market with its own pool and RISEx account, which routes its orders through proxy 2 (BTC).
- `BookQueueLib.sol`: queue bookkeeping as a linked library, which keeps `SyntheticQueueBook` under the contract size limit.

Liquidation has two routes, and anyone may call either once a trader is below maintenance:

- `liquidate(trader)`: waiting traders on the other side take what they can at mid, and the rest is sold on RISEx in the same transaction. Fast, but a large position walks RISEx's book, and what the trader's margin does not cover the pool pays.
- `liquidateToQueue(trader)`: waiting traders take what they can at mid, and the rest goes to the front of the queue, ahead of every waiting order. It leaves through the resting order or the next trader on the other side, so nothing walks the book. The position stays open until then and can lose more. `liquidate` can finish it at any time. The trader cannot cancel it while they are below maintenance; adding margin lets them. The reward is paid on the part matched in the call, and the part that waits pays none. Several liquidations queued at once fill latest first.

- Fork tests: `forge test --match-path 'test/synthetic-book/SyntheticQueueBook*.t.sol' -j 1 --compute-units-per-second 100` runs the suite on a direct book and again on a routed one; `--match-contract UpgradeToRouterTest` rehearses the live upgrade and a BTC book on a fork of testnet. They deploy
  a fresh proxy, grant it role 14 on the fork, and use a second RISEx account to fill the book's resting order and
  move the market.

This is an experiment, not part of the credit pilot. Nothing here is deployed on mainnet or referenced by
`deploy/pilot.env`.

- Fork tests: `forge test --match-contract PreWalkTest -j 1 --compute-units-per-second 100`
  (RISE testnet fork, role 14 granted through the real AccessManager by a stand-in admin).
- Upgrade both live books: `script/synthetic-book/UpgradeBooks.s.sol`.
- Findings, addresses, tx hashes, what is unproven and the known economic weaknesses are in the experiment's
  progress file in the shared notes (`testnet-experiments/2-synthetic-book.md`).
