/**
 * The Dojima backend (the labs indexer) as the pages see it: the last good answer per route, kept in memory and in
 * localStorage with the time it was read, and which routes are failing right now. When a route fails or times out
 * the page shows its last good answer marked "as of HH:MM" and keeps retrying; one banner says the backend is down
 * while figures read from the chain still show.
 */
import { useSyncExternalStore } from 'react'

export type Remembered<T> = { at: number; data: T }
const PREFIX = 'dojima:backend:'
const memory = new Map<string, Remembered<unknown>>()

export function remember<T>(key: string, data: T, at = Date.now()) {
  const entry = { at, data }
  memory.set(key, entry)
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(entry))
  } catch {
    /* storage full or blocked: memory still holds it for this visit */
  }
}

export function recall<T>(key: string): Remembered<T> | undefined {
  const m = memory.get(key)
  if (m) return m as Remembered<T>
  try {
    const raw = localStorage.getItem(PREFIX + key)
    if (!raw) return undefined
    const entry = JSON.parse(raw) as Remembered<T>
    if (typeof entry?.at !== 'number') return undefined
    memory.set(key, entry)
    return entry
  } catch {
    return undefined
  }
}

// Which routes are failing, since when, and how many reads in a row have failed.
const failing = new Map<string, number>()
const streak = new Map<string, number>()
// Failing routes whose last good answer is showing in its place.
const servedStale = new Set<string>()
// Routes that answer, but with figures the server itself says are stale (an error, or no scan for too long), with the
// server's own time of its last good scan.
const behindSince = new Map<string, number>()
const listeners = new Set<() => void>()
export type BackendState = { down: boolean; since?: number; stale: boolean; behind: boolean; behindSince?: number }
let snapshot: BackendState = { down: false, stale: false, behind: false }
function changed() {
  const since = failing.size ? Math.min(...failing.values()) : undefined
  const stale = failing.size > 0 && [...failing.keys()].every((r) => servedStale.has(r))
  const behind = behindSince.size > 0
  snapshot = { down: failing.size > 0, since, stale, behind, behindSince: behind ? Math.min(...behindSince.values()) : undefined }
  listeners.forEach((l) => l())
}
/**
 * Records whether a route's latest answer is current by the server's own coverage: `at` (the server's last scan) when
 * it is stale, `undefined` when it is current.
 */
export function markBehind(route: string, at: number | undefined) {
  if (at === undefined) {
    if (behindSince.delete(route)) changed()
    return
  }
  if (behindSince.get(route) === at) return
  behindSince.set(route, at)
  changed()
}
export function markDown(route: string, at = Date.now()) {
  streak.set(route, (streak.get(route) ?? 0) + 1)
  if (failing.has(route)) return
  failing.set(route, at)
  changed()
}
/** A failing route's last good answer is showing in its place. */
export function markStale(route: string) {
  if (servedStale.has(route)) return
  servedStale.add(route)
  changed()
}
export function markUp(route: string) {
  streak.delete(route)
  servedStale.delete(route)
  if (!failing.delete(route)) return
  changed()
}
/** Passes a result through, recording on the page banner whether the server says it is stale. */
export const noteBehind =
  (route: string) =>
  <T extends { behindSince?: number }>(r: T): T => {
    markBehind(route, r.behindSince)
    return r
  }

/** Tests only. */
export function resetBackendState() {
  failing.clear()
  streak.clear()
  servedStale.clear()
  behindSince.clear()
  memory.clear()
  changed()
}

/** The current outage state, outside React (tests). */
export const getBackendState = () => snapshot

/** Whether any backend route is failing right now, since when, and whether every failing route has its last good answer showing. */
export function useBackendDown() {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => snapshot,
    () => snapshot,
  )
}

/** How long a route may take before the page treats it as slow; the load itself gives up later (BACKEND_TIMEOUT_MS). */
export const SLOW_AFTER_MS = 8_000
/** When a load gives up. Some routes are slow after a restart (12-14 s for pool history on 16 Nov), so this is longer. */
export const BACKEND_TIMEOUT_MS = 25_000

/**
 * Runs `load` for a backend route. On success the answer is remembered and the route marked up.
 * - Slow (no answer after SLOW_AFTER_MS): the route is marked down. With a remembered answer, that is returned at
 *   once with `asOf` set, and `late` receives the real answer if it still arrives. With nothing remembered, it keeps
 *   waiting.
 * - Failed (timeout, network error, 5xx): the route is marked down and the last good answer is returned with `asOf`;
 *   with nothing remembered the error is rethrown.
 */
export async function withMemory<T extends object>(
  key: string,
  route: string,
  load: () => Promise<T>,
  { slowAfter = SLOW_AFTER_MS, late }: { slowAfter?: number; late?: (data: T) => void } = {},
): Promise<T & { asOf?: number }> {
  const loading = load().then((data) => {
    remember(key, data)
    markUp(route)
    return data
  })
  loading.catch(() => markDown(route))
  let timer: ReturnType<typeof setTimeout> | undefined
  const SLOW = Symbol('slow')
  const slow = new Promise<typeof SLOW>((ok) => (timer = setTimeout(() => ok(SLOW), slowAfter)))
  try {
    const first = await Promise.race([loading, slow])
    if (first !== SLOW) return first as T
    markDown(route)
    const last = recall<T>(key)
    if (last) {
      markStale(route)
      loading.then((data) => late?.(data)).catch(() => {})
      return { ...last.data, asOf: last.at }
    }
    return await loading
  } catch (e) {
    const last = recall<T>(key)
    if (last) {
      markStale(route)
      return { ...last.data, asOf: last.at }
    }
    throw e
  } finally {
    clearTimeout(timer)
  }
}

/**
 * When the figures showing are from, and why: `behind` when the backend answered but says its data stopped updating
 * at `at`; otherwise the backend is not answering and this is the last good answer, read at `at`.
 */
export type Stamp = { at: number; behind?: boolean }

/** Why the figures are not current, after "As of HH:MM: ". */
export const stampWords = (s: Stamp) => (s.behind ? 'the stats service answers but has not updated since then.' : 'the stats service is not answering. Retrying.')

/**
 * Where a book list came from, in one line: the indexer (current, or "as of" with why), or the chain's last 5,000
 * blocks with why. `full` is the wording for a current indexer answer.
 */
export function bookSourceWords(
  r: { source: 'indexer' | 'chain'; asOf?: number; behindSince?: number; reason?: string; partialFrom?: number } | undefined,
  full: string,
) {
  if (!r) return ''
  if (r.source === 'chain') return `Last 80 minutes, read from the chain${r.reason ? `, because ${r.reason}` : ''}; older entries are not shown.`
  // The server could not read its full index and answered from its own recent window: say so instead of `full`.
  const words =
    r.partialFrom !== undefined
      ? `Showing recent activity only, from block ${r.partialFrom.toLocaleString('en-US')}: the stats service could not read its full history. Older entries are not shown.`
      : full
  const s = stampOf(r)
  return s ? `As of ${asOfTime(s.at)}: ${stampWords(s)} ${words}` : words
}

/** The stamp for a result: the remembered answer's read time first, else the server's last scan if it says it is stale. */
export function stampOf(r?: { asOf?: number; behindSince?: number }): Stamp | undefined {
  if (r?.asOf) return { at: r.asOf }
  if (r?.behindSince) return { at: r.behindSince, behind: true }
  return undefined
}

/** The oldest of several stamps, or undefined when none is set. */
export function oldestStamp(xs: (Stamp | undefined)[]): Stamp | undefined {
  return xs.reduce<Stamp | undefined>((o, x) => (x && (!o || x.at < o.at) ? x : o), undefined)
}

/** "14:05" for a reading from today, "15 Nov, 14:05" for an older one, so a remembered answer from an earlier visit is not read as today's. */
export function asOfTime(at: number, now = Date.now()) {
  const d = new Date(at)
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  if (d.toDateString() === new Date(now).toDateString()) return time
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${time}`
}

/** When to read a failing route again: 5 s, 10 s, 20 s, 40 s, then every minute. */
export function retryAfter(failures: number) {
  return failures > 0 ? Math.min(60_000, 5_000 * 2 ** (failures - 1)) : 60_000
}

/**
 * react-query options for a backend route. No silent retries: the first failure (after the load's own timeout of
 * about 8 s) shows at once, as the last good answer or as a failure; reads then repeat with back-off until the route
 * answers again, with no reload.
 */
export function backendQuery(route: string) {
  return { retry: 0, refetchInterval: () => retryAfter(streak.get(route) ?? 0) }
}
