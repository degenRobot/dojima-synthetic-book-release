/**
 * The Liquidity page's figures, free of React so they are tested: totals across both books, each book's exposure
 * over time, what a 1% move in the market does to the pool, and the queue's state now.
 */
import type { BookState } from './book'
import type { FlowBucket, FlowTotals } from './poolFlows'
import type { PoolPoint } from './poolHistory'

/** One book now, for the header strip: the chain read, the latest history point, and its flows totals if published. */
export type BookNow = { book?: BookState; last?: PoolPoint; totals?: FlowTotals }

/**
 * Totals across books. Open interest and net exposure are in dollars at each book's mark. Traders' open P&L is theirs
 * (from the history, or undefined while no book has reported it); it is not the pool's, because the book's RISEx
 * position offsets it. Fees and volume only when every book's flows are published.
 */
export function houseTotals(books: BookNow[]) {
  let funds = 0,
    oi = 0,
    net = 0,
    tradersPnl: number | undefined,
    fees: number | undefined = 0,
    volume: number | undefined = 0
  let known = true
  for (const { book, last, totals } of books) {
    if (!book) {
      known = false
      continue
    }
    funds += book.poolValue
    oi += (book.longOI + book.shortOI) * book.mark
    net += book.netSize * book.mark
    if (last?.tradersPnl !== undefined) tradersPnl = (tradersPnl ?? 0) + last.tradersPnl
    if (totals && fees !== undefined && volume !== undefined) {
      fees += totals.tradeFees + totals.winFees
      volume += totals.volume
    } else {
      fees = undefined
      volume = undefined
    }
  }
  return { funds, oi, net, tradersPnl, fees, volume, complete: known }
}

/** The four exposure lines over time, in the market's asset: long OI, short OI (as a negative), net, RISEx. */
export function exposureSeries(points: PoolPoint[]) {
  const pts = points.filter((p) => p.longOI !== undefined || p.shortOI !== undefined || p.netSize !== undefined)
  const line = (f: (p: PoolPoint) => number | undefined) => pts.flatMap((p) => (f(p) === undefined ? [] : [{ t: p.t, v: f(p)! }]))
  return {
    long: line((p) => p.longOI),
    short: line((p) => (p.shortOI === undefined ? undefined : -p.shortOI)),
    net: line((p) => p.netSize ?? (p.longOI !== undefined && p.shortOI !== undefined ? p.longOI - p.shortOI : undefined)),
    venue: line((p) => p.venueSize),
  }
}

/**
 * The part of traders' net the book does not hold on RISEx: its RISEx position less what it should mirror (traders'
 * net plus fills not yet settled), in the asset. Uses the indexer's `mirrorGap` when it has one.
 */
export function unhedgedSize(p: { venueSize?: number; netSize?: number; unsettled?: number; mirrorGap?: number }) {
  return p.mirrorGap ?? (p.venueSize ?? 0) - ((p.netSize ?? 0) + (p.unsettled ?? 0))
}

/**
 * What a move of `pct` (0.01 = 1%) in the mark does to the pool's value. Pool value is the RISEx account's equity
 * less traders' collateral and their open P&L, so a move changes it by (RISEx position − traders' net) × the move:
 * the hedged part cancels and only the unhedged gap is left. With the RISEx position in step, about zero.
 */
export function poolMoveFor(unhedged: number, mark: number, pct: number) {
  return unhedged * mark * pct
}

/** Merges consecutive buckets so a chart draws at most `max` bars (sums every field; the time is the first bucket's). */
export function mergeBuckets(buckets: FlowBucket[], max = 120): FlowBucket[] {
  if (buckets.length <= max) return buckets
  const per = Math.ceil(buckets.length / max)
  const out: FlowBucket[] = []
  for (let i = 0; i < buckets.length; i += per) {
    const group = buckets.slice(i, i + per)
    const merged = { ...group[0] }
    for (const b of group.slice(1)) for (const k of Object.keys(b) as (keyof FlowBucket)[]) if (k !== 't') merged[k] += b[k]
    out.push(merged)
  }
  return out
}

/** Fee bars over time: size fee and profit fee per bucket, and the bucket's total. */
export function feeBars(buckets: FlowBucket[]) {
  return buckets.map((b) => ({ t: b.t, parts: [b.tradeFees, b.winFees], total: b.tradeFees + b.winFees }))
}

/**
 * Bad debt bars: what liquidations left unpaid, per bucket. The value closed is reported beside each bar (it is a
 * position size, thousands of times larger, so stacking the two would hide the bad debt).
 */
export function liquidationBars(buckets: FlowBucket[]) {
  return buckets.map((b) => ({ t: b.t, parts: [b.badDebt], total: b.badDebt, count: b.liquidations, value: b.liquidatedValue }))
}

/** The queue now in words: who waits on which side, the resting order on RISEx, and how full each side's cap is. */
export function queueNow(b: BookState, base: string, now = Date.now() / 1000) {
  const side = b.queueSide > 0 ? 'long' : b.queueSide < 0 ? 'short' : undefined
  const resting = b.restingPrice > 0 && b.waiting > 0
  return {
    waiting: side ? `${trim(b.waiting)} ${base} ${side}` : 'Nobody',
    resting: resting
      ? `${b.queueSide > 0 ? 'Buy' : 'Sell'} ${trim(b.waiting)} ${base} at ${b.restingPrice.toLocaleString('en-US', { maximumFractionDigits: 2 })}${b.restingExpiry > now ? `, expires in ${Math.max(1, Math.round((b.restingExpiry - now) / 60))} min` : ''}`
      : 'None',
    unsettled: b.unsettled,
    longCap: b.maxLongOI > 0 ? b.longOI / b.maxLongOI : undefined,
    shortCap: b.maxShortOI > 0 ? b.shortOI / b.maxShortOI : undefined,
  }
}

const trim = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 4 })
