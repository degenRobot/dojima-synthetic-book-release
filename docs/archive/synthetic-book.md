# Synthetic book: full logic and fee model

Written 13 November 2026, after the first live run on RISE testnet. It describes the contract as deployed (`contracts/src/synthetic-book/SyntheticBook.sol`, removed from `main` on 21 November 2026 and kept on the `archive/contracts-2026-11` branch; proxy `0xb070893EC0a416AC72ddD77D226f9513B327B1f1`), shows where the pool's money goes on each trade, and sets out the options for who pays for the hedge. Nothing here has been built yet beyond the deployed version. The last section records the fee model the owner chose; the options before it were considered and set aside.

> **Superseded as the target design (13 November 2026).** This document describes the contract as deployed. The book is moving to the queue design in [synthetic-book-queue.md](../design/synthetic-book-queue.md), where traders match each other or wait behind one resting RISEx order and the pool holds no position.

## What it is

One market (ETH), one pool. Liquidity providers fund the pool. Traders post margin and open synthetic longs or shorts priced at the RISEx mark. The pool is the counterparty to every trader. The contract is itself a RISEx account: all the USDC sits there as margin, and the contract mirrors the traders' net position on RISEx so that the pool's own exposure stays near zero.

## Who is owed what

Every USDC the book holds is in its RISEx account. Two groups have a claim on it:

- **Traders:** their margin, plus or minus their unrealised profit at mark.
- **Liquidity providers:** everything else.

```
pool value = RISEx account equity − total trader margin − traders' unrealised profit
```

Shares are minted and burned at pool value. The RISEx account's equity already includes the hedge's unrealised profit, so when a trader gains and the hedge gains the same amount, pool value does not move.

## The lifecycle

| Step | Who | What the contract does | Can it be refused |
|---|---|---|---|
| Add liquidity | LP | Pulls USDC into the RISEx account, mints shares at pool value | Only if the pool is insolvent |
| Deposit margin | Trader | Pulls USDC into the RISEx account, credits the trader | No |
| Open or add | Trader | Fills at mark, charges the fee, updates the net, hedges, then checks margin and pool cover | Yes: see below |
| Reduce or close | Trader | Fills at mark, settles the result against margin, charges the fee, tries to hedge | Only if the trader is already liquidatable |
| Liquidate | Anyone | Closes the whole position at mark, pays a reward from what is left, pool absorbs any shortfall, tries to hedge | Only if the trader is not below maintenance |
| Rebalance | Anyone | Brings the RISEx position back to the traders' net | Only if hedging is off |
| Withdraw margin | Trader | Pays out, as long as initial margin still holds | Yes |
| Remove liquidity | LP | Burns shares at pool value and pays out at once | If the pool would no longer cover open interest |

### A trade, in order

```mermaid
flowchart TD
  A[Trader calls trade with a size and a worst acceptable mark] --> B{Mark within the trader's limit?}
  B -- no --> X1[Revert: Slippage]
  B -- yes --> C{Adding risk?}
  C -- yes --> D[Checks: opens not paused, mark within 1% of index, open-interest cap]
  C -- no --> E[Check: not already liquidatable. Realise profit or loss at mark]
  D --> F[Charge the fee on notional. Update the traders' net]
  E --> F
  F --> G{Net differs from the RISEx position by more than 0.2 ETH?}
  G -- no --> I
  G -- yes --> H[Send an immediate order on RISEx for the difference, limit at mark ± 0.5%]
  H --> H2{Adding risk and the hedge did not fill?}
  H2 -- yes --> X2[Revert: HedgeIncomplete]
  H2 -- no --> I{Adding risk?}
  I -- yes --> J[Checks: trader has initial margin, pool still covers open interest]
  I -- no --> K[Done]
  J --> K
```

Two rules matter for what follows:

- **The trader always fills at mark.** The `acceptablePrice` argument only protects the trader against the mark moving before the transaction lands. It is not a fill price.
- **An increase that cannot be hedged reverts; a reduction never does.** A thin RISEx book blocks new risk but cannot stop anyone closing.

### Parameters on testnet

| Parameter | Value | Meaning |
|---|---|---|
| Open-interest caps | 2 ETH long, 2 ETH short | Most the book will carry per side |
| Hedge threshold | 0.2 ETH | Drift tolerated before a hedge order is sent |
| Max leverage | 20× | Initial margin is notional ÷ 20 |
| Maintenance | 2.5% of notional | Liquidatable below this |
| Trade fee | 0.05% of notional | Paid by the trader to the pool |
| Liquidation reward | 0.5% of notional | Paid to the liquidator from what the trader has left |
| Mark/index gate | 1% | Opens refused while mark and index differ by more |
| Hedge slippage | 0.5% | How far from mark the hedge order may fill |
| Pool cover | 10% | Pool value must stay above this share of the larger side's notional |

## Where the pool pays

The trader sees no slippage. The pool does, on the hedge.

Every time the traders' net moves more than 0.2 ETH away from the book's RISEx position, the contract sends a real order to RISEx for the difference. That order:

- fills at whatever the RISEx book offers, up to 0.5% worse than mark;
- pays RISEx's taker fee.

The trader was filled at mark, so the gap between mark and the hedge's fill price is the pool's loss. This happens on opens, on closes, on liquidations and on `rebalance()`. It is not limited to liquidations.

**Netting does not avoid it.** A long and a short only cancel without a RISEx trade if they arrive together, or if both stay inside the 0.2 ETH threshold. With the hedge mirroring the net at once, a long today and an offsetting short tomorrow are two hedge orders: one to open the hedge, one to unwind it. What netting saves is the cost of *holding* a large hedge (margin and funding on it), not the cost of *trading* it.

### The live round trip

One trader opened and closed 0.3 ETH on 13 November (about 584 USDC each way). Hashes are in [testnet-results.md](../deployment.md).

| Item | USDC | In basis points of notional |
|---|---|---|
| Trader fees to the pool, two legs | +0.584 | +5.0 per leg |
| Hedge filled 0.68 above mark opening, 0.52 below mark closing | −0.361 | about −3 per leg |
| RISEx taker fees on the two hedge orders | about −0.23 | about −2 per leg |
| Pool result | −0.006 | about 0 |

The taker fee is inferred from this one round trip, not read from RISEx's fee schedule; confirm it before relying on it.

So on a liquid book the 0.05% fee roughly breaks even. On a thin book the hedge can cost up to 0.5% a leg against 0.05% of income.

## What is wrong with the economics today

1. **The pool pays for the hedge, and the fee does not cover a thin book.** An independent review described the attack: rest an order just inside the 0.5% limit where the book is empty, open a synthetic position so the hedge buys from you, then close so the hedge sells back to you. The pool loses up to about 1% of the size per round trip; the attacker pays 0.1% in fees.
2. **Anyone can call `rebalance()`,** which lets an attacker choose the moment the hedge trades.
3. **Funding is not passed through.** The hedge pays or receives RISEx funding. Traders pay nothing for holding a position, so the pool carries the funding on the hedged net.
4. **Liquidity providers can leave at once.** An LP who sees a loss coming can withdraw before it lands on everyone else.
5. **Up to 0.2 ETH is unhedged at any time.** Inside the threshold the pool carries the price risk itself. At today's price that is about 390 USDC of exposure against a 600 USDC pool. It is deliberate, to avoid hedging dust, but it is the pool's risk.
6. **The whole pool is one RISEx account.** One bug, or RISEx liquidating that account, reaches all of it.

## Fee model options considered

Write `f` for the trade fee, `t` for the RISEx taker fee and `s` for the hedge's slippage, all as a share of notional. On a hedged trade the pool keeps `f − t − s`.

### A. A fixed fee, with the hedge's slippage limit tied to it

Raise `f` so it covers the taker fee, normal slippage and a margin. Then cap the hedge's allowed slippage at `f − t − margin`, so a hedge can never cost more than the trade paid.

- With `f` = 0.10%, `t` = 0.02% and a 0.02% margin, the hedge may fill at most 0.06% from mark.
- An increase that would need a worse fill reverts with `HedgeIncomplete`, as it does today.
- The trader always knows the cost in advance: a flat percentage.

The gap is closes. A close must go through even when the RISEx book is thin, so either the pool still pays on a close in a thin book, or the close uses option B.

Contract change: a new parameter check (`hedgeSlippageBps` no greater than `tradeFeeBps` minus a configured taker allowance), and new values. Small.

### B. Pass the hedge price through

The trader fills at the price the hedge actually got, plus a small fixed fee. The part of a trade that does not need a hedge (inside the threshold, or offset in the same transaction) still fills at mark.

- Liquidity providers carry no slippage.
- The trader's experience is the same as trading on RISEx directly, including a worse price in a thin book. The `acceptablePrice` argument becomes a real price limit.
- The attack in item 1 stops paying: the attacker would be trading against themselves at their own price.

Contract change: `trade` reads the hedge's fill from the RISEx position before and after (the `Hedged` event already computes it) and settles the trader at that price. Moderate; the profit and entry-price accounting needs care.

### C. Net in batches

Collect trades over a short window, match longs against shorts at mark, and hedge only what is left over at the end of the window.

- This is the only version where a matched trade really has no slippage.
- Trades are no longer instant: a trader waits for the window to close. On RISE that could be one or two seconds.
- It is the queue design from the mechanics research, and the largest change: orders become requests that settle later, and a keeper or the next caller closes each window.

### D. A fee that leans against the skew

Charge more for trades that push the net further from zero and less (or pay a rebate) for trades that bring it back, as synthetic venues that run unhedged do. This suits a book that chooses not to hedge everything. It adds a pricing curve to explain and tune, and it does not remove the hedge's cost, so it is a complement to A or B, not a replacement.

### Comparison

| | Who pays for the hedge | Trader sees | Stops the thin-book attack | Size of change |
|---|---|---|---|---|
| Today | Pool | Mark, flat 0.05% | No | — |
| A. Fixed fee, tied cap | Trader, on average | Mark, flat fee | On opens; not on closes | Small |
| B. Pass-through | Trader, exactly | The hedge's price | Yes | Moderate |
| C. Batches | Trader, on the unmatched part only | Mark if matched | Yes | Large |
| D. Skew fee | Whoever adds skew | Mark, varying fee | No | Moderate |

## Chosen direction: charge on wins, as Paper Trade does

Decided by the owner on 13 November 2026: keep it simple and follow [Paper Trade](https://docs.papertrade.xyz/learn/trades-pricing/). The core mechanics matter more than the fee model for now, so options A to D above are recorded but not being built.

### The trader's rules

| | Paper Trade | Our book, next version | Our book today |
|---|---|---|---|
| Fill price | Venue mid, no spread | RISEx mark, no spread | Same |
| Fee to open | None | None | 0.05% of notional |
| Fee on a losing close | None | None | 0.05% of notional |
| Fee on a winning close | 2% of the profit | 2% of the profit, to the pool | 0.05% of notional |
| Funding | None | None | None |
| Margin | Isolated per position | Isolated per position | One margin balance per trader |
| Liquidation | At a "bust price" about 0.05% of price before the margin is gone; the whole margin is forfeited | Same: a bust price fixed at open, whole margin to the pool | Below 2.5% maintenance; the position is closed and the trader keeps what is left after a 0.5% reward |
| Counterparty | The pool | The pool | The pool |

Left out on purpose: Paper Trade also scales small wins down with an impact curve, runs a payout queue when the pool is short, and pays losers in its token. None of that is needed to show the mechanics.

### What changes in the contract

1. Remove the fee on notional. Add `winFeeBps` (default 200), taken from realised profit when a position is reduced or closed.
2. Make each position isolated: margin is posted with the position and the bust price is fixed when it opens.
3. Liquidation becomes one rule: once the mark crosses the bust price, anyone can close the position and the whole margin goes to the pool. A small fixed reward to the caller comes out of that margin.
4. Everything else stays: the pool is the counterparty, the open-interest caps, the mark/index gate, and the hedge.

### The hedge under this model

Paper Trade's pool, as far as its docs say, does not hedge: it wins what traders lose. Ours mirrors the traders' net on RISEx, so when a trader loses, the hedge loses the same amount and the pool gains nothing from it. The pool's income is then only:

- the 2% fee on wins;
- the margin left over when a position is liquidated at its bust price.

Against that it pays the hedge's slippage and taker fee, about 0.05% of notional per leg on the one live round trip. A 2% fee on a 1% winning move is 0.02% of notional, so on small moves the win fee does not cover the hedge. That is accepted for now. Three settings decide how much it matters, and all three already exist:

- the hedge threshold (0.2 ETH today): a wider band means fewer hedge orders and more price risk held by the pool, closer to Paper Trade;
- hedging on or off;
- the hedge's slippage limit (0.5% today).

The first thing to measure on testnet is pool income against hedge cost at a few threshold settings.

### Still open

Not blocking the mechanics, and unchanged from the problems listed above: who may call `rebalance()`, whether LP exits are delayed, and whether the whole pool stays in one RISEx account.

## What this document does not establish

- The RISEx taker fee is inferred from one round trip.
- The thin-book attack is reasoning from the code, not a reproduced exploit.
- Trader liquidation, a refused hedge on a thin book, and `rebalance()` repairing drift have run on a fork only.
- None of the options above has been modelled against historical order-book data. The August spike analysis in the earlier research covered hedge lag, not hedge cost.
