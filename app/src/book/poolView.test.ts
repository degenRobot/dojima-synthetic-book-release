import { describe, expect, it } from 'vitest'
import { parsePoolHistory } from './poolHistory'
import { decimalsFor, exposureOf, poolSeries, seriesChange, ticks } from './poolView'

/** The shape the backend's /book/pool/history serves (backend/indexer/book/history.mjs on its branch). */
const body = {
  market: 'ETH',
  stepSeconds: 300,
  points: [
    { t: 1_700_000_600, block: '11', poolValue: '5100', sharePrice: '1.02', totalShares: '5000', tradersPnl: '-3.5', longOI: '1', shortOI: '0.9', netSize: '0.1', venueSize: '0.1', mark: '1800' },
    { t: 1_700_000_000, block: '10', poolValue: null, sharePrice: null, totalShares: '0', tradersPnl: '0', longOI: '0', shortOI: '0', netSize: '0', venueSize: '0', mark: '1790.5' },
    { t: 1_700_001_200, block: '12', poolValue: '6100', sharePrice: '1.03', totalShares: '5922.33', tradersPnl: '2', longOI: '12.4', shortOI: '3', netSize: '9.4', venueSize: '9.4', mark: '1790' },
  ],
  now: { t: 1_700_001_300, block: '13', poolValue: '6105', sharePrice: '1.0309', totalShares: '5922.33', tradersPnl: '4.25', longOI: '12.4', shortOI: '3', netSize: '9.4', venueSize: '9.1', mark: '1792', unsettled: '-0.3', mirrorGap: '0', venueEquity: '90' },
}

describe('parsePoolHistory', () => {
  it('reads decimal strings as numbers, keeps nulls out, sorts oldest first', () => {
    const h = parsePoolHistory(body)
    expect(h.points.map((p) => p.t)).toEqual([1_700_000_000, 1_700_000_600, 1_700_001_200])
    expect(h.points[0].poolValue).toBeUndefined()
    expect(h.points[1].poolValue).toBe(5100)
    expect(h.now?.unsettled).toBe(-0.3)
  })
  it('refuses a body without points', () => {
    expect(() => parsePoolHistory({ error: 'Not found' })).toThrow()
  })
})

describe('poolSeries and seriesChange', () => {
  it('pool value skips the point before the first deposit; share price shows performance', () => {
    const h = parsePoolHistory(body)
    const value = poolSeries(h.points, 'poolValue')
    expect(value).toEqual([
      { t: 1_700_000_600, v: 5100 },
      { t: 1_700_001_200, v: 6100 },
    ])
    // Pool value jumps with an LP deposit; the share price moves only with the book's results.
    expect(seriesChange(value)!.pct).toBeCloseTo(0.196, 3)
    expect(seriesChange(poolSeries(h.points, 'sharePrice'))!.pct).toBeCloseTo(0.0098, 4)
    expect(seriesChange([{ v: 1 }])).toBeUndefined()
  })
})

describe('exposureOf', () => {
  it('long, short and net in ETH and dollars; the pool’s open P&L is the negative of the traders’', () => {
    const e = exposureOf(parsePoolHistory(body).now!)
    expect(e.long).toEqual({ size: 12.4, value: 12.4 * 1792 })
    expect(e.short.value).toBeCloseTo(3 * 1792)
    expect(e.net.size).toBe(9.4)
    expect(e.venue).toBe(9.1)
    expect(e.gap).toBe(0)
    expect(e.tradersPnl).toBe(4.25)
  })
  it('works out the mirror gap from net and unsettled fills when the indexer does not send it', () => {
    const e = exposureOf({ t: 1, longOI: 2, shortOI: 1, netSize: 1, venueSize: 0.7, unsettled: -0.3 })
    expect(e.gap).toBeCloseTo(0)
    expect(e.tradersPnl).toBeUndefined()
    expect(e.net.value).toBeUndefined()
  })
})

it('ticks are round numbers inside the range', () => {
  expect(ticks(5100, 6100)).toEqual([5250, 5500, 5750, 6000])
  expect(ticks(1, 1)).toEqual([1])
})

describe('decimalsFor: decimals from the data', () => {
  it('a $100 BTC pool moving a few tenths of a cent shows the move and distinct ticks', () => {
    const d = decimalsFor([100.6037, 100.6049, 100.6066], { resolution: 0.001 })
    expect(d).toBe(4)
    const t = ticks(100.6037, 100.6066).map((v) => v.toFixed(d))
    expect(new Set(t).size).toBe(t.length)
  })
  it('a $5,000 ETH pool reads in whole dollars; anything under $1,000 has at least cents', () => {
    expect(decimalsFor([5100, 6100], { resolution: 0.001 })).toBe(0)
    expect(decimalsFor([600, 610])).toBe(2)
  })
  it('the share price shows a 0.1% move', () => {
    const d = decimalsFor([1.0063, 0.9963], { min: 4, resolution: 0.001 })
    expect(d).toBeGreaterThanOrEqual(4)
    expect((1.0).toFixed(d)).not.toBe((1.001).toFixed(d))
  })
})
