// Pure helpers for RISEx candles and order book levels. Network and rendering live in the app.

const NS = 1_000_000_000n

export type Interval = { key: string; seconds: number; spanSeconds: number }

/** Each interval requests roughly 300–450 candles; the venue returns at most ~1,440 per call. */
export const INTERVALS: Interval[] = [
  { key: '1m', seconds: 60, spanSeconds: 6 * 3600 },
  { key: '5m', seconds: 300, spanSeconds: 24 * 3600 },
  { key: '15m', seconds: 900, spanSeconds: 3 * 86400 },
  { key: '1h', seconds: 3600, spanSeconds: 14 * 86400 },
  { key: '4h', seconds: 14400, spanSeconds: 60 * 86400 },
  { key: '1D', seconds: 86400, spanSeconds: 365 * 86400 },
]

export type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number }

/** The venue takes interval, from and to in nanoseconds. */
export function candleRangePath(marketId: number, interval: Interval, fromSeconds: number, toSeconds: number) {
  const from = BigInt(Math.floor(fromSeconds)) * NS
  const to = BigInt(Math.ceil(toSeconds)) * NS
  return `/v1/markets/id/${marketId}/trading-view-data?interval=${BigInt(interval.seconds) * NS}&from=${from}&to=${to}`
}

export function candlePath(marketId: number, interval: Interval, nowSeconds: number) {
  const to = Math.floor(nowSeconds)
  return candleRangePath(marketId, interval, to - interval.spanSeconds, to)
}

/** Stays under the ~1,440 candles the venue returns per call. */
const MAX_RANGE_CANDLES = 1200

/** The finest interval whose candles cover `seconds` in one request. */
export function intervalForSpan(seconds: number): Interval {
  return INTERVALS.find((i) => seconds / i.seconds <= MAX_RANGE_CANDLES) ?? INTERVALS[INTERVALS.length - 1]
}

type RawCandle = {
  time?: unknown
  open?: unknown
  high?: unknown
  low?: unknown
  close?: unknown
  volume?: unknown
}

export function parseCandles(body: unknown): Candle[] {
  const rows = (body as { data?: { data?: RawCandle[] } })?.data?.data
  if (!Array.isArray(rows)) throw new Error('Unexpected market history response')
  const out: Candle[] = []
  for (const r of rows) {
    if (typeof r.time !== 'string' || !/^\d+$/.test(r.time)) continue
    const c = {
      time: Number(BigInt(r.time) / NS),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume ?? 0),
    }
    if ([c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v) && v > 0) && c.high >= c.low) out.push(c)
  }
  out.sort((a, b) => a.time - b.time)
  return out.filter((c, i) => i === 0 || c.time !== out[i - 1].time)
}

export type SeriesPoint = { time: number; value: number }

/**
 * Largest-triangle-three-buckets: keeps the first and last points and, from each bucket between them, the
 * point that most changes the line's shape, so spikes survive where plain striding would drop them.
 */
export function downsample(points: SeriesPoint[], target: number): SeriesPoint[] {
  if (target < 3 || points.length <= target) return points
  const out = [points[0]]
  const width = (points.length - 2) / (target - 2)
  let previous = points[0]
  for (let b = 0; b < target - 2; b++) {
    const start = Math.floor(b * width) + 1
    const end = Math.floor((b + 1) * width) + 1
    const next = points.slice(end, Math.floor((b + 2) * width) + 1)
    const ahead = next.length ? next : [points[points.length - 1]]
    const avgTime = ahead.reduce((sum, p) => sum + p.time, 0) / ahead.length
    const avgValue = ahead.reduce((sum, p) => sum + p.value, 0) / ahead.length
    let best = points[start],
      bestArea = -1
    for (const p of points.slice(start, end)) {
      const area = Math.abs(
        (previous.time - avgTime) * (p.value - previous.value) - (previous.time - p.time) * (avgValue - previous.value),
      )
      if (area > bestArea) {
        bestArea = area
        best = p
      }
    }
    out.push(best)
    previous = best
  }
  out.push(points[points.length - 1])
  return out
}

/** Round axis steps (1, 2, 2.5, 5 × 10^n) covering [min, max] with about `count` ticks. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!(max > min)) return [min]
  const raw = (max - min) / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const steps = [1, 2, 2.5, 5, 10].map((m) => m * mag)
  const step = steps.reduce((a, b) => (Math.abs((max - min) / b - count) < Math.abs((max - min) / a - count) ? b : a))
  const ticks: number[] = []
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) ticks.push(Number(v.toFixed(12)))
  return ticks
}

/** Decimal places implied by a venue step such as "0.1" or "0.001". */
export function stepDecimals(step: string | number) {
  const s = String(step)
  return s.includes('.') ? s.split('.')[1].replace(/0+$/, '').length : 0
}

// ---- Order book ----

type RawLevel = { price: string; quantity: string }
export type BookSide = Map<string, number>
export type Book = { bids: BookSide; asks: BookSide; block?: number }
export type BookMessage = {
  channel?: string
  type?: string
  market_id?: string | number
  data?: { bids?: RawLevel[]; asks?: RawLevel[] }
  block_number?: number
}

function side(levels: RawLevel[] | undefined, into: BookSide = new Map()) {
  for (const l of levels ?? []) {
    const q = Number(l.quantity)
    if (!Number.isFinite(q) || !Number.isFinite(Number(l.price))) continue
    // The venue deletes a level by sending quantity 0.
    if (q > 0) into.set(l.price, q)
    else into.delete(l.price)
  }
  return into
}

export function bookFromSnapshot(data: { bids?: RawLevel[]; asks?: RawLevel[] }, block?: number): Book {
  return { bids: side(data.bids), asks: side(data.asks), block }
}

/** Applies a websocket diff in place and returns whether the book is still uncrossed. */
export function applyBookUpdate(book: Book, msg: BookMessage) {
  side(msg.data?.bids, book.bids)
  side(msg.data?.asks, book.asks)
  if (msg.block_number !== undefined) book.block = msg.block_number
  const bid = bestPrice(book.bids, 'bid'),
    ask = bestPrice(book.asks, 'ask')
  return bid === undefined || ask === undefined || bid < ask
}

function bestPrice(levels: BookSide, kind: 'bid' | 'ask') {
  let best: number | undefined
  for (const p of levels.keys()) {
    const v = Number(p)
    if (best === undefined || (kind === 'bid' ? v > best : v < best)) best = v
  }
  return best
}

export type DepthRow = { price: number; size: number; total: number }
export type Depth = { bids: DepthRow[]; asks: DepthRow[]; mid?: number; spread?: number; maxTotal: number }

/**
 * Groups levels into `group`-wide buckets (bids round down, asks round up so a bucket never
 * crosses the spread), keeps `rows` per side from the touch outward and accumulates size.
 */
export function depth(book: Book, group: number, rows: number): Depth {
  const bucket = (levels: BookSide, kind: 'bid' | 'ask') => {
    const sums = new Map<number, number>()
    for (const [p, q] of levels) {
      const n = Number(p) / group
      // Snap float noise (e.g. 77816.00000000001) before rounding to the bucket edge.
      const k = (kind === 'bid' ? Math.floor(n + 1e-9) : Math.ceil(n - 1e-9)) * group
      const key = Number(k.toFixed(10))
      sums.set(key, (sums.get(key) ?? 0) + q)
    }
    const sorted = [...sums.entries()].sort((a, b) => (kind === 'bid' ? b[0] - a[0] : a[0] - b[0])).slice(0, rows)
    let total = 0
    return sorted.map(([price, size]) => ({ price, size, total: (total += size) }))
  }
  const bids = bucket(book.bids, 'bid'),
    asks = bucket(book.asks, 'ask')
  const bid = bestPrice(book.bids, 'bid'),
    ask = bestPrice(book.asks, 'ask')
  const maxTotal = Math.max(bids.at(-1)?.total ?? 0, asks.at(-1)?.total ?? 0)
  return {
    bids,
    asks,
    maxTotal,
    mid: bid !== undefined && ask !== undefined ? (bid + ask) / 2 : undefined,
    spread: bid !== undefined && ask !== undefined ? ask - bid : undefined,
  }
}

/** Grouping choices: the venue step and three coarser powers of ten. */
export function bookGroups(stepPrice: string | undefined) {
  const step = Number(stepPrice)
  if (!(step > 0)) return [0.01, 0.1, 1, 10]
  return [1, 10, 100, 1000].map((m) => Number((step * m).toFixed(10)))
}

// ---- Live feed ----

export type Trade = { id: string; price: number; size: number; time: number; side: 'buy' | 'sell' }

/** Trades carry no block time; the feed's nanosecond worker timestamp stands in for it. */
export function parseTrade(msg: {
  data?: { id?: string; price?: string; size?: string; maker_side?: number }
  worker_timestamp?: string
}): Trade | undefined {
  const d = msg.data
  const price = Number(d?.price),
    size = Number(d?.size)
  if (!d?.id || !(price > 0) || !(size > 0) || !/^\d+$/.test(msg.worker_timestamp ?? '')) return undefined
  // The taker is on the opposite side of the maker.
  const side = d.maker_side === 1 ? 'buy' : 'sell'
  return { id: d.id, price, size, side, time: Number(BigInt(msg.worker_timestamp!) / 1_000_000n) / 1000 }
}

/** Folds a trade into the latest candle, or opens the next one when the trade starts a new bucket. */
export function applyTrade(candles: Candle[], trade: Trade, intervalSeconds: number): Candle[] {
  const bucket = Math.floor(trade.time / intervalSeconds) * intervalSeconds
  const last = candles.at(-1)
  if (!last || bucket < last.time) return candles
  if (bucket === last.time) {
    const next = {
      ...last,
      high: Math.max(last.high, trade.price),
      low: Math.min(last.low, trade.price),
      close: trade.price,
      volume: last.volume + trade.size,
    }
    return [...candles.slice(0, -1), next]
  }
  return [
    ...candles,
    {
      time: bucket,
      open: last.close,
      high: Math.max(last.close, trade.price),
      low: Math.min(last.close, trade.price),
      close: trade.price,
      volume: trade.size,
    },
  ]
}

/** Oracle prices arrive as 18-decimal integers keyed by market ID. */
export function oraclePrice(
  msg: { data?: { prices?: Record<string, { mark_price?: string; index_price?: string }> } },
  marketId: number,
) {
  const p = msg.data?.prices?.[String(marketId)]
  const wad = (v?: string) => (v && /^\d+$/.test(v) ? Number(BigInt(v) / 10n ** 10n) / 1e8 : undefined)
  return { mark: wad(p?.mark_price), index: wad(p?.index_price) }
}

/** A streamed oracle mark older than this no longer outranks the REST mark. */
export const ORACLE_STALE_MS = 15_000

export type OracleObservation = { mark?: number; index?: number; block?: number; at?: number }
export type OracleEvent =
  | { type: 'price'; mark?: number; index?: number; block?: number; at: number }
  | { type: 'status'; open: boolean }
  | { type: 'tick'; now: number }

/**
 * Keeps the last streamed oracle price only while the stream is healthy: a disconnect or a quiet
 * stream clears it, so the desk falls back to the REST mark until a fresh message arrives.
 */
export function oracleReducer(state: OracleObservation, event: OracleEvent): OracleObservation {
  if (event.type === 'price') {
    if (event.mark === undefined && event.index === undefined) return state
    return {
      mark: event.mark ?? state.mark,
      index: event.index ?? state.index,
      block: event.block,
      at: event.at,
    }
  }
  if (event.type === 'status') return event.open ? state : {}
  return state.at !== undefined && event.now - state.at > ORACLE_STALE_MS ? {} : state
}

/** The streamed mark while it is fresh, otherwise the REST mark. */
export function deskMark(live: OracleObservation, restMark: number | undefined) {
  return live.mark ?? (restMark !== undefined && Number.isFinite(restMark) ? restMark : undefined)
}

export type BookAction = 'live' | 'recover' | 'ignore'

/**
 * Combines websocket and REST order-book data. A crossed diff means one was missed: the book stays in
 * recovery, ignoring further diffs, until a fresh snapshot (REST or websocket) replaces it.
 */
export class BookSync {
  book?: Book
  streaming = false
  recovering = false

  onMessage(m: BookMessage): BookAction {
    if (!m.data) return 'ignore'
    if (m.type === 'snapshot') {
      this.book = bookFromSnapshot(m.data, m.block_number)
      this.recovering = false
      this.streaming = true
      return 'live'
    }
    if (m.type !== 'update' || !this.book || this.recovering) return 'ignore'
    if (!applyBookUpdate(this.book, m)) {
      this.streaming = false
      this.recovering = true
      return 'recover'
    }
    this.streaming = true
    return 'live'
  }

  /** A REST snapshot; returns whether it was installed. */
  onSnapshot(snapshot: Book) {
    // A REST read never replaces a book the stream is maintaining, except to repair a crossed one.
    if (this.streaming && this.book && !this.recovering) return false
    this.book = snapshot
    this.recovering = false
    return true
  }

  onDisconnect() {
    this.streaming = false
  }
}
