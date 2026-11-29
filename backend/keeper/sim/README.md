# Simulated traders

Test traders for the synthetic queue books on RISE testnet, ETH and BTC. The lane creates ten wallets, funds them from one funder key, and has them open and close positions at random. The book, the keeper, the indexer and the app then have real activity to show. It is a demo, not production: test USDC only, testnet only.

Files: `main.ts` (the loop), `core.ts` (pure decisions: `planRound`, `planFunding`, the limit checks), `funding.ts` (the funder's tick, with pending transfers), `sender.ts` (each wallet's nonce and the wait for the previous step's state), `wallets.ts` (the wallet file), `rehearsal.ts` (fork rehearsal), and their tests. They use `../shared/` and nothing from the book or credit lanes.

## What it does

Every tick (`SIM_TICK_MS`, 5 s) the lane checks the chain ID, reads each book and every wallet, and then:

1. **Counts what happened.** It scans `Filled` and `Liquidated` events for its wallets and counts fills by source (queue match, resting order, market) and liquidations.
2. **Funds.** Funding looks at each wallet across both books: its USDC balance plus its margin on every book, and it counts as busy while it has a position or an order on either. If a funder transfer is still pending, the funder only checks on it this tick. Otherwise the funder tops a wallet's gas up to `SIM_WALLET_GAS_ETH` when it falls under `SIM_LOW_GAS_ETH`. It tops USDC up to `SIM_WALLET_USDC` when a flat wallet with nothing waiting holds less than `SIM_LOW_USDC`, counting its wallet balance plus its margin in the book. A liquidated wallet ends up here and gets topped back up. Daily budgets (`SIM_DAILY_USDC`, `SIM_DAILY_GAS_ETH`, reset at UTC midnight) cap the funder's total; unless set they are the wallet count × the per-wallet amount × 1.5, so raising `SIM_WALLETS` needs no other change. When the funder cannot pay the top-ups planned this tick, or even one full top-up, the summary shows `funderLow: true` with its balances and what the wallets want (`funderBalances`), the log says `sim_funder_low` once, and the funder sends what it can. The wallets keep trading with what they hold.
3. **Plays each wallet whose turn has come, book by book.** Each wallet has its own turn on each book, every `SIM_ROUND_MIN_MS` to `SIM_ROUND_MAX_MS` at random, so it can hold a position on both. Size and leverage are set per book (below), and a wallet trades with at most `SIM_WALLET_USDC` split evenly over the books (100 USDC each by default). USDC deposited on the first book in a tick is taken off what the second book's plan sees.
   - Flat: with chance `SIM_OPEN_CHANCE` it opens. The side leans toward whichever side carries less (open interest plus the queue), up to 85/15, so the book stays roughly balanced and wallets often match each other. Leverage is drawn from the book's usual range, and with chance `SIM_HIGH_LEVERAGE_CHANCE` it is the book's high leverage instead, so some positions get liquidated. Leverage is capped at 90% of the book's own maximum as read from the chain (450x on ETH, 9x on BTC). Size is drawn from the book's size range, rounded to the market step and raised to RISEx's minimum order, both read from the chain. The margin needed is what that size and leverage take, plus the 0.05% fee in and out. Margin already on the book is used first. If it covers more than needed, the size grows to what it carries at that leverage, within the size cap. Only the shortfall is deposited (approving first if needed). Nothing is withdrawn before an open, so a round that deposited and then failed to open is not followed by a withdrawal and a fresh deposit. A wallet that cannot afford RISEx's minimum sits out until it is topped up.
   - In a position: it holds for `SIM_HOLD_MIN_MS` to `SIM_HOLD_MAX_MS`. Then it closes at market (`SIM_MARKET_CLOSE_CHANCE`, worst price `SIM_CLOSE_SLIPPAGE_BPS` from the mid), closes through the queue (`SIM_QUEUE_CLOSE_CHANCE`), or holds longer.
   - With an order waiting: after `SIM_CANCEL_AFTER_MS` it may cancel it.
4. **Writes a summary** to `SIM_SUMMARY_FILE`, which the API serves at `/labs/book/sim`.

Every call is simulated first, pinned to a block. A revert means the round is skipped, logged as `sim_skip` with the reason, the block it was simulated at and the raw revert data, and the wallet tries again on its next turn. `PriceGate` (mid and mark further apart than the book allows: 9 bps on ETH, 150 bps on BTC) is the usual one and is logged at info level. It comes and goes with RISEx's book, so it is counted, never treated as an error. A step that fails for any other reason is logged as `action_failed` with its reason. Every skip and failure is counted under `skips` in the summary, by reason: a revert name, `price_gate`, `state_lag`, `nonce_too_low`, `receipt_timeout`, `estimate`, `send`, `reverted` or `limit`.

**Steps in a round.** The live RPC can answer a receipt before the same node shows its effect. On 15 Nov 2026 an `open` 94 ms after a confirmed deposit was signed with a stale nonce. So each wallet keeps its own nonce (`sender.ts`): the higher of the RPC's pending count and one past its own last send, with one retry on "nonce too low". It forgets its own count when a receipt never arrives, so a dropped transaction leaves no gap. Each step waits until the RPC's head reaches the previous step's receipt block. It is then simulated and estimated pinned to that block, after checking that the previous step's effect is readable there (the allowance after an approve, the margin after a deposit). The RPC answers a call pinned a few blocks ahead by waiting for the block, and refuses one far ahead with HTTP 503, so a pinned call never reads older state. If the state does not appear within 15 s, the step fails as `state_lag` without signing anything. The funder keeps its own nonce the same way.

## Keys

- **Wallet keys** are generated with viem on the machine and written to `SIM_WALLETS_FILE` (Fly: `/data/sim-traders.json`) at mode 600. A file that others can read is narrowed back to 600 on start. The file records the chain ID, and the lane refuses a file made for another chain. Keys are never logged, journaled, put in the summary or returned by the API. Errors about the file never quote it. Raising `SIM_WALLETS` appends wallets; lowering it leaves the extra wallets in the file, unused.
- **The funder key** arrives as `KEEPER_TESTNET_PRIVATE_KEY`; on Fly the supervisor maps the secret `SIM_FUNDER_KEY` to it. As in every lane, `KEEPER_PRIVATE_KEY` (the mainnet name) is refused.
- In execute mode the lane takes the shared key lock for the funder and every wallet, so no other lane can sign with them.

## Modes

| Mode | How | What happens |
|---|---|---|
| Observe (default) | No `KEEPER_EXECUTE` | Creates the wallet file, reads, plans funding (as if the funder could cover today's budget) and rounds, simulates, logs `would_transact`. Sends nothing |
| Execute | `KEEPER_EXECUTE=YES` plus the funder key | Funds and trades |
| Off | `SIM_MODE=off` | Reads the head, keeps `/health` green, does nothing else |

## Limits

Right before the funder signs a transfer, `assertTransfer` checks it against the funding ledger as it stands at that moment. That includes transfers sent earlier in the tick and any still pending. It also checks against the wallet balance read at the start of the tick. Right before a wallet signs a step, `assertStep` checks the size and deposit caps. A breach is logged as `sim_limit_refused` and nothing is sent.

A funder transfer counts against the budget as soon as it has a hash. It is kept in the journal as `pendingFunding` until a receipt settles it. While it is pending the funder sends nothing else, so a receipt that times out cannot lead to a second top-up for the same shortfall. A transfer that reverts, or is dropped (its nonce used by another transaction, or unknown to the node for 10 minutes), gives its amount back.

| Variable | Default | Hard ceiling | Meaning |
|---|---|---|---|
| `SIM_WALLETS` | 10 | 16 | Wallets traded with. Raising it appends wallets to the file; the existing ones keep their keys |
| `SIM_MARKETS` | `ETH,BTC` | ETH, BTC | Books traded; `SIM_BOOK_<MARKET>` overrides the address |
| `SIM_MIN_SIZE_ETH`, `SIM_MAX_SIZE_ETH` | 0.01, 0.3 | 5 | ETH open size; RISEx's minimum on testnet is 0.1 ETH, so opens are 0.1 to 0.3 |
| `SIM_MIN_SIZE_BTC`, `SIM_MAX_SIZE_BTC` | 0.001, 0.02 | 0.5 | BTC open size ($65 to $1,300 at $65,000); RISEx's minimum is 0.0001 BTC |
| `SIM_MIN_LEVERAGE_<M>`, `SIM_MAX_LEVERAGE_<M>` | ETH 5, 100; BTC 2, 8 | 1,000, then 90% of the book's maximum | Usual leverage. The bare `SIM_MIN_LEVERAGE` and `SIM_MAX_LEVERAGE` still set ETH's |
| `SIM_HIGH_LEVERAGE_<M>`, `SIM_HIGH_LEVERAGE_CHANCE` | ETH 400, BTC 10 (so 9); 0.1 | as above | The occasional high-leverage open. The bare `SIM_HIGH_LEVERAGE` still sets ETH's |
| `SIM_WALLET_USDC` | 200 | 10,000 | USDC a wallet is topped up to and trades with at most, split evenly over the books |
| `SIM_LOW_USDC` | 50 | | Top-up threshold, counting margin on every book |
| `SIM_DAILY_USDC` | wallets × `SIM_WALLET_USDC` × 1.5 (3,000) | 100,000 | USDC the funder hands out per UTC day |
| `SIM_WALLET_GAS_ETH`, `SIM_LOW_GAS_ETH` | 0.001, 0.0002 | 1 | Gas top-up target and threshold; 0.001 ETH is about 9,000 book calls at the 15 Nov 2026 testnet gas price |
| `SIM_DAILY_GAS_ETH` | wallets × `SIM_WALLET_GAS_ETH` × 1.5 (0.015) | 1 | Gas the funder hands out per UTC day |
| `SIM_SIDE_CAP_BPS` | 5,000 | | Most of each side's open-interest cap the wallets will fill |

Timing: `SIM_TICK_MS`, `SIM_ROUND_MIN_MS`/`SIM_ROUND_MAX_MS` (30 s to 2 min), `SIM_HOLD_MIN_MS`/`SIM_HOLD_MAX_MS` (1 to 15 min), `SIM_CANCEL_AFTER_MS` (5 min). `SIM_SEED` fixes the random source to replay a run.

## Run it

From `backend/keeper`. Check the configuration (prints `config_ok` with the wallet addresses, or how many it would create; writes nothing):

```sh
RISEX_NETWORK=testnet KEEPER_CHAIN_ID=11155931 KEEPER_CHECK_CONFIG=YES npx vite-node sim/main.ts
```

Run one tick in observe mode:

```sh
RISEX_NETWORK=testnet KEEPER_CHAIN_ID=11155931 KEEPER_ONCE=YES npx vite-node sim/main.ts
```

Defaults write `./state/sim-traders.json` (keys), `./state/sim-traders-journal.json` and `./state/sim-traders-summary.json`. On Fly see [the runbook](../../../docs/operations.md).

## Fork rehearsal

```sh
anvil --host 127.0.0.1 --port 18604 --fork-url https://testnet.riselabs.xyz --auto-impersonate
FORK_RPC=http://127.0.0.1:18604 npx vite-node sim/rehearsal.ts    # ends with "sim rehearsal PASS"
```

It runs the lane in execute mode with an Anvil dev key as funder:

- **A.** With four wallets on both books, the funder sends each wallet gas and USDC, wallets deposit and open on ETH and on BTC (no more than half their USDC on BTC), and wallets match each other in the queue. The summary reports the funder as able to cover them. It also checks that the wallet file is mode 600 and that no key appears in the journal, the summary or the log.
- **B.** The owner raises ETH maintenance, someone liquidates the open ETH positions, and the next run counts the liquidations and tops back up those wallets that are flat on BTC too (a wallet still on BTC is left alone).
- **C.** Wallets close through the queue and at market.
- **L.** With the daily USDC budget spent, no USDC goes out.

On the fork nobody on RISEx fills the book's resting order, so positions come only from wallets matching each other.

## Known gaps

- Trader sends are not journaled before broadcast, unlike the keepers' `TxSender`. A trade whose receipt does not arrive within 60 s fails the tick, and the next tick reads the chain and decides again; the worst case is one repeated round. Funder transfers are journaled as pending (above).
- The issue's forced scenarios (a waiting order larger than RISEx fills at once, a deliberate quiet period for expiry) are not scripted. High leverage makes liquidations likely, and random sizes and holds make the others happen sometimes.
- Funding paid by the book's RISEx position is not measured here.
