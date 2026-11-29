import { describe, expect, it } from 'vitest'
import { chartRange, depositFor, netPnlAt, placeLines, sizeFor, targetPrice } from './focusMath'

// The live ETH book on 16 November: 0.05% on order size, 10% of profit.
const f = 0.0005
const w = 0.1

describe('focus mode numbers', () => {
  it('counts P&L after both fees, like the P&L card', () => {
    // Long 1 ETH from 1,800 to 1,805: +5 gross, −0.9025 size fee, −0.5 profit fee.
    expect(netPnlAt(1, 1800, 1805, f, w)).toBeCloseTo(5 - 1805 * f - 0.5, 9)
    // A loss pays no profit fee.
    expect(netPnlAt(1, 1800, 1795, f, w)).toBeCloseTo(-5 - 1795 * f, 9)
    // Short 1 ETH from 1,800 to 1,790: +10 gross.
    expect(netPnlAt(-1, 1800, 1790, f, w)).toBeCloseTo(10 - 1790 * f - 1, 9)
  })

  it('puts the +100% line where closing returns the whole margin after fees', () => {
    const long = targetPrice(1, 1800, 5, f, w)!
    expect(netPnlAt(1, 1800, long, f, w)).toBeCloseTo(5, 9)
    expect(long).toBeGreaterThan(1805)
    const short = targetPrice(-1, 1800, 5, f, w)!
    expect(netPnlAt(-1, 1800, short, f, w)).toBeCloseTo(5, 9)
    expect(short).toBeLessThan(1795)
    // Twice the margin, and no position.
    expect(netPnlAt(0.5, 1800, targetPrice(0.5, 1800, 5, f, w, 2)!, f, w)).toBeCloseTo(10, 9)
    expect(targetPrice(0, 1800, 5, f, w)).toBeUndefined()
  })

  it('sizes the compact ticket in whole steps, and refuses under the minimum order', () => {
    // $5 at 300× at 1,800 is 0.8333 ETH, floored to 0.833.
    expect(sizeFor(5, 300, 1800, 0.001, 0.1)).toBe(0.833)
    expect(sizeFor(1, 50, 1800, 0.001, 0.1)).toBeUndefined()
    expect(sizeFor(25, 0, 1800, 0.001, 0.1)).toBeUndefined()
  })

  it('deposits only what the free margin lacks, rounded up to the cent', () => {
    expect(depositFor(5, 1.234)).toBe(3.77)
    expect(depositFor(5, 9)).toBe(0)
  })

  it('keeps nearby lines in view and pins far ones to the edges', () => {
    const lines = [
      { key: 'entry', price: 1800, label: 'Entry', tone: 'entry' as const },
      { key: 'liq', price: 1796.7, label: 'Liquidation', tone: 'liq' as const },
      { key: 'target', price: 1900, label: '+100%', tone: 'target' as const },
    ]
    const r = chartRange([1801, 1802, 1799.5], lines, 1801)
    expect(r.lo).toBeLessThan(1796.7)
    expect(r.hi).toBeLessThan(1900)
    const placed = placeLines(lines, r.lo, r.hi)
    expect(placed.map((l) => l.pinned)).toEqual([undefined, undefined, 'top'])
  })

  it('never draws a range narrower than 0.1% of the mark, so a few cents of noise look small', () => {
    const r = chartRange([1808.24, 1808.51, 1808.3], [], 1808.4)
    expect(r.hi - r.lo).toBeGreaterThanOrEqual(1808.4 * 0.001)
    expect(r.lo).toBeLessThan(1808.24)
    expect(r.hi).toBeGreaterThan(1808.51)
    // A wide range is left as it is, apart from the padding.
    const w = chartRange([1790, 1810], [], 1800)
    expect(w.hi - w.lo).toBeCloseTo(20 * 1.24, 9)
  })
})
