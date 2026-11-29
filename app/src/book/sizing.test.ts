import { describe, expect, it } from 'vitest'
import { capNote, effectiveLeverage, fmtCap, positionLeverage, positionValue, spreadNote, tradeFeeLine, FAUCET_USDC, RISEX_UNREAD, bindingLimit, creditMaxSize, fillGap, liqDistance, liqWarning, sideBlock, fmtLeverage, leverageAfter, fundingPlan, maxByMargin, percentOfMax, sizeAtPercent, stepsIn, usdcUnits } from './sizing'

const ETH = { step: 0.001, minOrder: 0.1 }
const BTC = { step: 0.0001, minOrder: 0.0001 }

describe('sizeAtPercent', () => {
  it('gives whole steps of the maximum', () => {
    expect(sizeAtPercent(50, 1.2345, ETH)).toBe('0.617')
    expect(sizeAtPercent(100, 1.2345, ETH)).toBe('1.234')
    expect(sizeAtPercent(25, 0.01, BTC)).toBe('0.0025')
  })
  it('never goes below the minimum order', () => {
    expect(sizeAtPercent(1, 1, ETH)).toBe('0.1')
  })
  it('is empty at zero or when the minimum does not fit', () => {
    expect(sizeAtPercent(0, 1, ETH)).toBe('')
    expect(sizeAtPercent(100, 0.05, ETH)).toBe('')
  })
  it('does not lose a step to float noise', () => {
    expect(stepsIn(0.3, 0.1)).toBe(3)
    expect(sizeAtPercent(100, 0.3, { step: 0.1, minOrder: 0.1 })).toBe('0.3')
  })
})

describe('percentOfMax', () => {
  it('follows a typed size, clamped to 0–100', () => {
    expect(percentOfMax('0.5', 2)).toBe(25)
    expect(percentOfMax('5', 2)).toBe(100)
    expect(percentOfMax('', 2)).toBe(0)
    expect(percentOfMax('1', 0)).toBe(0)
  })
})

describe('maximum size', () => {
  it('margin × leverage ÷ price, less the open position', () => {
    expect(maxByMargin(100, 10, 2000)).toBe(0.5)
    expect(maxByMargin(100, 10, 2000, 0.2)).toBeCloseTo(0.3)
    expect(maxByMargin(100, 10, 2000, 1)).toBe(0)
    expect(maxByMargin(0, 10, 2000)).toBe(0)
  })
  it('credit: the tighter of the policy (eligible × multiplier − gross) and RISEx (free × max leverage)', () => {
    // policy 100 × 3 − 50 = 250 notional; venue 200 × 50 = 10,000: policy wins.
    expect(creditMaxSize({ eligible: 100, gross: 50, free: 200 }, 30_000, 50, 2500)).toBe(0.1)
    // venue tighter: free 2 × 50 = 100 notional.
    expect(creditMaxSize({ eligible: 100, gross: 0, free: 2 }, 30_000, 50, 1000)).toBe(0.1)
    expect(creditMaxSize({ eligible: 10, gross: 40, free: 50 }, 30_000, 50, 1000)).toBe(0)
  })
})

describe('fundingPlan', () => {
  const usdc = (n: number) => BigInt(n * 1e6)
  it('uses the wallet first', () => {
    expect(fundingPlan(usdc(50), usdc(80), 0n)).toEqual({ claim: false, withdraw: 0n })
  })
  it('then moves only the shortfall from the RISEx balance', () => {
    expect(fundingPlan(usdc(100), usdc(30), usdc(500))).toEqual({ claim: false, withdraw: usdc(70) })
  })
  it('claims from the faucet when the RISEx balance is short too', () => {
    expect(fundingPlan(usdc(100), 0n, 0n)).toEqual({ claim: true, withdraw: usdc(100) })
    expect(fundingPlan(usdc(1_000), 0n, usdc(10))).toEqual({ claim: true, withdraw: usdc(1_000) })
  })
  it('refuses what even the faucet cannot cover, and drops the faucet once it was used', () => {
    expect(fundingPlan(usdc(2_000), 0n, 0n)).toMatch(/At most 1,000 USDC/)
    expect(fundingPlan(usdc(100), 0n, usdc(20), true)).toMatch(/At most 20 USDC: wallet, RISEx balance$/)
    expect(FAUCET_USDC).toBe(usdc(1_000))
  })
  it('rounds RISEx free collateral down to whole micro-USDC', () => {
    expect(usdcUnits(12.3456789)).toBe(12_345_678n)
    expect(usdcUnits(undefined)).toBe(0n)
    expect(usdcUnits(-1)).toBe(0n)
  })
})

describe('leverage readout', () => {
  it('counts what is open plus the order, over equity', () => {
    expect(leverageAfter(0.5, 2000, 100)).toBe(10)
    expect(leverageAfter(0.25, 2000, 100, 500)).toBe(10)
    expect(leverageAfter(1, 2000, 0)).toBeUndefined()
  })
  it('reads as 7.5× under ten and whole above', () => {
    expect(fmtLeverage(7.4999)).toBe('7.5×')
    expect(fmtLeverage(19.6)).toBe('20×')
    expect(fmtLeverage(undefined)).toBe('—')
  })
})

describe('unknown RISEx balance', () => {
  const usdc = (n: number) => BigInt(n * 1e6)
  it('never plans a faucet claim off a failed read', () => {
    expect(fundingPlan(usdc(100), 0n, undefined)).toBe(RISEX_UNREAD)
    expect(fundingPlan(usdc(100), usdc(30), undefined)).toBe(RISEX_UNREAD)
  })
  it('still deposits from the wallet alone', () => {
    expect(fundingPlan(usdc(50), usdc(80), undefined)).toEqual({ claim: false, withdraw: 0n })
  })
})

describe('sideBlock', () => {
  it('blocks the opposite side of an open position', () => {
    expect(sideBlock(0.2, false)).toMatch(/^Close your long first/)
    expect(sideBlock(-0.2, true)).toMatch(/^Close your short first/)
  })
  it('allows adding to the position or opening flat', () => {
    expect(sideBlock(0.2, true)).toBeUndefined()
    expect(sideBlock(0, false)).toBeUndefined()
  })
})

describe('bindingLimit and liqDistance', () => {
  it('names the limit that binds', () => {
    expect(bindingLimit([[3, 'margin'], [1.6, 'long cap'], [Infinity, 'pool']])).toEqual({ max: 1.6, by: 'long cap' })
    expect(bindingLimit([[0.5, 'margin'], [0.5, 'cap']])).toEqual({ max: 0.5, by: 'margin' })
    expect(bindingLimit([])).toEqual({ max: 0 })
  })
  it('shows how close liquidation is, which matters at 500×', () => {
    expect(liqDistance(1998, 2000)).toBe('0.10%')
    expect(liqDistance(1800, 2000)).toBe('10.0%')
    expect(liqDistance(undefined, 2000)).toBeUndefined()
  })
})

describe('margin after a fill at mid', () => {
  it('a long matched above mark opens less: 500×, 10 USDC, mark 2000, mid 2001', () => {
    // Without the gap: 10 × 500 / 2000 = 2.5. With it: 10 / (2000/500 + 1) = 2.
    expect(maxByMargin(10, 500, 2000)).toBe(2.5)
    expect(maxByMargin(10, 500, 2000, 0, fillGap(true, 2001, 2000))).toBe(2)
  })
  it('the gap counts only against the side it hurts', () => {
    expect(fillGap(true, 2001, 2000)).toBe(1)
    expect(fillGap(false, 2001, 2000)).toBe(0)
    expect(fillGap(false, 1999, 2000)).toBe(1)
    expect(fillGap(true, undefined, 2000)).toBe(0)
  })
})

describe('liqWarning', () => {
  it('says how close liquidation is above 50×', () => {
    expect(liqWarning(1998, 2000, 500)).toBe('Mark is $2 (0.10%) from liquidation. At 500× a normal few-minute move can liquidate this position.')
  })
  it('stays quiet at moderate leverage or without a liquidation price', () => {
    expect(liqWarning(1900, 2000, 20)).toBeUndefined()
    expect(liqWarning(undefined, 2000, 500)).toBeUndefined()
  })
})

describe('fee on order size', () => {
  it('comes out of the same margin: 500× with 0.05% opens a fifth less', () => {
    // 10 USDC, mark 2000: 10 / (2000/500 + 2000 × 0.0005) = 10 / 5 = 2, against 2.5 without the fee.
    expect(maxByMargin(10, 500, 2000, 0, 0, 0.0005)).toBeCloseTo(2)
    expect(maxByMargin(10, 500, 2000, 0, fillGap(true, 2001, 2000), 0.0005)).toBeCloseTo(10 / 6)
  })
  it('the leverage a deposit reaches', () => {
    expect(effectiveLeverage(500, 0.0005)).toBeCloseTo(400)
    expect(effectiveLeverage(10, 0.0005)).toBeCloseTo(9.95, 2)
    expect(effectiveLeverage(500, 0)).toBe(500)
  })
  it('reads as a share of order value and an amount, and hides at zero', () => {
    expect(tradeFeeLine(0.0005, 3680)).toBe('0.05% of order value · about $1.84')
    expect(tradeFeeLine(0, 3680)).toBeUndefined()
  })
})

describe('spreadNote', () => {
  it('is a plain figure on a tight book and a warning on a wide one', () => {
    expect(spreadNote(1999.5, 2000.5)).toEqual({ wide: false, text: 'RISEx spread 5.0 bps' })
    const wide = spreadNote(97_000, 100_000)
    expect(wide?.wide).toBe(true)
    expect(wide?.text).toMatch(/^RISEx spread 305 bps: a thin market/)
  })
  it('is undefined with one side empty or crossed', () => {
    expect(spreadNote(undefined, 2000)).toBeUndefined()
    expect(spreadNote(2001, 2000)).toBeUndefined()
  })
})

describe('positionLeverage: one definition on every page', () => {
  it('value at mark ÷ equity at mark: $100 margin, long 1 ETH from 2,000, mark 1,950 is 39×', () => {
    const equity = 100 + 1 * (1950 - 2000)
    expect(positionLeverage(1950, equity, 500)).toBe('39×')
    expect(positionValue(1, 1950, equity, 500)).toBe('$1,950 · 39×')
  })
  it('above the book’s max it reads ">500×"; with no equity it is left out', () => {
    expect(positionLeverage(1800, 0.05, 500)).toBe('>500×')
    expect(positionLeverage(1800, 0, 500)).toBeUndefined()
    expect(positionLeverage(1800, -3, 500)).toBeUndefined()
    expect(positionValue(0.1, 1800, undefined)).toBe('$180.00')
  })
})

describe('fmtCap and capNote: the leverage cap per book, never rounded up', () => {
  it('shows the ETH book (500×, 0.05% fee) as 400× and the BTC book (10×, 0.05% fee) as 9.95×', () => {
    expect(fmtCap(effectiveLeverage(500, 0.0005))).toBe('400×')
    expect(fmtCap(effectiveLeverage(10, 0.0005))).toBe('9.95×')
    // fmtLeverage rounds 9.95 up to the book's own 10×, which is what the BTC label used to say.
    expect(fmtLeverage(effectiveLeverage(10, 0.0005))).toBe('10×')
  })
  it('keeps whole caps whole and floors the rest', () => {
    expect(fmtCap(10)).toBe('10×')
    expect(fmtCap(3)).toBe('3×')
    expect(fmtCap(399.6)).toBe('399×')
    expect(fmtCap(undefined)).toBe('—')
  })
  it('names the book limit and what a deposit reaches, only when there is a fee', () => {
    expect(capNote(500, 0.0005)).toBe('The book allows 500×. The 0.05% fee on order size comes out of the same margin, so a deposit reaches 400×.')
    expect(capNote(10, 0.0005)).toBe('The book allows 10×. The 0.05% fee on order size comes out of the same margin, so a deposit reaches 9.95×.')
    expect(capNote(500, 0)).toBeUndefined()
  })
})
