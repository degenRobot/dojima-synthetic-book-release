import { describe, expect, it } from 'vitest'
import type { BookState } from './book'
import { parsePoolFlows } from './poolFlows'
import { exposureSeries, feeBars, houseTotals, liquidationBars, mergeBuckets, poolMoveFor, queueNow, unhedgedSize } from './houseView'

const book = (over: Partial<BookState>): BookState =>
  ({
    mark: 2000,
    queueSide: 0,
    waiting: 0,
    unsettled: 0,
    restingPrice: 0,
    restingExpiry: 0,
    longOI: 0,
    shortOI: 0,
    netSize: 0,
    venueSize: 0,
    poolValue: 0,
    totalShares: 0,
    totalCollateral: 0,
    maxLongOI: 0,
    maxShortOI: 0,
    maxLeverage: 20,
    maintenance: 0.05,
    winFee: 0.1,
    maxMidMark: 0.01,
    marketSlippage: 0.01,
    poolCover: 1,
    opensPaused: false,
    tradeFee: 0.0005,
    ...over,
  }) as BookState

describe('the Liquidity page’s figures', () => {
  it('adds both books for the header strip, in dollars at each mark', () => {
    const t = houseTotals([
      { book: book({ poolValue: 600, longOI: 2, shortOI: 1, netSize: 1, mark: 2000 }), last: { t: 1, tradersPnl: 12 }, totals: { ...zero, tradeFees: 1, winFees: 2, volume: 9000 } },
      { book: book({ poolValue: 400, longOI: 0.01, shortOI: 0.03, netSize: -0.02, mark: 100_000 }), last: { t: 1, tradersPnl: -5 }, totals: { ...zero, tradeFees: 0.5, volume: 4000 } },
    ])
    expect(t.funds).toBe(1000)
    expect(t.oi).toBeCloseTo(6000 + 4000, 6)
    expect(t.net).toBeCloseTo(2000 - 2000, 6)
    expect(t.tradersPnl).toBeCloseTo(12 - 5, 6)
    expect(t.fees).toBeCloseTo(3.5, 6)
    expect(t.volume).toBe(13000)
  })

  it('leaves fees and volume out until every book publishes its flows', () => {
    const t = houseTotals([{ book: book({ poolValue: 1 }), totals: { ...zero, tradeFees: 1 } }, { book: book({ poolValue: 1 }) }])
    expect(t.fees).toBeUndefined()
    expect(t.volume).toBeUndefined()
    expect(t.tradersPnl).toBeUndefined()
  })

  it('draws shorts below zero and derives net when the point lacks it', () => {
    const s = exposureSeries([
      { t: 1, longOI: 3, shortOI: 1, venueSize: 2 },
      { t: 2, longOI: 1, shortOI: 2, netSize: -1 },
    ])
    expect(s.short.map((p) => p.v)).toEqual([-1, -2])
    expect(s.net.map((p) => p.v)).toEqual([2, -1])
    expect(s.venue).toHaveLength(1)
  })

  it('moves the pool only by the unhedged gap: a hedged net leaves it where it was', () => {
    // Live ETH on 15 November: net −0.39, RISEx −0.39, gap 0. The old figure (−net × mark × 1%) said ±$7.13; it is $0.
    const hedged = unhedgedSize({ venueSize: -0.39, netSize: -0.39, unsettled: 0 })
    expect(hedged).toBeCloseTo(0, 12)
    expect(poolMoveFor(hedged, 1828, 0.01)).toBeCloseTo(0, 9)
    // RISEx holds 0.1 ETH less long than traders' net 2: the pool is short 0.1 ETH, so a 1% rise at $2,000 costs it $2.
    expect(poolMoveFor(unhedgedSize({ venueSize: 1.9, netSize: 2, unsettled: 0 }), 2000, 0.01)).toBeCloseTo(-2, 9)
    // Fills not yet settled are traders' too; the indexer's mirror gap wins when it has one.
    expect(unhedgedSize({ venueSize: 2, netSize: 1.5, unsettled: 0.5 })).toBeCloseTo(0, 12)
    expect(unhedgedSize({ venueSize: 9, netSize: 1, mirrorGap: 0.25 })).toBe(0.25)
  })

  it('draws bad debt by itself, with the value closed beside it, and merges buckets to at most 120 bars', () => {
    const bars = liquidationBars([{ ...bucket(1), liquidations: 1, liquidatedValue: 72_995, badDebt: 69.57 }])
    expect(bars[0]).toEqual({ t: 1, parts: [69.57], total: 69.57, count: 1, value: 72_995 })
    const many = Array.from({ length: 404 }, (_, i) => ({ ...bucket(i + 1), volume: 1, fills: 1 }))
    const merged = mergeBuckets(many)
    expect(merged.length).toBeLessThanOrEqual(120)
    expect(merged[0].t).toBe(1)
    expect(merged.reduce((s, b) => s + b.volume, 0)).toBe(404)
    expect(mergeBuckets(many.slice(0, 50))).toHaveLength(50)
  })

  it('parses flows, sums totals when missing, and sorts recent rows newest first with sim tags', () => {
    const f = parsePoolFlows({
      market: 'ETH',
      stepSeconds: 3600,
      buckets: [
        { t: 7200, volume: '100', tradeFees: '0.05', winFees: '1', liquidations: 1, liquidatedValue: '30', badDebt: '0.5' },
        { t: 3600, volume: '50', tradeFees: '0.025' },
      ],
      recent: { liquidations: [{ t: 10, side: 'long', size: '0.1', simulated: true }, { t: 20, side: -1 }], closes: [] },
    })
    expect(f.buckets.map((b) => b.t)).toEqual([3600, 7200])
    expect(f.totals.volume).toBe(150)
    expect(f.totals.tradeFees).toBeCloseTo(0.075, 9)
    expect(f.recent.liquidations.map((r) => [r.t, r.side, r.simulated])).toEqual([
      [20, -1, false],
      [10, 1, true],
    ])
    expect(feeBars(f.buckets)[1]).toEqual({ t: 7200, parts: [0.05, 1], total: 1.05 })
    expect(liquidationBars(f.buckets)[1]).toMatchObject({ parts: [0.5], count: 1, value: 30 })
  })

  it('says who waits and what rests on RISEx', () => {
    const q = queueNow(book({ queueSide: 1, waiting: 0.5, restingPrice: 1999.5, restingExpiry: 1000 + 600, longOI: 5, maxLongOI: 10 }), 'ETH', 1000)
    expect(q.waiting).toBe('0.5 ETH long')
    expect(q.resting).toBe('Buy 0.5 ETH at 1,999.5, expires in 10 min')
    expect(q.longCap).toBe(0.5)
    expect(queueNow(book({}), 'ETH').waiting).toBe('Nobody')
  })
})

const zero = { volume: 0, fills: 0, opens: 0, closes: 0, tradeFees: 0, winFees: 0, liquidations: 0, liquidatedValue: 0, badDebt: 0, liquidatorRewards: 0, lpAdded: 0, lpRemoved: 0 }
const bucket = (t: number) => ({ t, ...zero })
