/**
 * An order's life on the synthetic book, from the trader's own book events (`Queued`, `Filled`, `QueueCancelled`,
 * `Liquidated`, margin moves). Kept free of React so the rules are tested against real indexer data.
 *
 * State names are the ones in docs/design/trade-wireframes.html, used the same way on the button, pill, stepper
 * and History rows.
 */
import type { Activity } from '@dojima/book-sdk'

export const STATE = {
  matched: 'Matched',
  waiting: 'Waiting for a trader',
  resting: 'Resting on RISEx',
  partly: 'Partly filled',
  settling: 'Settling',
  open: 'Open',
  closing: 'Closing',
  closed: 'Closed',
  liquidated: 'Liquidated',
  cancelled: 'Cancelled',
} as const
export type StateName = (typeof STATE)[keyof typeof STATE]

const W = 1e18
const n = (v: string | undefined) => (v ? Number(BigInt(v)) / W : 0)
const usd6 = (v: string | undefined) => (v ? Number(v.replace(/,/g, '')) : 0)
const byChain = (a: Activity, b: Activity) => a.block - b.block || a.logIndex - b.logIndex
const mineOf = (items: Activity[], trader: string) => {
  const me = trader.toLowerCase()
  return items.filter((i) => i.experiment === 'syntheticBook' && i.account?.toLowerCase() === me).sort(byChain)
}

/**
 * What the reads behind the history know. `complete` is true only when the items run back to the trader's first
 * event (the indexer answered with fewer than its limit); a window of recent logs is never complete.
 */
export type HistoryCtx = {
  /** The book's fee on order size, as a fraction (0.0005); the liquidation's fee is worked out from it. */
  tradeFee: number
  complete: boolean
  /** The trader's position now, used when the window has no fill to read the starting position from. */
  position?: number
}

export type Liquidation = {
  id: string
  block: number
  tx: string
  /** The position's side before it was liquidated. */
  long: boolean
  /** Closed in this liquidation (base units, positive). */
  size: number
  /** Average fill price of the closing fills in the same transaction; undefined when they are not in the window. */
  price?: number
  /** Realized P&L of those fills (USDC, usually negative). */
  pnl: number
  /**
   * The fee on order size the book takes after the reward: closed value × fee rate, capped at what is left. No event
   * carries it (`_liquidate` in SyntheticQueueBookCore.sol), so it is worked out the way the contract does.
   */
  fee: number
  /** Paid to the liquidator out of the margin (USDC), from the event. */
  reward: number
  /** The part of the loss the margin could not cover, taken by the pool (`BadDebt`). */
  badDebt: number
  /** What the trader's margin paid: the loss less bad debt, plus the reward and the fee. Never more than the margin. */
  lost: number
  /** Margin just before and just after, when the history is complete enough to replay it. */
  marginBefore?: number
  marginAfter?: number
  /** What was left went to the front of the queue rather than to RISEx at market (`liquidateToQueue`). */
  queued: boolean
  /** Position left after the liquidation (signed); non-zero when only part closed. */
  sizeAfter?: number
}

export type HistoryRow = {
  id: string
  block: number
  tx: string
  state: StateName | 'Margin in' | 'Margin out' | 'Liquidation queued'
  text: string
  pnl?: number
  fee?: number
  liquidation?: Liquidation
}

/** The decimals to show sizes with, from the book's step. */
export type Fmt = { size: (n: number) => string; price: (n: number) => string; minOrder: number }

/** The trader's position just before the first item: read off the first fill (size after less its delta). */
export function startingPosition(mine: Activity[], position = 0) {
  const first = mine.find((i) => i.event === 'Filled' && i.fill)
  return first ? n(first.fill!.newSize) - n(first.fill!.sizeDelta) : position
}

/**
 * Margin replayed from the trader's events up to (not including) `stop`, as the contract moves it: deposits in,
 * withdrawals out, each fill's P&L less its fee with the pool covering anything below zero, and on a liquidation
 * the reward then the fee on order size, each capped at what is left. Undefined when the history is not complete.
 */
export function replayMargin(items: Activity[], stop: { block: number; logIndex: number } | undefined, ctx: HistoryCtx): number | undefined {
  if (!ctx.complete) return undefined
  let m = 0
  const quote = new Map<string, number>()
  for (const i of items) {
    if (stop && byChain(i, stop as Activity) >= 0) break
    if (i.event === 'MarginDeposited') m += usd6(i.amount)
    else if (i.event === 'MarginWithdrawn') m -= usd6(i.amount)
    else if (i.event === 'Filled' && i.fill) {
      m = Math.max(0, m + n(i.fill.realizedPnl) - n(i.fill.fee))
      quote.set(i.tx, (quote.get(i.tx) ?? 0) + Math.abs(n(i.fill.sizeDelta)) * n(i.fill.price))
    } else if (i.event === 'Liquidated') {
      m = Math.max(0, m - Math.min(usd6(i.amount), m))
      m -= Math.min((quote.get(i.tx) ?? 0) * ctx.tradeFee, m)
    }
  }
  return Math.max(0, m)
}

/**
 * One row per thing that happened to the trader, newest first. Fills in the transaction of a liquidation fold into
 * its Liquidated row; a queued close a liquidator placed reads "Liquidation queued", never as the trader's Closing.
 * The running position starts from the first fill in the window, so a window that opens mid-position still reads a
 * close as a close.
 */
export function buildHistory(items: Activity[], trader: string, f: Fmt, ctx: HistoryCtx = { tradeFee: 0, complete: true }): HistoryRow[] {
  const mine = mineOf(items, trader)
  const liqTx = new Set(mine.filter((i) => i.event === 'Liquidated' || i.event === 'LiquidationQueued').map((i) => i.tx))
  const rows: HistoryRow[] = []
  let pos = startingPosition(mine, ctx.position)
  for (const i of mine) {
    const base = { id: i.id, block: i.block, tx: i.tx }
    if (i.event === 'Filled' && i.fill) {
      const delta = n(i.fill.sizeDelta)
      const after = n(i.fill.newSize)
      const before = after - delta
      pos = after
      if (liqTx.has(i.tx)) continue
      const price = n(i.fill.price)
      const pnl = n(i.fill.realizedPnl)
      const fee = n(i.fill.fee)
      const opening = Math.abs(after) > Math.abs(before) + 1e-12
      const how = i.fill.source === 'queue' ? 'with a waiting trader' : i.fill.source === 'resting' ? 'on RISEx, settled' : 'at market on RISEx'
      if (opening)
        rows.push({ ...base, state: i.fill.source === 'queue' ? STATE.matched : STATE.open, text: `${after > 0 ? 'Long' : 'Short'} ${f.size(delta)} at ${f.price(price)} ${how} · position ${f.size(after)}`, fee })
      else
        rows.push({
          ...base,
          state: Math.abs(after) < 1e-12 ? STATE.closed : STATE.partly,
          text: `${Math.abs(after) < 1e-12 ? 'Closed' : 'Closed part:'} ${f.size(delta)} at ${f.price(price)} ${how}${Math.abs(after) < 1e-12 ? '' : ` · ${f.size(after)} still open`}`,
          pnl,
          fee,
        })
      continue
    }
    if (i.event === 'Queued') {
      const size = sizeFromLabel(i.label)
      if (liqTx.has(i.tx)) continue
      const closing = pos !== 0 && Math.sign(pos) !== Math.sign(signFromLabel(i.label))
      const rests = size >= f.minOrder - 1e-9
      rows.push({ ...base, state: closing ? STATE.closing : rests ? STATE.resting : STATE.waiting, text: `${closing ? 'Close' : signFromLabel(i.label) > 0 ? 'Long' : 'Short'} ${f.size(size)} waits in the queue${rests ? ', resting on RISEx at the mid' : ' for a trader (under the RISEx minimum)'}` })
      continue
    }
    if (i.event === 'QueueCancelled') {
      rows.push({ ...base, state: STATE.cancelled, text: `Cancelled ${f.size(sizeFromLabel(i.label))} still waiting; the margin held for it is free again` })
      continue
    }
    if (i.event === 'LiquidationQueued') {
      rows.push({ ...base, state: 'Liquidation queued', text: `A liquidator put ${f.size(sizeFromLabel(i.label))} of your position at the front of the queue to close` })
      continue
    }
    if (i.event === 'Liquidated') {
      const liq = liquidationFrom(i, mine, ctx)
      pos = liq.sizeAfter ?? 0
      rows.push({
        ...base,
        state: STATE.liquidated,
        text: `${liq.long ? 'Long' : 'Short'} ${f.size(liq.size)} liquidated${liq.price ? ` at ${f.price(liq.price)}` : ''}${liq.reward > 0 ? ` · liquidator reward ${liq.reward.toFixed(2)}` : ''}`,
        pnl: liq.pnl,
        fee: liq.fee,
        liquidation: liq,
      })
      continue
    }
    if (i.event === 'MarginDeposited' || i.event === 'MarginWithdrawn') {
      const amt = usd6(i.amount)
      rows.push({ ...base, state: i.event === 'MarginDeposited' ? 'Margin in' : 'Margin out', text: `${amt.toLocaleString('en-US', { maximumFractionDigits: 2 })} USDC` })
    }
  }
  return rows.reverse()
}

/**
 * A Liquidated event joined with the closing fills in its transaction, its costs worked out as `_liquidate` takes
 * them: the realised loss (the pool covers what the margin cannot, as bad debt), then the reward, then the fee on
 * order size (closed value × fee rate), each capped at the margin left.
 */
export function liquidationFrom(e: Activity, mineSorted: Activity[], ctx: HistoryCtx): Liquidation {
  const sameTx = mineSorted.filter((i) => i.tx === e.tx)
  const fills = sameTx.filter((i) => i.event === 'Filled' && i.fill)
  const closed = fills.reduce((s, i) => s + Math.abs(n(i.fill!.sizeDelta)), 0)
  const quote = fills.reduce((s, i) => s + Math.abs(n(i.fill!.sizeDelta)) * n(i.fill!.price), 0)
  const last = fills.at(-1)
  const firstDelta = fills[0] ? n(fills[0].fill!.sizeDelta) : 0
  const pnl = fills.reduce((s, i) => s + n(i.fill!.realizedPnl), 0)
  const fillFees = fills.reduce((s, i) => s + n(i.fill!.fee), 0)
  const reward = usd6(e.amount)
  const badDebt = sameTx.filter((i) => i.event === 'BadDebt').reduce((s, i) => s + usd6(i.amount), 0)
  const firstOfTx = sameTx[0] ?? e
  const before = replayMargin(mineSorted, firstOfTx, ctx)
  let fee: number
  let lost: number
  let after: number | undefined
  if (before !== undefined) {
    let m = Math.max(0, before + pnl - fillFees)
    m -= Math.min(reward, m)
    fee = Math.min(quote * ctx.tradeFee, m)
    after = m - fee
    lost = before - after
  } else {
    // Without the margin before: the loss the margin bore, then the reward and the fee (nothing left after bad debt).
    const left = badDebt > 0 ? 0 : Infinity
    fee = Math.min(quote * ctx.tradeFee, left)
    lost = Math.max(0, -pnl - badDebt) + fillFees + reward + fee
  }
  return {
    id: e.id,
    block: e.block,
    tx: e.tx,
    // Closing a long sells: the fills' delta is negative.
    long: fills.length ? firstDelta < 0 : signFromLabel(e.label) > 0,
    size: closed || sizeFromLabel(e.label),
    price: closed > 0 ? quote / closed : undefined,
    pnl,
    fee: fillFees + fee,
    reward,
    badDebt,
    lost,
    marginBefore: before,
    marginAfter: after,
    queued: sameTx.some((i) => i.event === 'LiquidationQueued'),
    sizeAfter: last ? n(last.fill!.newSize) : undefined,
  }
}

/** The trader's most recent liquidation in the items, if any. */
export function lastLiquidation(items: Activity[], trader: string, ctx: HistoryCtx = { tradeFee: 0, complete: true }): Liquidation | undefined {
  const mine = mineOf(items, trader)
  const e = mine.filter((i) => i.event === 'Liquidated').at(-1)
  return e ? liquidationFrom(e, mine, ctx) : undefined
}

/** "Queued to sell 0.282 ETH" → 0.282; the decoder writes sizes as plain decimals with a unit. */
function sizeFromLabel(label: string) {
  const m = label.match(/(\d[\d,]*\.?\d*)\s+[A-Z]{2,}/)
  return m ? Number(m[1].replace(/,/g, '')) : 0
}
function signFromLabel(label: string) {
  return /\b(buy|Long)\b/.test(label) ? 1 : /\b(sell|Short)\b/.test(label) ? -1 : 0
}

export type OrderSteps = {
  /** "Close 1.0 ETH" when the waiting order reduces the position. */
  title: string
  state: StateName | 'Liquidation queued'
  /** Total of the order: matched at once plus queued. */
  total: number
  matched: number
  queued: number
  rests: boolean
  /** Of the queued part, filled on RISEx so far (settled or not). */
  filled: number
  /** Filled on RISEx but not yet settled by a keeper. */
  unsettled: number
  byLiquidator: boolean
}

/**
 * The live order's steps (Matched → On RISEx → Filling → Settled). `waiting` and `unsettled` come from the book now;
 * the matched part and the queued size from the order's own transaction in history, when it is in the window.
 */
export function orderSteps(opts: { waiting: number; unsettled: number; position: number; minOrder: number; items: Activity[]; trader: string; fmt: (n: number) => string }): OrderSteps {
  const { waiting, unsettled, position, minOrder, items, trader, fmt } = opts
  const me = trader.toLowerCase()
  const mine = items.filter((i) => i.experiment === 'syntheticBook' && i.account?.toLowerCase() === me).sort(byChain)
  const q = mine.filter((i) => i.event === 'Queued').at(-1)
  const sameTx = q ? mine.filter((i) => i.tx === q.tx) : []
  const matched = sameTx.filter((i) => i.event === 'Filled' && i.fill?.source === 'queue').reduce((s, i) => s + Math.abs(n(i.fill!.sizeDelta)), 0)
  const byLiquidator = sameTx.some((i) => i.event === 'LiquidationQueued')
  const left = Math.abs(waiting)
  const unsettledAbs = Math.abs(unsettled)
  // The queued size from history only if it still explains what waits now; otherwise what the book shows.
  const fromHistory = q ? sizeFromLabel(q.label) : 0
  const queued = fromHistory >= left + unsettledAbs - 1e-9 ? fromHistory : left + unsettledAbs
  const filled = Math.max(0, queued - left)
  const rests = queued >= minOrder - 1e-9
  const closing = position !== 0 && Math.sign(position) !== Math.sign(waiting)
  const state: OrderSteps['state'] = byLiquidator
    ? 'Liquidation queued'
    : unsettledAbs > 1e-12
      ? STATE.settling
      : filled > 1e-12
        ? STATE.partly
        : closing
          ? STATE.closing
          : rests
            ? STATE.resting
            : STATE.waiting
  const total = (closing ? 0 : matched) + queued
  return {
    title: byLiquidator ? `Liquidation close ${fmt(queued)}` : closing ? `Close ${fmt(queued)}` : `${waiting > 0 ? 'Long' : 'Short'} ${fmt(total)}`,
    state,
    total,
    matched: closing ? 0 : matched,
    queued,
    rests,
    filled,
    unsettled: unsettledAbs,
    byLiquidator,
  }
}

/** Blocks to a rough "12 min ago" (RISE testnet makes a block about every second). */
export function blocksAgo(block: number, head: number | undefined) {
  if (!head || head < block) return undefined
  const s = head - block
  if (s < 90) return `${s} s ago`
  if (s < 5400) return `${Math.round(s / 60)} min ago`
  if (s < 172800) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} d ago`
}
