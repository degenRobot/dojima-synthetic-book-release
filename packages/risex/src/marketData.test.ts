import { describe, expect, it } from 'vitest'
import {
  INTERVALS,
  ORACLE_STALE_MS,
  BookSync,
  applyBookUpdate,
  applyTrade,
  deskMark,
  oracleReducer,
  oraclePrice,
  parseTrade,
  bookFromSnapshot,
  bookGroups,
  candlePath,
  candleRangePath,
  depth,
  downsample,
  intervalForSpan,
  niceTicks,
  parseCandles,
  stepDecimals,
} from './marketData'

describe('candles', () => {
  it('requests nanosecond interval and range', () => {
    const path = candlePath(1, INTERVALS[2], 1_793_620_000)
    expect(path).toBe(
      '/v1/markets/id/1/trading-view-data?interval=900000000000&from=1793360800000000000&to=1793620000000000000',
    )
  })

  it('requests an explicit range', () => {
    expect(candleRangePath(2, INTERVALS[0], 1_793_000_000.4, 1_793_003_600.2)).toBe(
      '/v1/markets/id/2/trading-view-data?interval=60000000000&from=1793000000000000000&to=1793003601000000000',
    )
  })

  it('picks the finest interval that fits one request', () => {
    expect(intervalForSpan(3 * 3600).key).toBe('1m')
    expect(intervalForSpan(2 * 86400).key).toBe('5m')
    expect(intervalForSpan(6 * 86400).key).toBe('15m')
    expect(intervalForSpan(30 * 86400).key).toBe('1h')
    expect(intervalForSpan(400 * 86400).key).toBe('1D')
    expect(intervalForSpan(50_000 * 86400).key).toBe('1D')
  })

  it('downsamples to the target, keeping the ends and a spike', () => {
    const points = Array.from({ length: 2000 }, (_, i) => ({ time: i, value: i === 777 ? 500 : 100 }))
    const out = downsample(points, 300)
    expect(out).toHaveLength(300)
    expect(out[0]).toBe(points[0])
    expect(out.at(-1)).toBe(points.at(-1))
    expect(out.some((p) => p.value === 500)).toBe(true)
    expect(out.every((p, i) => i === 0 || p.time > out[i - 1].time)).toBe(true)
    expect(downsample(points.slice(0, 10), 300)).toHaveLength(10)
  })

  it('parses, sorts, de-duplicates and drops malformed rows', () => {
    const row = (time: string, close = '10') => ({
      time,
      open: '9',
      high: '11',
      low: '8',
      close,
      volume: '2',
    })
    const candles = parseCandles({
      data: {
        data: [row('2000000000000000000'), row('1000000000000000000'), row('1000000000000000000', '12'), row('x')],
      },
    })
    expect(candles.map((c) => c.time)).toEqual([1_000_000_000, 2_000_000_000])
    expect(candles[0]).toMatchObject({ open: 9, high: 11, low: 8, volume: 2 })
    expect(parseCandles({ data: { data: [{ ...row('1'), high: '7' }] } })).toEqual([])
    expect(() => parseCandles({ error: 'x' })).toThrow()
  })
})

describe('axis helpers', () => {
  it('chooses round tick steps inside the range', () => {
    expect(niceTicks(77_512, 78_790, 5)).toEqual([77_750, 78_000, 78_250, 78_500, 78_750])
    expect(niceTicks(1.01, 1.09, 4)).toEqual([1.02, 1.04, 1.06, 1.08])
    expect(niceTicks(5, 5)).toEqual([5])
  })

  it('reads decimals from venue steps', () => {
    expect(stepDecimals('0.1')).toBe(1)
    expect(stepDecimals('0.010')).toBe(2)
    expect(stepDecimals('1')).toBe(0)
  })
})

describe('order book', () => {
  const snapshot = {
    bids: [
      { price: '100.0', quantity: '1' },
      { price: '99.9', quantity: '2' },
      { price: '99.1', quantity: '4' },
    ],
    asks: [
      { price: '100.1', quantity: '1.5' },
      { price: '100.4', quantity: '0.5' },
    ],
  }

  it('applies diffs and deletes zero-quantity levels', () => {
    const book = bookFromSnapshot(snapshot, 7)
    expect(
      applyBookUpdate(book, {
        data: { bids: [{ price: '99.9', quantity: '0' }], asks: [] },
        block_number: 8,
      }),
    ).toBe(true)
    expect([...book.bids.keys()]).toEqual(['100.0', '99.1'])
    expect(book.block).toBe(8)
  })

  it('reports a crossed book so the caller can resync', () => {
    const book = bookFromSnapshot(snapshot)
    expect(applyBookUpdate(book, { data: { bids: [{ price: '100.2', quantity: '1' }] } })).toBe(false)
  })

  it('groups bids down and asks up without crossing the spread', () => {
    const d = depth(bookFromSnapshot(snapshot), 1, 10)
    expect(d.bids).toEqual([
      { price: 100, size: 1, total: 1 },
      { price: 99, size: 6, total: 7 },
    ])
    expect(d.asks).toEqual([{ price: 101, size: 2, total: 2 }])
    expect(d.spread).toBeCloseTo(0.1)
    expect(d.mid).toBeCloseTo(100.05)
    expect(d.maxTotal).toBe(7)
  })

  it('keeps exact levels at the venue step and limits rows', () => {
    const d = depth(bookFromSnapshot(snapshot), 0.1, 2)
    expect(d.bids.map((r) => r.price)).toEqual([100, 99.9])
    expect(d.asks.map((r) => r.price)).toEqual([100.1, 100.4])
  })

  it('offers the venue step and coarser groups', () => {
    expect(bookGroups('0.1')).toEqual([0.1, 1, 10, 100])
    expect(bookGroups(undefined)).toEqual([0.01, 0.1, 1, 10])
  })
})

describe('live feed helpers', () => {
  const candles = [{ time: 900, open: 10, high: 12, low: 9, close: 11, volume: 1 }]
  const trade = (price: number, time: number) => ({ id: 'x', price, size: 0.5, side: 'buy' as const, time })

  it('updates the forming candle and opens the next bucket', () => {
    expect(applyTrade(candles, trade(13, 1000), 900)).toEqual([
      { time: 900, open: 10, high: 13, low: 9, close: 13, volume: 1.5 },
    ])
    expect(applyTrade(candles, trade(8, 1850), 900).at(-1)).toEqual({
      time: 1800,
      open: 11,
      high: 11,
      low: 8,
      close: 8,
      volume: 0.5,
    })
    expect(applyTrade(candles, trade(8, 100), 900)).toBe(candles)
  })

  it('parses taker side and time from a trades message', () => {
    expect(
      parseTrade({
        data: { id: 'a-b', price: '65.7', size: '0.2', maker_side: 1 },
        worker_timestamp: '1786934140123456789',
      }),
    ).toEqual({ id: 'a-b', price: 65.7, size: 0.2, side: 'buy', time: 1786934140.123 })
    expect(parseTrade({ data: { id: 'a', price: '0', size: '1' }, worker_timestamp: '1' })).toBeUndefined()
  })

  it('reads 18-decimal oracle prices for one market', () => {
    const msg = { data: { prices: { '1': { mark_price: '63126084821834306372811' } } } }
    expect(oraclePrice(msg, 1)).toEqual({ mark: 63126.08482183, index: undefined })
    expect(oraclePrice(msg, 2)).toEqual({ mark: undefined, index: undefined })
  })
})

describe('oracle freshness', () => {
  const price = (mark: number, at: number) => ({ type: 'price' as const, mark, block: 1, at })

  it('falls back to the newer REST mark while the stream is down, then follows the stream again', () => {
    let live = oracleReducer({}, price(100, 0))
    expect(deskMark(live, 99)).toBe(100)
    live = oracleReducer(live, { type: 'status', open: false })
    expect(deskMark(live, 105)).toBe(105)
    live = oracleReducer(live, { type: 'status', open: true })
    expect(deskMark(live, 105)).toBe(105)
    live = oracleReducer(live, price(106, 5_000))
    expect(deskMark(live, 105)).toBe(106)
  })

  it('expires a stream that goes quiet without disconnecting', () => {
    let live = oracleReducer({}, price(100, 0))
    live = oracleReducer(live, { type: 'tick', now: ORACLE_STALE_MS - 1 })
    expect(deskMark(live, 101)).toBe(100)
    live = oracleReducer(live, { type: 'tick', now: ORACLE_STALE_MS + 1 })
    expect(deskMark(live, 101)).toBe(101)
  })

  it('has no mark when neither source has one', () => {
    expect(deskMark({}, undefined)).toBeUndefined()
    expect(deskMark({}, NaN)).toBeUndefined()
  })
})

describe('order book recovery', () => {
  const level = (price: string, quantity: string) => ({ price, quantity })
  const snapshot = {
    type: 'snapshot',
    block_number: 1,
    data: { bids: [level('100', '1')], asks: [level('101', '1')] },
  }

  it('stays in recovery through later diffs until a fresh snapshot replaces the crossed book', () => {
    const sync = new BookSync()
    expect(sync.onMessage(snapshot)).toBe('live')
    // A bid above the best ask crosses the book: a diff was missed.
    expect(sync.onMessage({ type: 'update', block_number: 2, data: { bids: [level('102', '1')] } })).toBe('recover')
    // Another diff lands while the REST snapshot is in flight; it must not revive the stale book.
    expect(sync.onMessage({ type: 'update', block_number: 3, data: { asks: [level('103', '2')] } })).toBe('ignore')
    expect(sync.recovering).toBe(true)
    const rest = bookFromSnapshot({ bids: [level('101', '1')], asks: [level('102', '1')] })
    expect(sync.onSnapshot(rest)).toBe(true)
    expect(sync.book?.bids.get('101')).toBe(1)
    expect(sync.onMessage({ type: 'update', block_number: 4, data: { bids: [level('101', '3')] } })).toBe('live')
    expect(sync.book?.bids.get('101')).toBe(3)
  })

  it('keeps the streamed book when a routine REST read lands', () => {
    const sync = new BookSync()
    sync.onMessage(snapshot)
    expect(sync.onSnapshot(bookFromSnapshot({ bids: [level('90', '1')], asks: [] }))).toBe(false)
    expect(sync.book?.bids.has('100')).toBe(true)
  })

  it('accepts a REST read after the stream drops', () => {
    const sync = new BookSync()
    sync.onMessage(snapshot)
    sync.onDisconnect()
    expect(sync.onSnapshot(bookFromSnapshot({ bids: [level('90', '1')], asks: [] }))).toBe(true)
  })
})
