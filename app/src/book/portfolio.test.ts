import { describe, expect, it } from 'vitest'
import type { BookState, TraderState } from './book'
import { bookHolding } from './portfolio'

const b = { mark: 2000, poolValue: 5200, totalShares: 5000, maintenance: 0.001 } as BookState
const t = (o: Partial<TraderState> = {}): TraderState => ({ size: 0, entry: 0, collateral: 0, equity: 0, waiting: 0, filled: 0, shares: 0, settledSize: 0, ...o })

describe('bookHolding', () => {
  it('a long at 500×: P&L, leverage and a liquidation price close to mark', () => {
    const h = bookHolding(t({ size: 1, entry: 1990, collateral: 4, equity: 14 }), b)
    expect(h.pnl).toBe(10)
    expect(h.leverage).toBeCloseTo(2000 / 14)
    expect(h.liquidation).toBeCloseTo((1990 - 4) / 0.999)
    expect(h.any).toBe(true)
  })
  it('pool shares: value at the share price and share of the pool', () => {
    const h = bookHolding(t({ shares: 500 }), b)
    expect(h.shareValue).toBeCloseTo(520)
    expect(h.shareOfPool).toBeCloseTo(0.1)
    expect(h.leverage).toBeUndefined()
    expect(h.liquidation).toBeUndefined()
  })
  it('nothing at all reads as empty', () => {
    expect(bookHolding(t(), b).any).toBe(false)
    expect(bookHolding(t({ waiting: -0.2 }), b).any).toBe(true)
  })
})
