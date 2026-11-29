import type { Candle } from '@dojima/risex'

/** A candle the chart drew in itself: no trades in the interval, so it carries the last close forward. */
export type ChartCandle = Candle & { filled?: boolean }

/**
 * RISEx opens each candle at the previous close, even after a gap with no trades, while high and low cover only the
 * interval's own trades. On a thin market (testnet) the open then sits outside the wick. Widening the wick to the
 * body keeps every candle drawable and shows the jump honestly.
 */
export function normalizeCandle(c: Candle): Candle {
  return { ...c, high: Math.max(c.high, c.open, c.close), low: Math.min(c.low, c.open, c.close) }
}

/**
 * Candles on a continuous time axis. Each interval without trades becomes a flat candle at the last close with no
 * volume, and the series runs on to the interval that contains `nowSeconds`, so the latest price sits at the right
 * edge instead of hours back. `maxCandles` bounds the output to the most recent ones.
 */
export function fillGaps(candles: Candle[], intervalSeconds: number, nowSeconds?: number, maxCandles = 1500): ChartCandle[] {
  if (!candles.length || !(intervalSeconds > 0)) return candles.map(normalizeCandle)
  // A REST read and a live trade can both carry the same interval; the later entry (the stream's) wins.
  const byTime = new Map<number, Candle>()
  for (const c of candles) byTime.set(c.time, c)
  const sorted = [...byTime.values()].sort((a, b) => a.time - b.time)
  const end = nowSeconds === undefined ? sorted[sorted.length - 1].time : Math.max(sorted[sorted.length - 1].time, Math.floor(nowSeconds / intervalSeconds) * intervalSeconds)
  // Never generate more than we keep: start no earlier than maxCandles intervals before the end.
  const floor = end - (maxCandles - 1) * intervalSeconds
  const out: ChartCandle[] = []
  let prev: ChartCandle | undefined
  for (const raw of sorted) {
    const c = normalizeCandle(raw)
    if (prev) {
      for (let t = Math.max(prev.time + intervalSeconds, floor); t < c.time; t += intervalSeconds) out.push(flat(t, prev.close))
    }
    if (c.time >= floor) out.push(c)
    prev = c
  }
  for (let t = Math.max(prev!.time + intervalSeconds, floor); t <= end; t += intervalSeconds) out.push(flat(t, prev!.close))
  return out.slice(-maxCandles)
}

function flat(time: number, price: number): ChartCandle {
  return { time, open: price, high: price, low: price, close: price, volume: 0, filled: true }
}

/** Share of candles that carry trades, for the "sparse" note under the chart. */
export function tradedShare(candles: ChartCandle[]) {
  if (!candles.length) return 0
  return candles.filter((c) => !c.filled).length / candles.length
}

/** "45 min", "3 h", "2 d": a rough age for a note. */
export function roughAge(seconds: number) {
  if (seconds < 3_600) return `${Math.max(1, Math.round(seconds / 60))} min`
  if (seconds < 172_800) return `${Math.round(seconds / 3_600)} h`
  return `${Math.round(seconds / 86_400)} d`
}

/**
 * The candles are RISEx trades. On a quiet testnet the last one can be hours old and far from the mark the book
 * trades at, so say so: undefined while the last trade is recent (under an hour) and within 1% of mark.
 */
export function lastTradeNote(last: { time: number; close: number } | undefined, mark: number | undefined, nowSeconds: number, digits = 2) {
  if (!last) return undefined
  const age = nowSeconds - last.time
  const away = mark && mark > 0 ? Math.abs(last.close - mark) / mark : 0
  if (age < 3_600 && away < 0.01) return undefined
  const at = last.close.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  return `Candles are RISEx trades · last trade about ${roughAge(age)} ago at ${at}${away >= 0.01 ? `, ${(away * 100).toFixed(1)}% from mark` : ''}`
}
