/**
 * The arithmetic behind the How page's "Try the matching" example, following the queue design
 * (docs/design/synthetic-book-queue.md): longs and shorts match each other at the mid; what is left waits in one
 * queue on one side, and the book rests one RISEx order for exactly that size, unless it is under RISEx's minimum
 * order, in which case it waits for a trader on the other side.
 */
export type MatchSplit = {
  /** Size matched trader to trader, at the mid. */
  matched: number
  /** Size left waiting in the queue. */
  waiting: number
  /** Which side waits: 1 longs, -1 shorts, 0 nothing. */
  side: 1 | -1 | 0
  /** Whether the waiting size rests on RISEx as one order (false when it is under the minimum order). */
  rests: boolean
}

/** Rounds away float noise from slider steps, to the size step. */
const snap = (x: number, step: number) => Number((Math.round(x / step) * step).toFixed((String(step).split('.')[1] ?? '').length))

export function matchSplit(longs: number, shorts: number, minOrder = 0.1, step = 0.001): MatchSplit {
  const l = Math.max(0, snap(longs, step))
  const s = Math.max(0, snap(shorts, step))
  const matched = snap(Math.min(l, s), step)
  const waiting = snap(Math.abs(l - s), step)
  const side = waiting === 0 ? 0 : l > s ? 1 : -1
  return { matched, waiting, side, rests: waiting >= minOrder - 1e-9 }
}
