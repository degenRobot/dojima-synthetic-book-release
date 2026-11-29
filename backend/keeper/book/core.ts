// Decisions for the synthetic queue book (contracts/src/synthetic-book/SyntheticQueueBook.sol; design in
// docs/design/synthetic-book-queue.md). Traders trade against each other or against one resting post-only order on
// RISEx that mirrors the queue. The keeper's jobs: keep that order current with `tendOrder()` (the owner decided a
// stale order is handled by the keeper only, with no guard in the contract), liquidate below maintenance (on RISEx
// at once, or through the queue first: `planLiquidation`),
// and report what no transaction fixes. Every function here is pure; `book-main.ts` reads, decides and acts.
import type { Address } from 'viem'
import type { BookState, BookSuite, BookTrader, OrderRole } from '@dojima/book-sdk/state'

const WAD = 10n ** 18n
const BPS = 10_000n
const abs = (x: bigint) => (x < 0n ? -x : x)

export type TendConfig = {
  /** Re-price once the order is this far from the reference price, in bps of mark */
  repriceBps: number
  /** ...or this many price ticks, whichever is larger */
  repriceTicks: bigint
  /** Never two `tendOrder()` calls closer than this */
  minIntervalMs: number
}
export const DEFAULT_TEND: TendConfig = { repriceBps: 5, repriceTicks: 0n, minIntervalMs: 3_000 }

/** What the keeper remembers about the resting order between passes: the mark when it first saw this price. */
/**
 * `farSide` is the best price on the other side of RISEx's book when this price first appeared (the ask for a resting
 * buy). It is the only outside price left once our own order is the best on its side.
 */
export type RestingMemo = { price: bigint; markAtPlacement: bigint; farSide?: bigint | null } | null

export type TendReason = 'settle' | 'expiring' | 'stale' | 'mark-moved' | 'mid-moved' | 'place'
export type TendPlan =
  | { kind: 'none'; reason: string }
  /** `tendOrder()` would change something now */
  | { kind: 'tend'; why: TendReason; reason: string }
  /** A tend is due but the last one was under `minIntervalMs` ago */
  | { kind: 'wait'; why: TendReason; reason: string; waitMs: number }
  /** A tend is due but would revert; `blockedBy` says why */
  | { kind: 'report'; why: TendReason; reason: string; blockedBy: string[] }

/** Whether `price` is inside the contract's mid-to-mark gate (`maxMidMarkBps`). */
export function inGate(price: bigint, mark: bigint, maxMidMarkBps: number): boolean {
  return mark !== 0n && abs(price - mark) * BPS <= mark * BigInt(maxMidMarkBps)
}

/** The tick `_placeResting` would use for `bid`/`ask` (1e18 USD): a buy rounds the mid down, a sell rounds it up. */
export function restingTick(buy: boolean, bid: bigint, ask: bigint, stepPrice: bigint): bigint {
  const b = bid / stepPrice
  const a = ask / stepPrice
  return buy ? (b + a) / 2n : (b + a + 1n) / 2n
}

/**
 * Whether to call `tendOrder()` now, and why. In priority order:
 *
 * - `settle`: RISEx has filled some of the resting order and nobody has settled it. Settling turns the fill into
 *   positions (so margin and liquidation see them) and re-places the remainder.
 * - `expiring`: the order carries a RISEx expiry (`setRestingTtl`) and is in its last 5-minute unit, or past it.
 *   An expired order stays listed on RISEx but cannot fill, so nothing else would notice. Tending places a fresh
 *   one; with a life of two units or more this happens while the old order is still live, so there is no gap.
 * - `stale`: the mark has moved against the order since the keeper first saw it (down under a resting buy, up over
 *   a resting sell) by more than the tolerance. A fill now would be at a price the market has left: the loss the
 *   owner left to the keeper.
 * - `mark-moved`: the mark has moved the other way by more than the tolerance; the order is too far from the market
 *   to fill and the queue waits for nothing.
 * - `mid-moved`: RISEx's mid is more than the tolerance from the order.
 * - `place`: at least the minimum order is waiting, no order rests, and the mid is inside the gate.
 *
 * The mid is read while our own order rests, so when the order is at the touch the mid is pulled toward it (by about a
 * quarter of the spread): a resting buy at the touch cannot see the market fall through the mid alone, only through
 * the mark, which our order does not move. The mark is compared with itself at placement, not with the order's
 * price, because RISEx's mid and mark sit a few bps apart for minutes at a time and a level check would re-price on
 * every pass. The tolerance has to be wider than a quarter of the spread or the keeper chases its own order.
 * After a restart the memo starts from the current mark, so a move made while the keeper was down is seen only
 * through the mid.
 */
export function planTend(
  book: BookState,
  suite: Pick<BookSuite, 'stepPrice' | 'minOrderSize'>,
  role: Pick<OrderRole, 'ready' | 'reason'> | null,
  cfg: TendConfig,
  memo: RestingMemo,
  now: number,
  lastTendAt: number | null,
  chainTime = BigInt(Math.floor(now / 1000)),
): TendPlan {
  const q = book.queue
  const mark = book.mark
  if (mark === null) return { kind: 'none', reason: 'no mark price' }
  const resting = (book.openOrders ?? 0n) > 0n && q.restingPrice > 0n
  const tol = (() => {
    const bps = (mark * BigInt(cfg.repriceBps)) / BPS
    const ticks = cfg.repriceTicks * suite.stepPrice
    return bps > ticks ? bps : ticks
  })()
  const due = ((): { why: TendReason; reason: string } | null => {
    if (q.unsettled > 0n) return { why: 'settle', reason: `RISEx filled ${q.unsettled} of the resting order; unsettled` }
    if (q.side === 0) return null
    if (resting) {
      const buy = q.side > 0
      if (book.restingExpiry && book.restingExpiry > 0n) {
        // the last 5-minute unit starts 300 s before expiry whatever the life; a one-unit order gains nothing by refreshing early
        const refreshAt = (book.restingTtlUnits ?? 1) > 1 ? book.restingExpiry - 300n : book.restingExpiry
        if (chainTime >= refreshAt) return { why: 'expiring', reason: `the resting ${buy ? 'buy' : 'sell'} expires on RISEx at ${book.restingExpiry}` }
      }
      if (memo && memo.price === q.restingPrice) {
        const moved = mark - memo.markAtPlacement
        const against = buy ? -moved : moved
        if (against > tol) return { why: 'stale', reason: `mark moved ${moved} against the resting ${buy ? 'buy' : 'sell'} at ${q.restingPrice} since it was placed` }
        if (abs(moved) > tol) return { why: 'mark-moved', reason: `mark moved ${moved} away from the resting ${buy ? 'buy' : 'sell'} since it was placed` }
      }
      // When our order is the best on its side, the mid RISEx shows is half made of our own price: on a wide book it
      // sits away from the order for good, and cancelling and re-placing lands on the same price again. The contract
      // prices from the book without our order, so only the far side can say whether the mid really moved.
      const near = buy ? book.bid : book.ask
      const far = buy ? book.ask : book.bid
      if (near !== null && near === q.restingPrice) {
        const then = memo && memo.price === q.restingPrice ? memo.farSide : null
        if (then != null && far !== null && abs(far - then) > 2n * tol)
          return { why: 'mid-moved', reason: `RISEx's best ${buy ? 'ask' : 'bid'} moved ${far - then} since the order was placed` }
        return null
      }
      if (book.mid !== null && abs(book.mid - q.restingPrice) > tol) return { why: 'mid-moved', reason: `mid ${book.mid} is ${abs(book.mid - q.restingPrice)} from the order` }
      return null
    }
    // No order rests: one is worth placing only if RISEx would take it and the contract would not skip it
    if (q.waiting < suite.minOrderSize) return null
    if (book.bid === null || book.ask === null || book.ask <= book.bid) return null
    if (!inGate((book.bid + book.ask) / 2n, mark, book.params.maxMidMarkBps)) return null
    return { why: 'place', reason: `${q.waiting} waiting with no resting order` }
  })()
  if (!due) {
    if (q.side === 0) return { kind: 'none', reason: 'queue is empty' }
    if (!resting && q.waiting < suite.minOrderSize) return { kind: 'none', reason: 'what waits is under RISEx minimum order; it waits for the other side' }
    if (!resting) return { kind: 'none', reason: 'no resting order and no usable mid inside the gate; tendOrder would place nothing' }
    return { kind: 'none', reason: 'the resting order is current' }
  }
  if (role && !role.ready) return { kind: 'report', ...due, blockedBy: [`${role.reason}: tendOrder would revert AccessManagedUnauthorized`] }
  if (lastTendAt !== null && now - lastTendAt < cfg.minIntervalMs) return { kind: 'wait', ...due, waitMs: cfg.minIntervalMs - (now - lastTendAt) }
  return { kind: 'tend', ...due }
}

/** Updates the memo after a read: keeps the mark from when this resting price first appeared. */
export function nextMemo(memo: RestingMemo, book: BookState): RestingMemo {
  const price = (book.openOrders ?? 0n) > 0n ? book.queue.restingPrice : 0n
  if (price === 0n || book.mark === null) return null
  if (memo && memo.price === price) return memo
  return { price, markAtPlacement: book.mark, farSide: book.queue.side > 0 ? book.ask : book.queue.side < 0 ? book.bid : null }
}

export type TraderHealth = BookTrader & {
  notional: bigint
  /** Equity over notional in bps; liquidatable below `maintenanceBps` */
  marginBps: bigint | null
  /**
   * `liquidate`: send it. `self`: the keeper may not liquidate itself. `unfillable`: under RISEx's minimum order,
   * nobody waits on the other side, and the sale would open or flip the book's RISEx position (RISEx refuses a new
   * order under the minimum but accepts one that only reduces). Likely to revert `NothingFilled`; the lane still
   * simulates it and sends only if the simulation passes.
   */
  action: 'none' | 'liquidate' | 'self' | 'unfillable'
}

/** Margin health of every trader with a position, and what the keeper should do about each. */
export function traderHealth(traders: BookTrader[], book: Pick<BookState, 'mark' | 'queue' | 'venueSize'>, suite: Pick<BookSuite, 'minOrderSize'>, actor: Address): TraderHealth[] {
  const mark = book.mark
  return traders
    .filter((t) => t.size !== 0n)
    .map((t) => {
      const notional = mark === null ? 0n : (abs(t.size) * mark) / WAD
      const marginBps = t.equity === null || notional === 0n ? null : (t.equity * BPS) / notional
      // closing a long sells, so waiting longs (buyers) can take it; closing a short needs waiting shorts
      const counterpartyWaiting = book.queue.side !== 0 && book.queue.side > 0 === t.size > 0n && book.queue.waiting > 0n
      // selling a long (buying back a short) only reduces the book's RISEx position when that position is on the
      // trader's side and at least as large; RISEx accepts a reducing order under its minimum
      const reducesVenue = book.venueSize !== null && book.venueSize !== 0n && book.venueSize > 0n === t.size > 0n && abs(book.venueSize) >= abs(t.size)
      const action = !t.liquidatable
        ? ('none' as const)
        : t.trader.toLowerCase() === actor.toLowerCase()
          ? ('self' as const)
          : abs(t.size) < suite.minOrderSize && !counterpartyWaiting && !reducesVenue
            ? ('unfillable' as const)
            : ('liquidate' as const)
      return { ...t, notional, marginBps, action }
    })
}

export type LiquidationRoute = 'market' | 'queue'
export type LiquidationConfig = {
  /**
   * `market`: `liquidate(trader)`, which matches waiting traders and sells the rest on RISEx at once.
   * `queue`: `liquidateToQueue(trader)` first, which matches waiting traders and puts the rest at the front of the
   * queue, then `liquidate(trader)` if that has not finished in time or the margin keeps falling.
   */
  route: LiquidationRoute
  /** Queue route: go to RISEx once the queued liquidation has waited this long */
  queueTimeoutMs: number
  /** Queue route: go to RISEx once margin is under this share of maintenance, in bps (5000 = half) */
  queueFloorBps: number
}
export const DEFAULT_LIQUIDATION: LiquidationConfig = { route: 'market', queueTimeoutMs: 60_000, queueFloorBps: 5_000 }

/**
 * Whether a close of the trader's whole position is in the queue. Fills RISEx has made that are not settled yet
 * still count: the position keeps its size until the next settlement, while `waiting` has already shrunk.
 */
export function closeIsQueued(t: Pick<BookTrader, 'size' | 'waiting' | 'filled'>): boolean {
  return t.waiting !== null && t.waiting + (t.filled ?? 0n) === -t.size
}

export type LiquidationPlan =
  | { kind: 'send'; fn: 'liquidate' | 'liquidateToQueue'; reason: string }
  /** The liquidation is waiting at the front of the queue; nothing to send yet */
  /** The trader's close waits in the queue, put there by `liquidateToQueue` (named so telemetry labels the wait by it) */
  | { kind: 'wait'; fn: 'liquidateToQueue'; reason: string; queuedAt: number }

/**
 * Which liquidation to send for a trader `traderHealth` marked `liquidate` or `unfillable`.
 *
 * `queuedAt` is when this keeper queued the trader's liquidation, or undefined. The contract does not say whether a
 * waiting close was put there by a liquidation or by the trader, so the keeper remembers its own; after a restart it
 * queues again, which only moves the order to the front.
 *
 * On the queue route the position stays open while it waits and can lose more, so the wait is bounded twice: by
 * time, and by how far the margin has fallen under maintenance. A position RISEx would refuse to sell (`unfillable`)
 * has no market route to fall back to and waits in the queue for as long as it takes.
 */
export function planLiquidation(t: TraderHealth, maintenanceBps: number, cfg: LiquidationConfig, queuedAt: number | undefined, now: number): LiquidationPlan {
  if (cfg.route === 'market') return { kind: 'send', fn: 'liquidate', reason: 'market route' }
  const floor = (BigInt(maintenanceBps) * BigInt(cfg.queueFloorBps)) / BPS
  const thin = t.marginBps === null || t.marginBps < floor
  const sellable = t.action !== 'unfillable'
  const queued = queuedAt !== undefined && closeIsQueued(t)
  if (!queued) {
    if (thin && sellable) return { kind: 'send', fn: 'liquidate', reason: `margin ${t.marginBps} bps is under ${floor} bps: too thin to wait in the queue` }
    return { kind: 'send', fn: 'liquidateToQueue', reason: 'queue route' }
  }
  if (sellable && thin) return { kind: 'send', fn: 'liquidate', reason: `margin fell to ${t.marginBps} bps while the liquidation waited` }
  if (sellable && now - queuedAt >= cfg.queueTimeoutMs) return { kind: 'send', fn: 'liquidate', reason: `the queued liquidation waited ${now - queuedAt} ms` }
  return { kind: 'wait', fn: 'liquidateToQueue', reason: sellable ? 'the liquidation is at the front of the queue' : 'under RISEx minimum: it can only leave through the queue', queuedAt }
}

/** What an LP or operator should see that no transaction fixes by itself. */
export function bookAlerts(book: BookState, traders: TraderHealth[], suite: Pick<BookSuite, 'minOrderSize'>): string[] {
  const out: string[] = []
  if (book.poolValue !== null && book.poolValue < 0n) out.push('pool value is negative: the pool owes more than it holds')
  else if (book.poolValue !== null && book.poolValue === 0n) out.push('pool value is zero: LP deposits and withdrawals revert')
  if (book.mirrorGap !== null && book.mirrorGap !== 0n)
    out.push(`RISEx position differs from traders' net plus unsettled fills by ${book.mirrorGap}: RISEx moved the account itself (VenueMismatch at the next settlement)`)
  if (book.mark !== null && book.poolValue !== null) {
    const side = book.longOI > book.shortOI ? book.longOI : book.shortOI
    const cover = (((side * book.mark) / WAD) * BigInt(book.params.poolCoverBps)) / BPS
    if (book.poolValue < cover) out.push('pool value is below the cover required for open interest: opens and LP exits revert')
  }
  if (book.mark !== null && book.mid !== null && !inGate(book.mid, book.mark, book.params.maxMidMarkBps))
    out.push(`mid is outside the ${book.params.maxMidMarkBps} bps gate from mark: opens revert and no resting order is placed`)
  if (book.orderRole && !book.orderRole.ready) out.push(`${book.orderRole.reason}: every order the book places reverts`)
  if (book.queue.side !== 0 && book.queue.waiting > 0n && book.queue.waiting < suite.minOrderSize && (book.openOrders ?? 0n) === 0n)
    out.push('a queue under RISEx minimum order is waiting with no resting order: only a trader on the other side can fill it')
  // RISEx liquidates the book's whole account below maintenance; the contract does not model that
  if (book.venueEquity !== null && book.venueMaintenance !== null && book.venueMaintenance > 0n && book.venueEquity * 2n < book.venueMaintenance * 3n)
    out.push('the book RISEx account is within 1.5x of its maintenance margin')
  const underwater = traders.filter((t) => t.equity !== null && t.equity < 0n)
  if (underwater.length) out.push(`${underwater.length} trader(s) past bankruptcy: pool value is overstated until they are liquidated`)
  const unfillable = traders.filter((t) => t.action === 'unfillable')
  if (unfillable.length) out.push(`${unfillable.length} liquidatable position(s) under RISEx minimum order with nobody on the other side and no RISEx position to reduce: they can only leave through the queue`)
  return out
}
