/**
 * The shareable P&L card (app/src/credit/PnlCard.tsx) for a synthetic-book position: open (from the live P&L box)
 * or finished (from a Closed or Liquidated row in History). Kept free of React so the numbers are tested.
 */
import type { Activity } from '@dojima/book-sdk'
import type { CardModel } from '../pnl/pnlCardDraw'
import { liquidationFrom, replayMargin, type HistoryCtx } from './lifecycle'

const W = 1e18
const n = (v: string | undefined) => (v ? Number(BigInt(v)) / W : 0)
const pctText = (rate: number) => `${Number((rate * 100).toFixed(4))}%`
const byChain = (a: Activity, b: Activity) => a.block - b.block || a.logIndex - b.logIndex
const usd = (x: number) => x.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })
const signed = (x: number) => `${x >= 0 ? '+' : '−'}${usd(Math.abs(x))}`

/** Seconds as "3 h 20 m", "12 m", "40 s". */
export function heldFor(seconds: number) {
  if (!(seconds > 0)) return '—'
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (h >= 48) return `${Math.round(h / 24)} d`
  if (h) return `${h} h ${m} m`
  return m ? `${m} m` : `${Math.round(seconds)} s`
}

type Base = { asset: string; priceDecimals: number; now?: number; /** The book's fee on order size and on profit, as fractions. */ tradeFee: number; winFee: number }

function model(o: Base & { long: boolean; size: number; entry: number; exit: number; heldSeconds: number; margin?: number; gross: number; fees: number; open: boolean; span?: { openBlock: number; endBlock?: number }; lastStat: [string, string]; extraFigures: [string, string, string][]; notes: string[] }): CardModel {
  const now = o.now ?? Date.now() / 1000
  // A trader cannot lose more than the margin behind the position: past that the pool takes it, as bad debt.
  const net = o.margin !== undefined ? Math.max(-o.margin, o.gross - o.fees) : o.gross - o.fees
  const leverage = o.margin && o.margin > 0 ? (o.size * o.entry) / o.margin : undefined
  const returnOnCapital = o.margin && o.margin > 0 ? net / o.margin : undefined
  const start = now - Math.max(o.heldSeconds, 60)
  return {
    asset: o.asset,
    side: o.long ? 'long' : 'short',
    entryPrice: o.entry,
    exitPrice: o.exit,
    held: heldFor(o.heldSeconds),
    priceDecimals: o.priceDecimals,
    closedAt: now,
    series: [
      { time: start, value: o.entry },
      { time: now, value: o.exit },
    ],
    context: [],
    summary: { gross: o.gross, fees: o.fees, builderFee: 0, venueFee: 0, net, returnOnCapital, leverage, ownCapital: o.margin, margin: o.margin },
    variant: {
      unit: '',
      tag: 'TESTNET · SYNTHETIC',
      open: o.open,
      lastStat: o.lastStat,
      span: o.span,
      figures: [
        ['Return on margin', returnOnCapital === undefined ? '—' : `${returnOnCapital >= 0 ? '+' : '−'}${Math.abs(returnOnCapital * 100).toFixed(1)}%`, 'Net P&L divided by the margin behind the position.'],
        ['Net P&L', signed(net), `Gross ${signed(o.gross)} less fees.`],
        ['Gross P&L', signed(o.gross), 'Size times the move from entry, before fees.'],
        ['Size', `${o.size.toLocaleString('en-US', { maximumFractionDigits: 4 })} ${o.asset}`, 'The position.'],
        ['Leverage', leverage === undefined ? '—' : `${leverage.toFixed(1)}×`, 'Entry value divided by the margin.'],
        ['Fees', `$${usd(o.fees)}`, `The ${pctText(o.tradeFee)} fee on order size and the ${pctText(o.winFee)} fee on profit, as the book charges them.`],
        ...o.extraFigures,
      ],
      notes: o.notes,
    },
  }
}

/** An open position, priced at the mark now. Fees are what closing at the mark would cost. */
export function openPositionCard(o: Base & { long: boolean; size: number; entry: number; mark: number; margin: number; liquidation?: number; heldSeconds?: number; openBlock?: number }): CardModel {
  const size = Math.abs(o.size)
  const gross = size * (o.mark - o.entry) * (o.long ? 1 : -1)
  const fees = size * o.mark * o.tradeFee + (gross > 0 ? gross * o.winFee : 0)
  return model({
    ...o,
    size,
    exit: o.mark,
    heldSeconds: o.heldSeconds ?? 0,
    gross,
    fees,
    open: true,
    span: o.openBlock !== undefined ? { openBlock: o.openBlock } : undefined,
    lastStat: ['LIQUIDATION', o.liquidation ? usd(o.liquidation) : 'NONE'],
    extraFigures: [['Liquidation price', o.liquidation ? `$${usd(o.liquidation)}` : 'None at this margin', 'Where the book would liquidate at this margin.']],
    notes: [
      'Open position on the Dojima synthetic book, RISE testnet, with test funds.',
      `P&L is at the book’s mark price now; fees are what closing at the mark would cost (${pctText(o.tradeFee)} of the order’s value, and ${pctText(o.winFee)} of a profit).`,
      'Margin is what the book holds for this trader now. The image is made in this browser and nothing is uploaded.',
    ],
  })
}

/**
 * A finished round trip ending at the closing fill `closeId` (or a liquidation's transaction): entry from the opening
 * fills, exit from the closing fills, P&L and fees from the book's own records, margin replayed at the first opening.
 */
export function closedPositionCard(o: Base & { items: Activity[]; tx: string; liquidated: boolean; complete: boolean }): CardModel | undefined {
  const sorted = [...o.items].sort(byChain)
  const fills = sorted.filter((i) => i.event === 'Filled' && i.fill)
  const closing = fills.filter((i) => i.tx === o.tx)
  if (!closing.length) return undefined
  const last = closing.at(-1)!
  // Walk back from the closing fills to where the position was last flat: those are the opening fills.
  const before = fills.filter((i) => byChain(i, closing[0]) < 0)
  const opening: Activity[] = []
  for (let k = before.length - 1; k >= 0; k--) {
    const f = before[k]
    if (Math.abs(n(f.fill!.newSize)) < 1e-12) break
    opening.unshift(f)
  }
  const grows = opening.filter((f) => {
    const d = n(f.fill!.sizeDelta)
    const after = n(f.fill!.newSize)
    return Math.abs(after) > Math.abs(after - d) + 1e-12
  })
  if (!grows.length) return undefined
  // The window must hold the whole opening: the position was flat just before its first opening fill.
  const first = opening[0]
  if (Math.abs(n(first.fill!.newSize) - n(first.fill!.sizeDelta)) > 1e-12) return undefined
  const long = n(grows[0].fill!.sizeDelta) > 0
  const opened = grows.reduce((s, f) => s + Math.abs(n(f.fill!.sizeDelta)), 0)
  const entry = grows.reduce((s, f) => s + Math.abs(n(f.fill!.sizeDelta)) * n(f.fill!.price), 0) / opened
  const closedSize = closing.reduce((s, f) => s + Math.abs(n(f.fill!.sizeDelta)), 0)
  const exit = closing.reduce((s, f) => s + Math.abs(n(f.fill!.sizeDelta)) * n(f.fill!.price), 0) / closedSize
  const legs = [...opening, ...closing]
  const ctx: HistoryCtx = { tradeFee: o.tradeFee, complete: o.complete }
  const liqEvent = o.liquidated ? sorted.find((i) => i.tx === o.tx && i.event === 'Liquidated') : undefined
  const liq = liqEvent ? liquidationFrom(liqEvent, sorted, ctx) : undefined
  // Bad debt is loss the pool took, not the trader: it comes off the gross.
  const gross = legs.reduce((s, f) => s + n(f.fill!.realizedPnl), 0) + (liq?.badDebt ?? 0)
  const reward = liq?.reward ?? 0
  // Fills record their own fees; a liquidation's fee on order size and its reward are worked out (no event carries the fee).
  const fees = opening.reduce((s, f) => s + n(f.fill!.fee), 0) + (liq ? liq.fee + reward : closing.reduce((s, f) => s + n(f.fill!.fee), 0))
  const margin = replayMargin(sorted, grows[0], ctx)
  return model({
    ...o,
    long,
    size: Math.max(opened, closedSize),
    entry,
    exit,
    heldSeconds: last.block - grows[0].block,
    margin: margin !== undefined && margin > 0 ? margin : undefined,
    gross,
    fees,
    open: false,
    span: { openBlock: grows[0].block, endBlock: last.block },
    lastStat: ['RESULT', o.liquidated ? 'LIQUIDATED' : Math.abs(n(last.fill!.newSize)) < 1e-12 ? 'CLOSED' : 'PART CLOSED'],
    extraFigures: liq
      ? [
          ['Liquidator reward', `$${usd(reward)}`, 'Paid out of the margin to whoever liquidated the position; counted in fees.'],
          ...(liq.badDebt > 0 ? ([['Covered by the pool', `$${usd(liq.badDebt)}`, 'The loss past the margin, taken by the pool as bad debt; not counted against the trader.']] as [string, string, string][]) : []),
        ]
      : [],
    notes: [
      'A finished position on the Dojima synthetic book, RISE testnet, with test funds.',
      'Entry and exit are size-weighted across the fills that built and closed the position. Time held counts about one block a second.',
      o.complete
        ? 'Margin is replayed from the trader’s own book events up to the first opening fill: deposits, withdrawals, each fill’s P&L and fee.'
        : 'Margin is not shown: the history read here does not reach back to the trader’s first deposit.',
      `P&L and fees are the book’s own figures from its Filled events. A liquidation’s fee on order size (${pctText(o.tradeFee)} of the value closed) is worked out as the contract takes it, since no event carries it; the liquidator’s reward counts as a fee, and loss past the margin is the pool’s. The image is made in this browser and nothing is uploaded.`,
    ],
  })
}
