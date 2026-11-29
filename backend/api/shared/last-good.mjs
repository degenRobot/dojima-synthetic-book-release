// The last answer Ponder gave per route and query (shared/activity-source.mjs `pick`, kept on the Ponder client in
// shared/ponder.mjs), for when neither Ponder nor a complete scanner can answer.

/**
 * The last answer Ponder gave per route and query (`pick`), for when neither Ponder nor a complete scanner can answer.
 * Bounded three ways: at most `maxEntries` entries and `maxBytes` of answers (JSON length, least recently used out
 * first), and none older than `maxAgeMs` is used.
 */
export const LAST_GOOD_MAX_ENTRIES = 256
export const LAST_GOOD_MAX_BYTES = 8 * 1024 * 1024
export const LAST_GOOD_MAX_AGE_MS = 24 * 60 * 60_000
export function createLastGood({ maxEntries = LAST_GOOD_MAX_ENTRIES, maxBytes = LAST_GOOD_MAX_BYTES, maxAgeMs = LAST_GOOD_MAX_AGE_MS, now = () => Date.now() } = {}) {
  const entries = new Map()
  let bytes = 0
  const drop = (k) => {
    const e = entries.get(k)
    if (!e) return
    bytes -= e.bytes
    entries.delete(k)
  }
  return {
    set(k, value, block) {
      const size = JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))?.length ?? 0
      drop(k)
      if (size > maxBytes) return
      entries.set(k, { value, block, at: now(), bytes: size })
      bytes += size
      while (entries.size > maxEntries || bytes > maxBytes) drop(entries.keys().next().value)
    },
    get(k) {
      const e = entries.get(k)
      if (!e) return null
      if (now() - e.at > maxAgeMs) {
        drop(k)
        return null
      }
      // Most recently used last
      entries.delete(k)
      entries.set(k, e)
      return { value: e.value, block: e.block, at: e.at }
    },
    stats: () => ({ entries: entries.size, bytes, maxEntries, maxBytes, maxAgeMs }),
  }
}
