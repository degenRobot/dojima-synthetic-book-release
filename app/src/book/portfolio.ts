import { liquidationPrice, type BookState, type TraderState } from './book'

/** One book as the Portfolio page shows it for a wallet: the position, what waits, and the pool shares. */
export type BookHolding = {
  size: number
  entry: number
  mark: number
  /** Unrealised P&L at mark, USDC. */
  pnl: number
  margin: number
  equity: number
  /** Position value at mark. */
  value: number
  /** Equity ÷ position value (how much of the position the margin covers now); undefined when flat. */
  marginRatio?: number
  /** Position value ÷ equity; undefined when flat or without equity. */
  leverage?: number
  liquidation?: number
  waiting: number
  shares: number
  shareValue: number
  /** Share of the pool, 0–1. */
  shareOfPool: number
  /** Anything to show: a position, a waiting order, margin or pool shares. */
  any: boolean
}

/**
 * `mark` replaces the book's read when a fresher one is at hand (the live feed): P&L and equity are then worked out
 * at it, as the book would.
 */
export function bookHolding(t: TraderState, b: BookState, mark?: number): BookHolding {
  const live = mark !== undefined && mark !== b.mark
  if (live) b = { ...b, mark }
  const pnl = t.size * (b.mark - t.entry)
  const equity = live ? t.collateral + pnl : t.equity
  const notional = Math.abs(t.size) * b.mark
  const sharePrice = b.totalShares > 0 ? b.poolValue / b.totalShares : 1
  return {
    size: t.size,
    entry: t.entry,
    mark: b.mark,
    pnl,
    margin: t.collateral,
    equity,
    value: notional,
    marginRatio: t.size !== 0 && notional > 0 ? equity / notional : undefined,
    leverage: t.size !== 0 && equity > 0 ? notional / equity : undefined,
    liquidation: t.size !== 0 ? liquidationPrice(t.size, t.entry, t.collateral, b.maintenance) : undefined,
    waiting: t.waiting,
    shares: t.shares,
    shareValue: t.shares * sharePrice,
    shareOfPool: b.totalShares > 0 ? t.shares / b.totalShares : 0,
    any: t.size !== 0 || t.waiting !== 0 || t.collateral > 0 || t.shares > 0,
  }
}
