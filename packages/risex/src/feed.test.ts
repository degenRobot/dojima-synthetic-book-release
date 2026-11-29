import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RisexFeed } from './feed'

class FakeSocket {
  static all: FakeSocket[] = []
  readyState = 0
  sent: unknown[] = []
  onopen: ((e: unknown) => void) | null = null
  onclose: ((e: unknown) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  constructor() {
    FakeSocket.all.push(this)
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  close() {
    this.readyState = 3
    this.onclose?.({})
  }
  open() {
    this.readyState = 1
    this.onopen?.({})
  }
  emit(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
}

describe('shared RISEx feed', () => {
  beforeEach(() => {
    FakeSocket.all = []
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())
  const feed = () => new RisexFeed('wss://feed.test/ws', () => new FakeSocket())

  it('subscribes the full market set once open and routes by market', () => {
    const f = feed()
    const one: unknown[] = [],
      two: unknown[] = []
    f.subscribe('orderbook', 1, (m) => one.push(m))
    f.subscribe('orderbook', 2, (m) => two.push(m))
    const socket = FakeSocket.all[0]
    expect(FakeSocket.all).toHaveLength(1)
    socket.open()
    expect(socket.sent).toEqual([{ method: 'subscribe', params: { channel: 'orderbook', market_ids: [1, 2] } }])
    socket.emit({ channel: 'orderbook', type: 'update', market_id: '2', data: {} })
    expect(one).toHaveLength(0)
    expect(two).toHaveLength(1)
  })

  it('fans one oracle message out to each subscribed market', () => {
    const f = feed()
    const seen: (string | number | null | undefined)[] = []
    f.subscribe('oracle', 1, (m) => seen.push(m.market_id))
    f.subscribe('oracle', 5, (m) => seen.push(m.market_id))
    FakeSocket.all[0].open()
    FakeSocket.all[0].emit({ channel: 'oracle', market_id: null, data: { prices: { 1: {}, 5: {}, 9: {} } } })
    expect(seen).toEqual(['1', '5'])
  })

  it('replaces the server set when a market leaves and resubscribes after a reconnect', () => {
    const f = feed()
    const statuses: string[] = []
    f.onStatus((s) => statuses.push(s))
    const stopBtc = f.subscribe('trades', 1, () => {})
    f.subscribe('trades', 2, () => {})
    const first = FakeSocket.all[0]
    first.open()
    first.sent = []
    stopBtc()
    expect(first.sent).toEqual([
      { method: 'unsubscribe', params: { channel: 'trades' } },
      { method: 'subscribe', params: { channel: 'trades', market_ids: [2] } },
    ])
    first.close()
    expect(statuses.at(-1)).toBe('closed')
    vi.advanceTimersByTime(2_000)
    const second = FakeSocket.all[1]
    second.open()
    expect(second.sent).toEqual([{ method: 'subscribe', params: { channel: 'trades', market_ids: [2] } }])
    expect(statuses.at(-1)).toBe('open')
  })

  it('closes the socket after the last subscriber leaves', () => {
    const f = feed()
    const stop = f.subscribe('orderbook', 1, () => {})
    FakeSocket.all[0].open()
    stop()
    vi.advanceTimersByTime(15_000)
    expect(FakeSocket.all[0].readyState).toBe(3)
    vi.advanceTimersByTime(60_000)
    expect(FakeSocket.all).toHaveLength(1)
  })

  it('a refused origin: three quick retries, then one every 3 minutes, and new subscribers wait their turn', () => {
    const f = feed()
    f.subscribe('trades', 1, () => {})
    const refuse = () => FakeSocket.all.at(-1)!.close()
    refuse() // the first attempt
    vi.advanceTimersByTime(2_000)
    refuse()
    vi.advanceTimersByTime(4_000)
    refuse()
    vi.advanceTimersByTime(8_000)
    refuse()
    expect(FakeSocket.all).toHaveLength(4)
    // Components that subscribe meanwhile do not open a socket of their own.
    f.subscribe('trades', 2, () => {})
    f.subscribe('orderbook', 1, () => {})
    vi.advanceTimersByTime(60_000)
    expect(FakeSocket.all).toHaveLength(4)
    // A minute's worth of failures is 4 attempts, not dozens; the next comes 3 minutes after the last.
    vi.advanceTimersByTime(120_000)
    expect(FakeSocket.all).toHaveLength(5)
    // Once the server accepts, the backoff resets.
    FakeSocket.all.at(-1)!.open()
    FakeSocket.all.at(-1)!.close()
    vi.advanceTimersByTime(2_000)
    expect(FakeSocket.all).toHaveLength(6)
  })
})
