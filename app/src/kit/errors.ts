import { BaseError, ContractFunctionRevertedError, HttpRequestError, UserRejectedRequestError } from 'viem'
import { errorMessage } from '../lib/errors'
import { labsAddresses } from '../book/addresses'

const NAMES: Record<string, string> = Object.fromEntries(
  Object.entries(labsAddresses.proxies).map(([k, v]) => [v.toLowerCase(), k === 'syntheticBook' ? 'synthetic book' : `${k} gateway`]),
)

/** The decoded revert exactly as the chain returned it, `Name(arg, …)`, or undefined when the call did not revert. */
export function revertCall(e: unknown): { name: string; text: string } | undefined {
  if (!(e instanceof BaseError)) return undefined
  const revert = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null
  if (!revert) return undefined
  const name = revert.data?.errorName ?? (revert.reason ? 'Error' : revert.signature ? `unknown error ${revert.signature}` : 'revert without data')
  const args = revert.data?.args ?? (revert.reason ? [revert.reason] : [])
  return { name, text: `${name}(${(args as unknown[]).map(String).join(', ')})` }
}

/** A revert as a sentence: the error name, its arguments, and what it means for these experiments. */
export function describeLabsError(e: unknown): string {
  if (e instanceof BaseError) {
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null
    if (revert) {
      const name = revert.data?.errorName ?? revert.reason
      const args = (revert.data?.args ?? []) as unknown[]
      if (name === 'AccessManagedUnauthorized') {
        const who = String(args[0] ?? '').toLowerCase()
        return `Waiting for order role: RISEx refused the call because ${NAMES[who] ?? who} does not hold AccessManager role 14 yet.`
      }
      if (name === 'AccountNotRegistered')
        return `RISEx has no account for ${args[0]} yet (AccountNotRegistered). Deposit testnet USDC to it first.`
      const usd = (v: unknown) => (Number(v) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })
      const wadUsd = (v: unknown) => `$${(Number(v) / 1e18).toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`
      const x = (v: unknown) => (Number(v) / 10_000).toFixed(2) + '×'
      const plain: Record<string, string> = {
        InsufficientWithdrawable: `Only ${usd(args[0])} USDC can leave the account; ${usd(args[1])} is needed. Close positions first.`,
        OpenPositions: 'Close open positions first.',
        InsufficientMargin: 'Not enough margin for that position. Deposit margin or trade smaller.',
        OICap: 'That side of the book is at its cap, a limit set on the book (not the pool size): longs or shorts, open and waiting, would pass it. Try a smaller size.',
        PoolCover: 'The pool is too small to back that: it must hold a set share of the larger side’s value. Try a smaller size; adding liquidity raises the limit.',
        NoBook: 'RISEx has no bid or no ask on ETH right now, so there is no mid to trade at. Try again in a moment.',
        PriceGate: `RISEx’s mid (${wadUsd(args[0])}) is too far from the mark (${wadUsd(args[1])}), so the book will not trade at it. Try again once the market settles.`,
        OrderPending: 'You already have an order waiting in the queue. Wait for it to fill or cancel it first.',
        NothingQueued: 'You have nothing waiting in the queue: it has already filled or was cancelled.',
        NothingFilled: 'RISEx filled none of it, so nothing was closed. Its book may be too thin within the price limit; try a smaller size or close through the queue.',
        CloseExceedsEquity: `Closing at market would cost ${wadUsd(args[0])} more than your margin. Close through the queue instead, or add margin first.`,
        BadSize: 'That size is not allowed: opens are at least 0.1 ETH in steps of 0.001, and a close cannot exceed the position.',
        FlipNotAllowed: 'A position cannot flip side in one order. Close it first, then open the other way.',
        MustLiquidate: 'This position is below maintenance margin, so it can only be liquidated now, not closed.',
        OpensPaused: 'New positions are paused on the book. Closing still works.',
        Slippage: `The fill would average ${wadUsd(args[0])}, past your limit of ${wadUsd(args[1])}. Nothing was traded; raise the slippage or try again.`,
        InsufficientCollateral: 'That is more than your margin.',
        PoolInsolvent: 'The pool has no value to price shares against right now.',
        NotLiquidatable: 'That position is not below maintenance, so it cannot be liquidated.',
        SelfLiquidation: 'You cannot liquidate your own position.',
        ZeroAmount: 'Enter an amount above zero.',
        OrderTooLarge: `A rule refused it: the order is $${(Number(args[0]) / 1e18).toFixed(2)}, above the $${(Number(args[1]) / 1e18).toFixed(2)} size cap.`,
        LeverageTooHigh: `A rule refused it: post-fill leverage would be ${x(args[0])}, above the ${x(args[1])} leverage cap.`,
        DailyLossReached:
          args.length >= 2 && Number(args[1]) > 0
            ? `A rule refused it: the account’s daily loss limit is reached (lost ${wadUsd(args[0])} of ${wadUsd(args[1])} allowed today — new risk is locked until 00:00 UTC).`
            : 'A rule refused it: the account’s daily loss limit is reached.',
        DelegateNotAllowed: `A rule refused it: ${String(args[0] ?? 'caller')} is not an authorised delegate for this account.`,
        DelegateExpired: `A rule refused it: the delegate permission for ${String(args[0] ?? 'caller')} has expired.`,
        MarketNotAllowed: `A rule refused it: market ${String(args[0] ?? '')} is not on the delegate’s allowlist.`,
        BudgetExceeded: `A rule refused it: cumulative delegate spend would be ${wadUsd(args[0])}, above the ${wadUsd(args[1])} budget.`,
        StopLossTriggered: `A rule refused it: stop-loss triggered on market ${String(args[0] ?? '')} (mark ${wadUsd(args[1])} crossed stop ${wadUsd(args[2])}).`,
        EquityFloorBreached: `A rule refused it: account equity ${wadUsd(args[0])} is below the ${wadUsd(args[1])} equity floor.`,
        ReduceOnlyAddedRisk: 'Reduce-only order would have increased position risk instead of reducing it.',
      }
      if (name && plain[name]) return plain[name]
      if (name) return `Reverted: ${name}${args.length ? `(${args.map(String).join(', ')})` : '()'}`
      if (revert.signature) return `Reverted with unknown error ${revert.signature}`
    }
  }
  if (e instanceof BaseError) {
    if (e.walk((x) => x instanceof UserRejectedRequestError)) return 'You declined the request in your wallet.'
    const http = e.walk((x) => x instanceof HttpRequestError) as HttpRequestError | null
    if (http)
      return http.status === 429 || /1015|rate/i.test(String(http.details))
        ? 'The RISE testnet node is rate-limiting requests. Wait a few seconds and try again.'
        : 'The RISE testnet node did not answer. Nothing was sent; try again in a moment.'
  }
  const msg = errorMessage(e)
  if (/HTTP request failed|Failed to fetch|NetworkError/i.test(msg)) return 'The RISE testnet node did not answer. Nothing was sent; try again in a moment.'
  return msg
}
