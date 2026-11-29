// A fetch wrapper that keeps one process inside the RISEx API's per-IP limit and backs off when the API says so.
// RISEx documents 500 requests per 10 s on one page and 200 on another; the default budget here is 100, so a keeper
// sharing an address with an indexer or a browser still leaves room.
//
// Reads (GET) wait for a slot, and a 429 or 503 is retried after the server's Retry-After (or an exponential delay).
// Writes (POST) wait for a slot but are never retried here: an order or cancel whose outcome is unknown must be
// reconciled against the chain by the caller, not sent twice by a transport helper.

export type GateOptions = {
  /** Requests allowed in any 10-second window */
  maxPer10s?: number
  /** Retries of a throttled GET before the response is handed back as it is */
  maxRetries?: number
  log?: (event: string, data?: object) => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  fetcher?: typeof fetch
}

export type ApiGate = {
  fetch: typeof fetch
  /** Milliseconds until the API may be called again; 0 when it is not backing off */
  backoffMs(): number
  stats: { requests: number; throttled: number; waitedMs: number; retries: number }
}

const WINDOW_MS = 10_000

/** Seconds or an HTTP date in Retry-After, as milliseconds; null when absent or unusable. */
export function retryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60_000)
  const date = Date.parse(header)
  return Number.isNaN(date) ? null : Math.min(Math.max(0, date - now), 60_000)
}

export function apiGate(options: GateOptions = {}): ApiGate {
  const max = options.maxPer10s ?? 100
  if (!Number.isSafeInteger(max) || max < 1) throw Error('the API budget must be a positive integer of requests per 10 s')
  const maxRetries = options.maxRetries ?? 2
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const fetcher = options.fetcher ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
  const sent: number[] = []
  let blockedUntil = 0
  let consecutive = 0
  const stats = { requests: 0, throttled: 0, waitedMs: 0, retries: 0 }

  async function slot() {
    for (;;) {
      const t = now()
      while (sent.length && t - sent[0] >= WINDOW_MS) sent.shift()
      const wait = Math.max(blockedUntil - t, sent.length >= max ? sent[0] + WINDOW_MS - t : 0)
      if (wait <= 0) break
      stats.waitedMs += wait
      await sleep(wait)
    }
    sent.push(now())
    stats.requests++
  }

  const gated = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    for (let attempt = 0; ; attempt++) {
      await slot()
      const response = await fetcher(input, init)
      if (response.status !== 429 && response.status !== 503) {
        consecutive = 0
        return response
      }
      stats.throttled++
      consecutive++
      const delay = retryAfterMs(response.headers.get('retry-after'), now()) ?? Math.min(30_000, 1000 * 2 ** Math.min(consecutive - 1, 5))
      blockedUntil = Math.max(blockedUntil, now() + delay)
      options.log?.('api_throttled', { status: response.status, method, backoffMs: delay, consecutive })
      if (method !== 'GET' || attempt >= maxRetries) return response
      stats.retries++
    }
  }) as typeof fetch

  return { fetch: gated, backoffMs: () => Math.max(0, blockedUntil - now()), stats }
}
