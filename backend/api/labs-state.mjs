// Read-only book data, cached briefly so concurrent callers share RPC requests.
import { readFileSync } from 'node:fs'
import { createPublicClient, http } from 'viem'
import { TESTNET_CHAIN_ID } from '@dojima/book-sdk'
import { PERPS_PLACE_SELECTOR, jsonSafe, readOrderRole } from '@dojima/book-sdk/state'
import { bookReader, bookStateRoute, bookTarget, btcBookTarget } from './book/state.mjs'
import { createPoolNow, historyBooks } from './book/history.mjs'

/** The contracts the state routes read, from the same ledger file the activity index uses. */
export function labsTargets(file) {
  const ledger = JSON.parse(readFileSync(file, 'utf8'))
  if (ledger?.chainId !== TESTNET_CHAIN_ID) throw Error(`addresses: chainId ${ledger?.chainId}, expected ${TESTNET_CHAIN_ID}`)
  return { book: bookTarget(ledger), btcBook: btcBookTarget(ledger), books: historyBooks(ledger) }
}

/**
 * Chain reads behind a time-to-live cache with in-flight sharing, so a page that asks for the same account five
 * times costs one multicall. `client` is a viem public client.
 */
export function createLabsReader(targets, client, ttlMs = 2000, now = () => Date.now()) {
  const cache = new Map()
  let lastSweep = now()
  const cached = (key, ttl, load) => {
    const t = now()
    // Expired entries go at most once a second; keys such as `traders:<set>` would otherwise pile up for good
    if (t - lastSweep >= 1000) {
      lastSweep = t
      for (const [k, v] of cache) if (t - v.at >= v.ttl) cache.delete(k)
    }
    const hit = cache.get(key)
    if (hit && t - hit.at < ttl) return hit.value
    const value = load()
    cache.set(key, { at: t, ttl, value })
    value.catch(() => cache.delete(key))
    return value
  }
  const book = bookReader(targets.book, client, cached, ttlMs)
  return {
    // The ETH book's reads at the top level, as before; every book by market in `books`
    ...book,
    books: { ETH: book, ...(targets.btcBook ? { BTC: bookReader(targets.btcBook, client, cached, ttlMs, 'BTC:') } : {}) },
    poolNow: createPoolNow(targets.books ?? [], client, cached, ttlMs),
    cacheSize: () => cache.size,
    readiness: () =>
      cached('readiness', ttlMs, async () => {
        const out = {}
        if (targets.book) {
          const b = await book.bookSuite()
          out.syntheticBook = await readOrderRole(client, { caller: b.book, target: b.perps, selector: PERPS_PLACE_SELECTOR })
        }
        return out
      }),
  }
}

export function labsReaderFromEnv(env, labsConfig, client = null) {
  if (!labsConfig || !env.LABS_ADDRESSES) return null
  return createLabsReader(labsTargets(env.LABS_ADDRESSES), client ?? createPublicClient({ transport: http(labsConfig.rpc, { timeout: 12_000 }) }), Number(env.LABS_STATE_TTL_MS ?? 2000))
}

/** GET /labs/readiness: whether RISEx's order role 14 has reached the contracts that place orders on-chain. */
async function readinessRoute(parts, { reader, ok }) {
  if (parts.length !== 2) return undefined
  const [roles, book] = await Promise.all([reader.readiness(), reader.book().catch(() => null)])
  const queueBook = book && { opensPaused: book.params.opensPaused, queueSide: book.queue.side, restingOrder: book.openOrders === null ? null : book.openOrders > 0n }
  return ok({
    orderRole: 14,
    // `ready` flips the block RISE grants the role; nothing on our side needs a deploy or a restart
    syntheticBook: roles.syntheticBook ? { ...roles.syntheticBook, ...(queueBook ?? { opensPaused: null, queueSide: null, restingOrder: null }) } : null,
  })
}

/** The second path segment under /labs picks the product. */
const ROUTES = {
  // Shared
  readiness: (u, parts, ctx) => readinessRoute(parts, ctx),
  // Synthetic book: /labs/book, /labs/book/{queue,fills,traders,traders/0x…,sim,pool/history,pool/flows,pool/episodes}
  book: (u, parts, ctx) => bookStateRoute(u, parts, ctx),
}

/**
 * GET /book/readiness, /book,
 * /labs/book/queue, /labs/book/fills, /labs/book/traders[/0x…], /labs/book/sim, /labs/book/pool/{history,flows,episodes}. Returns undefined for any other path, else a promise of { status, body }.
 * Account and trader lists come from the activity index, so they are complete only once it has backfilled.
 */
/** Longest a /labs state route may take before it answers 504, well under Fly's 5-second check timeout */
export const ROUTE_DEADLINE_MS = 4000

export function labsStateRoute(u, c, s, reader, history = null, flows = null, deadlineMs = Number(process.env.LABS_ROUTE_DEADLINE_MS ?? ROUTE_DEADLINE_MS), ponder = null) {
  const parts = u.pathname.split('/').filter(Boolean)
  if (parts[0] !== 'labs' || !Object.hasOwn(ROUTES, parts[1])) return undefined
  if (!c || !s || !reader) return Promise.resolve({ status: 404, body: { error: 'Testnet state is off; set LABS_ADDRESSES and RISEX_NETWORK=testnet' } })
  // `now` is the server's clock, so a client judges the age of lastScanAt, lastSyncAt and lastSampleAt against it
  const coverage = { now: Date.now(), scannedThrough: s.scannedThrough, head: s.head, backfilled: s.backfilled, lastScanAt: s.lastScanAt, error: s.error }
  const ok = (body) => ({ status: 200, body: jsonSafe({ coverage, ...body }) })
  const run = async () => (await ROUTES[parts[1]](u, parts, { s, reader, ok, coverage, history, flows, ponder })) ?? { status: 404, body: { error: 'Not found' } }
  // The upstream message can carry an RPC URL, so it is never returned. A read that takes longer than the deadline
  // answers 504 with the coverage; the reads it started finish in the background within their own limits
  let timer
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: 504, body: { error: `Chain read took longer than ${deadlineMs / 1000}s; try again`, coverage } }), deadlineMs)
  })
  const answer = run().catch(() => ({ status: 502, body: { error: 'Chain read failed; try again', coverage } }))
  return Promise.race([answer, deadline]).finally(() => clearTimeout(timer))
}
