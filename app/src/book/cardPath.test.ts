import type { Candle } from '@dojima/risex'
import { describe, expect, it } from 'vitest'
import { buildPath, pathInterval } from './cardPath'

const iv = { key: '1m', seconds: 60, spanSeconds: 6 * 3600 }
/** One-minute candles from `t0`, closing on `prices`; volume 0 means nobody traded in that minute. */
const candles = (t0: number, prices: number[], volume = 1): Candle[] => prices.map((p, i) => ({ time: t0 + i * 60, open: p, high: p, low: p, close: p, volume }))

describe('pathInterval', () => {
  it('1m for short holds, coarser as the hold grows, ~150–400 points', () => {
    expect(pathInterval(600).key).toBe('1m')
    expect(pathInterval(5 * 3600).key).toBe('1m') // 300 points
    expect(pathInterval(24 * 3600).key).toBe('5m') // 288 points
    expect(pathInterval(7 * 86400).key).toBe('1h') // 168 points
  })
})

describe('buildPath', () => {
  const openedAt = 1_000_000
  const end = openedAt + 30 * 60
  it('uses candles that traded and agree with the entry and exit, anchored at both ends', () => {
    const c = candles(openedAt - 10 * 60, Array.from({ length: 50 }, (_, i) => 1800 + i * 0.5))
    const p = buildPath({ candles: c, interval: iv, openedAt, end, entry: 1804.5, exit: 1820 })
    expect(p.source).toBe('candles')
    expect(p.series[0]).toEqual({ time: openedAt, value: 1804.5 })
    expect(p.series.at(-1)).toEqual({ time: end, value: 1820 })
    expect(p.series.length).toBeGreaterThan(20)
    expect(p.context.length).toBeGreaterThan(0)
  })
  it('flat testnet bars (no trades) fall back to the mark samples', () => {
    const c = candles(openedAt - 10 * 60, Array(50).fill(1704), 0)
    const marks = Array.from({ length: 30 }, (_, i) => ({ time: openedAt + 30 + i * 55, value: 1808 + i * 0.1 }))
    const p = buildPath({ candles: c, interval: iv, openedAt, end, entry: 1808, exit: 1811, marks })
    expect(p.source).toBe('marks')
    expect(p.series[0].value).toBe(1808)
    expect(p.series.at(-1)!.value).toBe(1811)
  })
  it('traded candles that disagree with the position (stale last trade 5% away) are not drawn', () => {
    const c = candles(openedAt - 10 * 60, Array(50).fill(1704))
    const p = buildPath({ candles: c, interval: iv, openedAt, end, entry: 1808, exit: 1811 })
    expect(p.source).toBe('straight')
    expect(p.series).toEqual([
      { time: openedAt, value: 1808 },
      { time: end, value: 1811 },
    ])
  })
  it('marks that cover only the end of the hold (the page opened late) are not drawn as the whole path', () => {
    const marks = Array.from({ length: 30 }, (_, i) => ({ time: end - 300 + i * 10, value: 1810 }))
    expect(buildPath({ openedAt, end, entry: 1808, exit: 1810, marks }).source).toBe('straight')
  })
  it('the book’s mark read at past blocks, with context either side', () => {
    const marks = Array.from({ length: 200 }, (_, i) => ({ time: openedAt + 5 + i * 9, value: 1808 + Math.sin(i / 10) }))
    const marksContext = [{ time: openedAt - 100, value: 1807 }, { time: end + 100, value: 1811 }]
    const p = buildPath({ openedAt, end, entry: 1808, exit: 1809, marks, marksContext })
    expect(p.source).toBe('marks')
    expect(p.context).toHaveLength(2)
  })
  it('no candles and too few marks: the straight line', () => {
    expect(buildPath({ openedAt, end, entry: 1, exit: 2, marks: [{ time: openedAt + 1, value: 1.5 }] }).source).toBe('straight')
  })
})
