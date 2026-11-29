import { describe, expect, it } from 'vitest'
import type { BookState, TraderState } from './book'
import { planOpen } from './book'
import { capacityView, liqLines, openPreview, pctOf } from './meters'

const ETH = { step: 0.001, minOrder: 0.1, base: 'ETH' }

/** The live ETH book on 15 Nov 2026, as the wireframes page uses it. */
const book = (o: Partial<BookState> = {}): BookState => ({
  mark: 1790,
  mid: 1790.05,
  restingExpiry: 0,
  tradeFee: 0.0005,
  queueSide: 0,
  waiting: 0,
  unsettled: 0,
  restingPrice: 0,
  longOI: 0,
  shortOI: 0,
  netSize: 0,
  venueSize: 0,
  poolValue: 5162.82,
  totalShares: 5000,
  totalCollateral: 0,
  maxLongOI: 20,
  maxShortOI: 20,
  maxLeverage: 500,
  maintenance: 0.001,
  winFee: 0.1,
  maxMidMark: 0.01,
  marketSlippage: 0.01,
  poolCover: 0.1,
  opensPaused: false,
  ...o,
})
const trader = (o: Partial<TraderState> = {}): TraderState => ({ size: 0, entry: 0, collateral: 25, equity: 25, waiting: 0, filled: 0, shares: 0, settledSize: 0, ...o })

describe('openPreview', () => {
  it('splits Long 2.5 ETH into 0.8 matched now and 1.7 waiting, with the fee and liquidation of the worked example', () => {
    const p = openPreview(book({ queueSide: -1, waiting: 0.8 }), trader(), true, 2.5, ETH, true)!
    expect(p.match).toBe(0.8)
    expect(p.wait).toBe(1.7)
    expect(p.rests).toBe(true)
    expect(p.other).toBe('shorts')
    // 0.8 × 1,790.05 × 0.05% + 1.7 × 1,790 × 0.05% = 2.24
    expect(p.fee).toBeCloseTo(2.237, 2)
    expect(p.liquidation).toBeCloseTo(1782.73, 0)
    expect(p.refusal).toBeUndefined()
  })
  it('nothing waiting on the other side: all of it waits', () => {
    const p = openPreview(book(), trader(), true, 1, ETH, true)!
    expect(p.match).toBe(0)
    expect(p.wait).toBe(1)
  })
  it('a waiting part under the minimum order waits for a trader rather than resting on RISEx', () => {
    const p = openPreview(book({ queueSide: -1, waiting: 0.15 }), trader(), true, 0.2, ETH, true)!
    expect(p.wait).toBeCloseTo(0.05)
    expect(p.rests).toBe(false)
  })
  it('without a wallet it still splits, leaves out the margin refusal and has no liquidation price', () => {
    const p = openPreview(book({ queueSide: -1, waiting: 0.8 }), undefined, true, 2.5, ETH, false)!
    expect(p.match).toBe(0.8)
    expect(p.refusal).toBeUndefined()
    expect(p.liquidation).toBeUndefined()
  })
  it('keeps other refusals, as the button would say them', () => {
    expect(openPreview(book({ opensPaused: true }), trader(), true, 1, ETH, true)!.refusal).toBe('New positions are paused')
    expect(openPreview(book(), trader({ collateral: 1, equity: 1 }), true, 2.5, ETH, true)!.refusal).toMatch(/Not enough margin/)
  })
  it('no size, no preview', () => {
    expect(openPreview(book(), trader(), true, 0, ETH, true)).toBeUndefined()
    expect(openPreview(book(), trader(), true, Number.NaN, ETH, true)).toBeUndefined()
  })
})

describe('capacityView', () => {
  it('today: the 20 ETH side cap binds before the 28.8 ETH pool cover', () => {
    const c = capacityView(book({ longOI: 12.4, queueSide: -1, waiting: 3 }), ETH)
    expect(c.coverMax).toBeCloseTo(28.84, 1)
    expect(c.coverBinds).toBe(false)
    expect(c.coverTakesOverBelow).toBeCloseTo(3580)
    const [long, short] = c.sides
    expect(long.open).toBe(12.4)
    expect(long.room).toBeCloseTo(7.6)
    expect(long.by).toBe('side cap')
    expect(short.waiting).toBe(3)
    expect(short.room).toBeCloseTo(17)
    // The cover is close enough to the cap that both sit on the scale, as on the wireframes page (0–30).
    expect(c.scale).toBeCloseTo(30.28, 1)
    expect(c.short).toBe(false)
  })
  it('a smaller pool: the cover is tighter and sets the scale', () => {
    const c = capacityView(book({ poolValue: 2000, longOI: 5, shortOI: 1, queueSide: -1, waiting: 9 }), ETH)
    // 2,000 ÷ (1,790 × 10%) = 11.17 ETH per side
    expect(c.coverMax).toBeCloseTo(11.17, 1)
    expect(c.coverBinds).toBe(true)
    expect(c.scale).toBeCloseTo(13.4, 1)
    // A long would match the 9 waiting shorts, which takes the larger side past what the pool backs.
    expect(c.sides[0].by).toBe('pool cover')
    expect(c.sides[0].room).toBeCloseTo(6.17, 2)
  })
  it('a pool short of cover: no new position', () => {
    const c = capacityView(book({ poolValue: 1000, longOI: 8 }), ETH)
    expect(c.short).toBe(true)
    expect(c.sides[0].room).toBe(0)
    expect(c.sides[1].room).toBe(0)
  })
  it('says why there are no bars when opens are paused or the mid is far from mark', () => {
    expect(capacityView(book({ opensPaused: true }), ETH).halted).toMatch(/paused/)
    expect(capacityView(book({ mid: 1900 }), ETH).halted).toMatch(/too far from mark/)
    expect(capacityView(book(), ETH).halted).toBeUndefined()
  })
  it('pctOf clamps to the bar', () => {
    expect(pctOf(12, 24)).toBe(50)
    expect(pctOf(40, 24)).toBe(100)
    expect(pctOf(Number.POSITIVE_INFINITY, 24)).toBe(0)
  })
})

describe('liqLines on the chart', () => {
  it('a refused order (short typed against a long) draws no preview and keeps the position’s line', () => {
    const b = book({ mark: 3000, mid: 3000 })
    const t = trader({ size: 1, entry: 3000, collateral: 20, equity: 20 })
    const plan = planOpen(b, t, false, 0.5, ETH)
    expect(plan.refusal).toMatch(/Close your long first/)
    expect(liqLines(2985, plan)).toEqual([{ price: 2985, label: 'Liq', tone: 'liq' }])
  })
  it('an accepted order adds its preview line beside the position’s', () => {
    const b = book({ mark: 3000, mid: 3000 })
    const t = trader({ size: 0.1, entry: 3000, collateral: 20, equity: 20 })
    const plan = planOpen(b, t, true, 0.1, ETH)
    expect(plan.refusal).toBeUndefined()
    const lines = liqLines(2800, plan)
    expect(lines[0]).toEqual({ price: 2800, label: 'Liq', tone: 'liq' })
    expect(lines[1].label).toBe('Liq (preview)')
  })
  it('no position, no accepted order: nothing', () => {
    expect(liqLines(undefined, undefined)).toEqual([])
  })
})

it('the preview says "none at this margin" only when the margin is known', () => {
  const big = trader({ collateral: 1e6, equity: 1e6 })
  expect(openPreview(book(), big, true, 0.1, ETH, true)!.hasMargin).toBe(true)
  expect(openPreview(book(), undefined, true, 0.1, ETH, false)!.hasMargin).toBe(false)
})
