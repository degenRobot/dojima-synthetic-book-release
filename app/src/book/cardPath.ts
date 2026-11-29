/**
 * The price path a synthetic P&L card draws across the hold, kept free of React so the rules are tested.
 *
 * Preferred source: RISEx candles for the hold and a little either side, at an interval that gives roughly 150–400
 * points. RISEx testnet trades rarely, so candles are used only when they traded through the hold and agree with the
 * position's own entry and exit (within 1%); otherwise the mark samples the page read live (the shreds feed), and
 * failing those the straight line from entry to exit. The path always starts at the entry and ends at the exit (or
 * the mark now), so it never contradicts the card's own numbers.
 */
import { INTERVALS, downsample, type Candle, type Interval, type SeriesPoint } from '@dojima/risex'

export type PathSource = 'candles' | 'marks' | 'straight'
export type CardPath = { series: SeriesPoint[]; context: SeriesPoint[]; source: PathSource }

/** Points to aim for across the hold. */
export const PATH_POINTS = { min: 150, max: 400 }
/** How far a candle may sit from the position's own entry or exit price and still count as the same market. */
export const AGREE = 0.01

/** The coarsest interval that still gives at least ~150 points over `span`, never more than ~400 (1m for short holds). */
export function pathInterval(span: number): Interval {
  const fits = INTERVALS.filter((i) => span / i.seconds <= PATH_POINTS.max)
  const enough = fits.filter((i) => span / i.seconds >= PATH_POINTS.min)
  return enough.at(-1) ?? fits[0] ?? INTERVALS[INTERVALS.length - 1]
}

/** Share of the hold shown either side, faintly, so the entry and exit sit inside the chart. */
export const CONTEXT_SHARE = 0.12

const near = (a: number, b: number) => b > 0 && Math.abs(a - b) / b <= AGREE

/** The straight line, the last resort. */
export const straight = (openedAt: number, end: number, entry: number, exit: number): CardPath => ({
  series: [
    { time: openedAt, value: entry },
    { time: Math.max(end, openedAt + 1), value: exit },
  ],
  context: [],
  source: 'straight',
})

/**
 * The path for a hold from `openedAt` to `end` (unix seconds). Candles are stamped at their open; a candle's close
 * belongs at the end of its interval.
 */
export function buildPath(o: {
  candles?: Candle[]
  interval?: Interval
  openedAt: number
  end: number
  entry: number
  exit: number
  /** The book's mark across the hold (read from chain at past blocks, or sampled live by the page). */
  marks?: SeriesPoint[]
  /** The mark either side of the hold, drawn faintly with a mark path. */
  marksContext?: SeriesPoint[]
}): CardPath {
  const { openedAt, end, entry, exit } = o
  const anchors = (inside: SeriesPoint[]) => downsample([{ time: openedAt, value: entry }, ...inside, { time: end, value: exit }], PATH_POINTS.max)
  if (o.candles?.length && o.interval) {
    const iv = o.interval.seconds
    const points = o.candles.map((c) => ({ time: c.time + iv, value: c.close, traded: c.volume > 0 }))
    const inside = points.filter((p) => p.time > openedAt && p.time < end)
    const traded = inside.filter((p) => p.traded)
    // The traded candle closest to each end must agree with the position's own price there.
    const closest = (t: number) => points.filter((p) => p.traded).reduce<(typeof points)[number] | undefined>((best, p) => (!best || Math.abs(p.time - t) < Math.abs(best.time - t) ? p : best), undefined)
    const atEntry = closest(openedAt)
    const atExit = closest(end)
    const agrees = traded.length >= 3 && traded.length >= inside.length / 2 && !!atEntry && !!atExit && near(atEntry.value, entry) && near(atExit.value, exit)
    if (agrees)
      return {
        series: anchors(traded.map(({ time, value }) => ({ time, value }))),
        context: downsample(
          points.filter((p) => p.traded && (p.time <= openedAt || p.time >= end)).map(({ time, value }) => ({ time, value })),
          160,
        ),
        source: 'candles',
      }
  }
  // Marks must cover the hold (no long empty stretch at either end) and agree with the entry and exit.
  const marks = (o.marks ?? []).filter((p) => p.time > openedAt && p.time < end)
  const hold = end - openedAt
  const covers = marks.length >= 10 && marks[0].time - openedAt <= hold * 0.2 && end - marks.at(-1)!.time <= hold * 0.2
  if (covers && near(marks[0].value, entry) && near(marks.at(-1)!.value, exit))
    return { series: anchors(marks), context: downsample(o.marksContext ?? [], 160), source: 'marks' }
  return straight(openedAt, end, entry, exit)
}
