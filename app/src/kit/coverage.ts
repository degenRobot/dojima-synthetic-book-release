/**
 * How current and how complete a backend answer is, from the `coverage` the labs indexer sends with it. A 200 can
 * still be stale (the scanner stopped, or reports an error) or partial (the flows are still catching up after a
 * restart, or the list does not reach back to the start of the range), and the page must not show those as current.
 *
 * - `/labs/activity`, `/labs/summary`: `coverage { scannedThrough, head, backfilled, lastScanAt, error }`
 * - `/book/pool/flows`: `coverage.flows { caughtUp, scannedThrough, head, lastSyncAt, error, truncated, completeFrom }`,
 *   and possibly a top-level `complete: false`
 * - `/book/pool/history`: `coverage.history { lastSampleAt, error }`
 *
 * A response with no coverage at all (an older indexer) counts as complete and current.
 *
 * Age is measured against the server's own clock, `coverage.now` (ms), when the response carries it, so a device
 * clock that runs fast or slow does not make current figures look stale; without it, the browser's clock.
 *
 * When Ponder cannot answer, an activity or book route may still answer 200 with:
 * - `coverage.source: "ponder-last"`, `ponderAt`, `ponderAgeMs`: Ponder's last good answer. Stale, as of `ponderAt`.
 * - `coverage.partial: true`, `fromBlock`: the scanner's own window only. Not complete: recent activity only.
 */

/** A scan or sync older than this means the figures have stopped updating. */
export const ACTIVITY_STALE_MS = 2 * 60_000
export const FLOWS_STALE_MS = 2 * 60_000
/** History is sampled every 5 minutes, so it may be older before it counts as stale. */
export const HISTORY_STALE_MS = 15 * 60_000

export type Coverage = {
  /** The server's own time of its last scan, sync or sample (ms). */
  at?: number
  /** The error the server reports for this data, if any. */
  error?: string
  /** `error` is set, or `at` is older than the route's limit: the figures are not current. */
  stale: boolean
  /** False while the server is still catching up: totals are partial. */
  complete: boolean
  scannedThrough?: number
  head?: number
  /** The list or total does not go back to the start of the range. */
  truncated: boolean
  /** When the data is complete from (unix seconds). */
  completeFrom?: number
  /** The server answered from its own partial window only (`coverage.partial`): recent activity from this block. */
  partialFrom?: number
}

export const FULL: Coverage = { stale: false, complete: true, truncated: false }

type Raw = Record<string, unknown> | undefined

const num = (v: unknown) => {
  if (v === null || v === undefined || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}
/** Milliseconds, whether the server sent seconds or milliseconds. */
const ms = (v: unknown) => {
  const n = num(v)
  return n === undefined || n <= 0 ? undefined : n < 1e12 ? n * 1000 : n
}
const text = (v: unknown) => (typeof v === 'string' && v ? v : v && typeof v === 'object' ? JSON.stringify(v) : undefined)
const obj = (v: unknown): Raw => (v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined)

/** The server's current time from `coverage.now` when sent, else the given (browser) time. */
export function clockOf(body: unknown, now: number) {
  return ms(obj(obj(body)?.coverage)?.now) ?? now
}

function build(at: number | undefined, error: string | undefined, limit: number, now: number, rest: Partial<Coverage> = {}): Coverage {
  return { ...FULL, ...rest, at, error, stale: !!error || (at !== undefined && now - at > limit) }
}

/**
 * `/labs/activity`, `/labs/summary` and the book routes (`/book*`). Ponder's last good answer (`ponder-last`)
 * is stale as of `ponderAt` (or `now - ponderAgeMs`), whatever the scanner's own last scan; a partial answer is not
 * complete and says from which block.
 */
export function activityCoverage(body: unknown, now = Date.now()): Coverage {
  const c = obj(obj(body)?.coverage)
  if (!c) return FULL
  const clock = clockOf(body, now)
  const partial = c.partial === true
  const rest = {
    complete: c.backfilled !== false && !partial,
    scannedThrough: num(c.scannedThrough),
    head: num(c.head),
    truncated: c.truncated === true,
    completeFrom: num(c.completeFrom),
    partialFrom: partial ? num(c.fromBlock) : undefined,
  }
  if (c.source === 'ponder-last') {
    const age = num(c.ponderAgeMs)
    const at = ms(c.ponderAt) ?? (age !== undefined ? clock - age : undefined)
    return { ...FULL, ...rest, at, error: text(c.error), stale: true }
  }
  return build(ms(c.lastScanAt), text(c.error), ACTIVITY_STALE_MS, clock, rest)
}

/** `/book/pool/flows`: not complete while `caughtUp` is false or the top level says `complete: false`. */
export function flowsCoverage(body: unknown, now = Date.now()): Coverage {
  const b = obj(body)
  const f = obj(obj(b?.coverage)?.flows)
  const incomplete = b?.complete === false || f?.caughtUp === false
  if (!f) return incomplete ? { ...FULL, complete: false } : FULL
  return build(ms(f.lastSyncAt), text(f.error), FLOWS_STALE_MS, clockOf(body, now), {
    complete: !incomplete,
    scannedThrough: num(f.scannedThrough),
    head: num(f.head),
    truncated: f.truncated === true,
    completeFrom: num(f.completeFrom),
  })
}

/** `/book/pool/history`: its last sample and error. */
export function historyCoverage(body: unknown, now = Date.now()): Coverage {
  const h = obj(obj(obj(body)?.coverage)?.history)
  if (!h) return FULL
  return build(ms(h.lastSampleAt), text(h.error), HISTORY_STALE_MS, clockOf(body, now))
}

/** "block 1,200 of 1,500", or "" when the server did not say. */
export function scannedWords(c: Coverage) {
  if (c.scannedThrough === undefined) return ''
  const n = (x: number) => x.toLocaleString('en-US')
  return c.head !== undefined ? `block ${n(c.scannedThrough)} of ${n(c.head)}` : `block ${n(c.scannedThrough)}`
}

/** "12 Nov 2026" for a unix-seconds time. */
export function dayOf(t: number) {
  return new Date(t * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}
