import { describe, expect, it } from 'vitest'
import { fillGaps, lastTradeNote, normalizeCandle, roughAge, tradedShare } from './chartData'

const c = (time: number, open: number, high: number, low: number, close: number, volume = 1) => ({ time, open, high, low, close, volume })

describe('normalizeCandle', () => {
  it('widens the wick to an open that sits outside it (RISEx opens at the previous close)', () => {
    expect(normalizeCandle(c(0, 65471.2, 66904.5, 66816.6, 66904.5))).toMatchObject({ high: 66904.5, low: 65471.2 })
  })
  it('leaves a consistent candle alone', () => {
    expect(normalizeCandle(c(0, 10, 12, 9, 11))).toEqual(c(0, 10, 12, 9, 11))
  })
})

describe('fillGaps', () => {
  it('fills missing intervals with flat candles at the last close and no volume', () => {
    const out = fillGaps([c(0, 10, 11, 9, 10.5), c(180, 11, 12, 10, 11.5)], 60)
    expect(out.map((x) => x.time)).toEqual([0, 60, 120, 180])
    expect(out[1]).toEqual({ time: 60, open: 10.5, high: 10.5, low: 10.5, close: 10.5, volume: 0, filled: true })
    expect(out[3].filled).toBeUndefined()
  })
  it('runs on to the interval that contains now, so the last price sits at the right edge', () => {
    const out = fillGaps([c(0, 10, 11, 9, 10.5)], 60, 250)
    expect(out.map((x) => x.time)).toEqual([0, 60, 120, 180, 240])
    expect(out.at(-1)?.close).toBe(10.5)
  })
  it('keeps only the most recent candles and does not generate the rest', () => {
    const out = fillGaps([c(0, 10, 11, 9, 10)], 60, 60 * 100_000, 50)
    expect(out).toHaveLength(50)
    expect(out.at(-1)?.time).toBe(60 * 100_000)
    expect(out.every((x) => x.filled)).toBe(true)
  })
  it('keeps one candle per interval when REST and the stream both carry it (the later one wins)', () => {
    const out = fillGaps([c(0, 1, 1, 1, 1), c(60, 2, 2, 2, 2, 1), c(60, 2, 3, 2, 3, 2)], 60)
    expect(out.map((x) => x.time)).toEqual([0, 60])
    expect(out[1]).toMatchObject({ close: 3, volume: 2 })
  })
  it('sorts unsorted input and handles an empty series', () => {
    expect(fillGaps([c(120, 1, 1, 1, 1), c(0, 2, 2, 2, 2)], 60).map((x) => x.time)).toEqual([0, 60, 120])
    expect(fillGaps([], 60, 1000)).toEqual([])
  })
  it('reports how much of the series carries trades', () => {
    expect(tradedShare(fillGaps([c(0, 1, 1, 1, 1), c(180, 1, 1, 1, 1)], 60))).toBe(0.5)
    expect(tradedShare([])).toBe(0)
  })
})

describe('lastTradeNote', () => {
  const now = 1_000_000
  it('says the candles are trades when the last one is old or far from mark', () => {
    expect(lastTradeNote({ time: now - 5 * 3600, close: 1704.34 }, 1813.6, now)).toBe('Candles are RISEx trades · last trade about 5 h ago at 1,704.34, 6.0% from mark')
    expect(lastTradeNote({ time: now - 2 * 3600, close: 1810 }, 1813.6, now)).toBe('Candles are RISEx trades · last trade about 2 h ago at 1,810.00')
  })
  it('stays quiet for a recent trade near mark', () => {
    expect(lastTradeNote({ time: now - 600, close: 1812 }, 1813.6, now)).toBeUndefined()
    expect(lastTradeNote(undefined, 1813.6, now)).toBeUndefined()
  })
  it('rough ages', () => {
    expect(roughAge(30)).toBe('1 min')
    expect(roughAge(7200)).toBe('2 h')
    expect(roughAge(3 * 86400)).toBe('3 d')
  })
})
