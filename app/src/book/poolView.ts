/**
 * What the Liquidity page draws from the pool history: the chart's line (pool value or share price) and the house's
 * exposure now. Kept free of React so the numbers are tested.
 */
import type { PoolNow, PoolPoint } from './poolHistory'

export type PoolMetric = 'poolValue' | 'sharePrice'

/** The line for one metric, without the points the book could not report yet (null before the first deposit). */
export function poolSeries(points: PoolPoint[], metric: PoolMetric) {
  return points.filter((p) => p[metric] !== undefined).map((p) => ({ t: p.t, v: p[metric] as number }))
}

/** Change across the line: absolute and as a share of the first point. */
export function seriesChange(line: { v: number }[]) {
  if (line.length < 2) return undefined
  const first = line[0].v
  const last = line[line.length - 1].v
  return { abs: last - first, pct: first !== 0 ? (last - first) / first : undefined }
}

export type Exposure = {
  long: { size: number; value?: number }
  short: { size: number; value?: number }
  /** Traders' net (long positive), what the book must hold on RISEx. */
  net: { size: number; value?: number }
  /** The book's position on RISEx. */
  venue: number
  /** RISEx position less what it should mirror (traders' net plus fills not yet settled); about 0 when in step. */
  gap: number
  /** Traders' open P&L at mark; offset by the book's RISEx position, so it is not the pool's. Undefined when not read. */
  tradersPnl?: number
  mark?: number
}

/** The house's exposure from the latest point (the indexer's `now`, or the book read on chain when that is missing). */
export function exposureOf(p: PoolNow): Exposure {
  const longOI = p.longOI ?? 0
  const shortOI = p.shortOI ?? 0
  const net = p.netSize ?? longOI - shortOI
  const mark = p.mark
  const val = (s: number) => (mark ? s * mark : undefined)
  const venue = p.venueSize ?? 0
  const gap = p.mirrorGap ?? venue - (net + (p.unsettled ?? 0))
  return {
    long: { size: longOI, value: val(longOI) },
    short: { size: shortOI, value: val(shortOI) },
    net: { size: net, value: val(net) },
    venue,
    gap,
    tradersPnl: p.tradersPnl,
    mark,
  }
}

/**
 * Decimals to show a line with, from the range of its data: enough that the axis ticks differ from each other and a
 * move of `resolution` (a share of the value) is visible. A $100 pool moving $0.003 needs 3; a $5,000 pool needs 0.
 */
export function decimalsFor(values: number[], opts: { min?: number; resolution?: number } = {}) {
  const finite = values.filter(Number.isFinite)
  if (!finite.length) return opts.min ?? 2
  const lo = Math.min(...finite)
  const hi = Math.max(...finite)
  const scale = Math.max(Math.abs(lo), Math.abs(hi))
  // Ticks a quarter of the range apart must read differently.
  const step = (hi - lo) / 4
  const byRange = step > 0 ? Math.ceil(-Math.log10(step)) : 0
  // A move of `resolution` of the value must be visible.
  const byMove = opts.resolution && scale > 0 ? Math.ceil(-Math.log10(scale * opts.resolution)) : 0
  const base = scale < 1000 ? 2 : 0
  return Math.min(6, Math.max(opts.min ?? 0, base, byRange, byMove))
}

/** Nice round ticks between `lo` and `hi`, about `n` of them. */
export function ticks(lo: number, hi: number, n = 4) {
  if (!(hi > lo)) return [lo]
  const raw = (hi - lo) / n
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw
  const out: number[] = []
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Number(v.toFixed(10)))
  return out
}
