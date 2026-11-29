# Fee models for the synthetic book, and lessons from Papertrade (November 2026)

16 November 2026. Decision for now: **keep the contract as it is**. One fee on order size, one fee on profit, one maintenance level, high leverage. No size tiers. This note records the other models we looked at and what each would cost, so the choice can be revisited with data.

Sources: Papertrade's public docs (<https://docs.papertrade.xyz/>, read 16 November 2026, contract set 2), our live testnet books, and the [book parameters study](book-parameters-2026-11.md).

## What the ETH book does today

| Setting | Value |
|---|---|
| Maximum leverage | 500× |
| Fee on order size | 0.05% of every fill's value, open and close, to the pool |
| Fee on profit | 10% of a winning close, to the pool |
| Maintenance | 0.10% of position value; below it anyone can liquidate |
| Liquidation reward | Up to 0.50% of position value, paid from what the trader has left |
| Cap | 20 ETH per side |

The book holds traders' net position on RISEx. A trader's loss is offset by the book's RISEx position, so the pool does not keep it. The pool earns the two fees and pays for bad debt and for running that position.

Live result on 16 November (ETH book, since 13 November): $1.14m volume, $524 in fees, 11 liquidations, $92 of bad debt. The pool's share price is 1.09. BTC (10×, 5% maintenance): no liquidations and no bad debt.

## How Papertrade does it

- **Price.** Every trade opens and closes at Hyperliquid's best bid and ask midpoint, read by the contract. No order book, no spread, no slippage at any size, no funding.
- **Counterparty.** The liquidity pool takes the other side of every trade and does not hedge. A trader's loss is the pool's gain and the reverse.
- **Fees.** Nothing on order size. The docs say why: at 1000× a fee on size, a spread or funding "would not scale". All cost sits on winning closes: a small deadband (0.2 bp of price), a haircut that is largest on small price moves and never leaves more than 90% of the gain, then a 2% fee on what remains. A losing close pays nothing beyond the loss.
- **Liquidation.** A hard bust. The trigger sits a fixed 0.05% of price before the zero-equity price, the same at every leverage, and crossing it forfeits the whole margin. At 1000× that fires after a move of about 0.052%.
- **Positions.** Each trade is its own position with its own margin. No top-ups, no partial closes, no change of leverage. Up to $10m of position value each.
- **Limits.** A cap on open interest per side per market, which a keeper moves. No size tiers.
- **Pool.** Starts at zero and grows from traders' losses. Nobody can deposit. Winnings the pool cannot pay wait in a first-in, first-out queue. (Reviewed earlier; not a fit for our pool, which takes deposits.)
- **Stated risk.** Someone can move the midpoint for a block with a small order and trade against it. The deadband and the haircut on small wins are the defence; the docs say plainly that this is not solved.

## Lessons

1. **A fee on size and very high leverage pull against each other.** A trader's margin at 500× is 0.20% of the position. Our 0.05% fee is a quarter of that margin on the way in and about a quarter on the way out, before any price move. In the live focus-mode test a $5 margin paid $2.00 in fees in nine seconds. Papertrade charges nothing on size for this reason. If high leverage is the product, the fee on size is the first thing a trader feels.
2. **Their liquidations cost nothing because nothing is sold.** Papertrade closes a liquidated position at the oracle price against its own pool. We close ours with a market order on RISEx. That order has a real cost, and on a 20 ETH position the cost has been larger than the 0.10% the position still holds, which is where the bad debt comes from. The difference is the hedge, not the leverage.
3. **The price of their simplicity is a pool that gambles.** With no hedge, the pool wins what traders lose and loses what they win. It is protected only by the haircut on wins and the caps. Our pool does not take that risk, and pays execution costs instead. Both are coherent; they are different products for the liquidity provider.
4. **One flat rule can stay simple and still protect the pool.** Papertrade has no tiers. It uses one buffer fixed in price and a per-side cap. The size of the buffer, not a schedule of tiers, decides how much is left when a position is closed.
5. **Charge on wins only where a win is what the pool pays for.** For Papertrade a trader's win is a direct pool loss, so the haircut is aimed at the right thing. For a hedged book a trader's win is offset on RISEx, so a profit fee is revenue, not protection.
6. **Fewer position rules, fewer screens.** One position, one margin, close in one click. Our focus mode already goes this way.
7. **Say what changed and what is not solved.** Their docs keep a dated list of contract changes and a risk page that names the open problem. Worth copying.

## Models we considered

Position value below means size × price. "Param" means the owner can set it today; "upgrade" means new contract code.

| Model | What the trader pays | What the pool earns from | Trade-off | Change needed |
|---|---|---|---|---|
| **A. Today** | 0.05% of value per fill, 10% of profit | Both fees | Simple. Heavy at top leverage: about half the margin for a round trip at 500×. | None |
| **B. Wins only** | Nothing on size; a larger share of profit (the contract allows up to 20%) | Profit fee only | Feels right at high leverage. But the pool then earns only when traders win, and still pays RISEx costs and bad debt on every trade. Revenue would have been about $33 to $66 instead of $524 on the same flow. | Param |
| **C. Smaller size fee** | For example 0.01% to 0.02% per fill, 10% of profit | Both fees | Keeps a steady income per trade and cuts the cost at 500× to about 10% to 20% of margin per round trip. Less cover for bad debt. | Param |
| **D. Fee on margin, not on size** | A share of the margin posted | One fee | The cost is the same share of the stake at every leverage, which is easy to explain. At a given margin the pool earns less from high leverage, although its risk is higher. | Upgrade |
| **E. No hedge (Papertrade's way)** | Haircut and fee on wins only | Traders' net losses | No execution cost, no bad debt from liquidations, zero slippage. The pool takes the other side of every trade and can lose to skilled or informed traders; needs an oracle that is hard to nudge. A different product. | Upgrade |
| **F. Size tiers** | As today | As today | Removes almost all observed bad debt. Lower leverage for large trades, and more rules to explain. Parked: it works against the product. | Upgrade |

## Simple levers for bad debt that keep high leverage

Bad debt has come almost only from positions near the 20 ETH cap. None of these needs new code.

- **Accept it.** Fees have been about six times the bad debt. The pool is ahead.
- **A lower cap per side.** Bad debt grows with position size. On the first eight liquidations a 5 ETH cap would have left $18 of $70 and a 2 ETH cap $8. The cost is smaller maximum trades.
- **A wider flat buffer.** Raising maintenance leaves more to pay for the close. The contract requires maintenance to stay below the initial margin, so at 500× (0.20% margin) there is little room: 0.15% would be liquidated after a move of 0.05% or less.
- **The queue liquidation route.** Merged, not deployed, benefit unmeasured.

## What we are doing

Nothing changes on the contract. The live books keep model A. If one thing is tried next, model C is the cheapest experiment: one setting, reversible, and it speaks directly to the cost a 500× trader sees.
