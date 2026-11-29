// Testnet experiments activity: every catalog event of the four RISE testnet experiments, kept in memory.
// Enabled with LABS_ADDRESSES (path to the ledger's addresses.json) on RISEX_NETWORK=testnet. It backfills from each
// contract's deploy block in RPC-sized spans, then tails the chain head. Nothing here signs or writes.
import { readFileSync, statSync } from 'node:fs'
import { createPublicClient, http } from 'viem'
import { MAX_LOG_SPAN, TESTNET_CHAIN_ID, compareActivity, decodeActivity, labsSources, marketSources, usdc6, wad } from '@dojima/book-sdk'
import { labsRpcUrls } from './shared/rpc.mjs'
import { HISTORY, newest, ownActivity, pick, unavailableRes, withSource } from './shared/activity-source.mjs'
import { UNAVAILABLE_WINDOW_MS } from './shared/ponder.mjs'

export const LABS_MAX_ITEMS = 20_000
/**
 * The cap of each other market's book list (`s.markets.BTC`). Its own, so a BTC book that logs some 4,500 events a day
 * neither trims the ETH book and the small experiments out of the main list nor is trimmed by them; at today's rate
 * the BTC list holds about the last four days. Ponder's activity table keeps everything.
 */
export const LABS_MARKET_MAX_ITEMS = 20_000
/** Blocks behind the head the scans stop at, so a node a few blocks behind cannot make them skip blocks for good */
export const HEAD_LAG = 5n

/** The block a scan may read up to: `lag` behind the head, never behind what was already scanned. */
export function safeHead(head, lag = HEAD_LAG) {
  const h = BigInt(head) - BigInt(lag)
  return h > 0n ? h : 0n
}

/**
 * How far back our own scanners start: the newest LABS_SCAN_WINDOW_BLOCKS blocks (default 691,200, 8 days at one
 * block a second), well inside the testnet RPCs' 30 days, so a scan never asks for a pruned block (error 4444). A
 * windowed list is `trimmed` from the start: it answers questions about the newest rows, never ones that need the whole
 * history, which Ponder holds (docs/design/after-rpc-pruning.md). 0 scans from each source's start, as before.
 */
export const SCAN_WINDOW_BLOCKS = 691_200n
export function scanWindow(env = process.env) {
  const raw = env.LABS_SCAN_WINDOW_BLOCKS
  if (raw === undefined || raw === '') return SCAN_WINDOW_BLOCKS
  if (!/^\d+$/.test(raw)) throw Error(`LABS_SCAN_WINDOW_BLOCKS="${raw}" must be a whole number of blocks (0 for no window)`)
  return BigInt(raw)
}

/** Where a first scan starts: the earliest source, or the window's start when that is later */
export function windowStart(earliest, head, window) {
  if (!window || window <= 0n) return earliest
  const w = head > window ? head - window : 0n
  return w > earliest ? w : earliest
}

export function labsConfig(env = process.env, network) {
  const file = env.LABS_ADDRESSES || ''
  if (!file) return null
  if (network.chainId !== TESTNET_CHAIN_ID) throw Error('LABS_ADDRESSES needs RISEX_NETWORK=testnet')
  const ledger = JSON.parse(readFileSync(file, 'utf8'))
  const urls = labsRpcUrls(env, network.rpc)
  return {
    sources: labsSources(ledger),
    // Books of other markets (the BTC book): scanned with the rest, kept in their own lists
    markets: Object.groupBy(marketSources(ledger), (x) => x.market),
    rpc: urls.primary,
    rpcFallback: urls.fallback,
    headLag: BigInt(env.LABS_HEAD_LAG ?? HEAD_LAG),
    interval: Number(env.LABS_POLL_MS ?? 4000),
    concurrency: Math.max(1, Number(env.LABS_CONCURRENCY ?? 4)),
    scanWindow: scanWindow(env),
    keeperJournal: env.KEEPER_JOURNAL || '',
    keeperMode: env.KEEPER_MODE || '',
  }
}

const sourceInfo = (s) => ({ experiment: s.experiment, contract: s.contract, ...(s.market ? { market: s.market } : {}), address: s.address, fromBlock: s.fromBlock.toString() })

/**
 * The scanner's state. `items` is the main list: every experiment and the ETH book, newest first, at most
 * LABS_MAX_ITEMS. `markets.BTC` is the BTC book's list, the same shape with its own cap. One scan fills both.
 */
export function emptyLabs(c) {
  return {
    items: [],
    ids: new Set(),
    // Set once the main list has dropped its oldest items at LABS_MAX_ITEMS (each market's list has its own)
    trimmed: false,
    markets: Object.fromEntries(Object.entries(c.markets ?? {}).map(([m, xs]) => [m, { items: [], ids: new Set(), trimmed: false, sources: xs.map(sourceInfo) }])),
    scannedThrough: null,
    head: null,
    backfilled: false,
    lastScanAt: null,
    lastSuccessAt: null,
    error: null,
    sources: c.sources.map(sourceInfo),
  }
}

/** Every source the scan reads: the main list's and each market's */
const allSources = (c) => [...c.sources, ...Object.values(c.markets ?? {}).flat()]

/** New items into a list (deduplicated, newest first, cut at `max`), as a new list */
function merge(list, fresh, max) {
  const items = [...list.items]
  const ids = new Set(list.ids)
  for (const item of fresh) {
    if (ids.has(item.id)) continue
    ids.add(item.id)
    items.push(item)
  }
  items.sort(compareActivity)
  if (items.length <= max) return { ...list, items, ids }
  items.length = max
  // The ids of dropped items would otherwise stay in memory for good. `trimmed`: the list no longer holds its whole
  // history, so a question about all of it (counts, every trader, every account) cannot be answered from it.
  // `capped`: it dropped rows at the cap, so it is whole only from its oldest kept item, whatever the scan window says
  return { ...list, items, ids: new Set(items.map((i) => i.id)), trimmed: true, capped: true }
}

/** Runs `fn` over the spans with at most `limit` in flight; results keep span order. */
async function pooled(spans, limit, fn) {
  const out = new Array(spans.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, spans.length) }, async () => {
      while (next < spans.length) {
        const i = next++
        out[i] = await fn(spans[i])
      }
    }),
  )
  return out
}

export function spans(from, to, size = MAX_LOG_SPAN) {
  const out = []
  for (let s = from; s <= to; s += size) out.push([s, s + size - 1n < to ? s + size - 1n : to])
  return out
}

/**
 * One refresh: everything from the last scanned block (or the earliest deploy) to `headLag` blocks behind the head.
 * A failure anywhere keeps the cursor where it was, so the same blocks are read again on the next pass.
 */
export async function syncLabs(c, s, client = createPublicClient({ transport: http(c.rpc) })) {
  try {
    const chainId = await client.getChainId()
    if (chainId !== TESTNET_CHAIN_ID) throw Error(`RPC is chain ${chainId}, expected ${TESTNET_CHAIN_ID}`)
    const latest = await client.getBlockNumber({ cacheTime: 0 })
    const head = safeHead(latest, c.headLag ?? HEAD_LAG)
    const sources = allSources(c)
    const earliest = sources.reduce((m, x) => (x.fromBlock < m ? x.fromBlock : m), head)
    const first = s.scannedThrough === null ? windowStart(earliest, head, c.scanWindow ?? 0n) : null
    const start = first ?? BigInt(s.scannedThrough) + 1n
    // Nothing new, or a node behind what was already read: the cursor stays
    if (start > head) return { ...s, head: Number(latest), lastScanAt: Date.now(), lastSuccessAt: Date.now(), error: null }
    const byAddress = new Map(sources.map((x) => [x.address.toLowerCase(), x]))
    const batches = await pooled(spans(start, head), c.concurrency, async ([from, to]) => {
      const live = sources.filter((x) => x.fromBlock <= to)
      if (!live.length) return []
      return client.getLogs({ address: live.map((x) => x.address), fromBlock: from, toBlock: to })
    })
    const fresh = { main: [] }
    for (const log of batches.flat()) {
      const src = byAddress.get(log.address.toLowerCase())
      const item = src && decodeActivity(log, src)
      if (!item) continue
      const list = src.market && src.market !== 'ETH' ? src.market : 'main'
      ;(fresh[list] ??= []).push(item)
    }
    // A first scan that starts inside the window holds only the newest blocks: trimmed from the start, from that block
    const windowed = first !== null && first > earliest ? { windowFrom: Number(first) } : null
    const main = merge({ items: s.items, ids: s.ids, trimmed: s.trimmed === true || windowed !== null, capped: s.capped === true }, fresh.main, LABS_MAX_ITEMS)
    const markets = Object.fromEntries(Object.entries(s.markets ?? {}).map(([m, list]) => [m, merge({ ...list, trimmed: list.trimmed === true || windowed !== null }, fresh[m] ?? [], LABS_MARKET_MAX_ITEMS)]))
    return { ...s, ...(windowed ?? {}), items: main.items, ids: main.ids, trimmed: main.trimmed === true, capped: main.capped === true, markets, scannedThrough: Number(head), head: Number(latest), backfilled: true, lastScanAt: Date.now(), lastSuccessAt: Date.now(), error: null }
  } catch (e) {
    return { ...s, error: 'Testnet activity refresh failed; the last scanned block is kept', lastScanAt: Date.now() }
  }
}

function keeperStatus(c) {
  if (!c.keeperJournal) return { exposed: false, mode: c.keeperMode || null, note: 'The keeper has no heartbeat endpoint; set KEEPER_JOURNAL to report its journal write time.' }
  try {
    const st = statSync(c.keeperJournal)
    return { exposed: true, mode: c.keeperMode || null, lastJournalWrite: st.mtime.toISOString() }
  } catch {
    return { exposed: false, mode: c.keeperMode || null, note: 'KEEPER_JOURNAL is set but the file is missing.' }
  }
}

/**
 * One data set's freshness: its last success, how old that is, its last error, and whether it is stale (no success
 * within `maxAgeMs`; before the first success the age counts from `startedAt`). A single failed pass is not stale:
 * the loops back off and retry, and only a success that stops coming makes the set unhealthy.
 */
export function freshness(name, { lastSuccessAt = null, error = null } = {}, maxAgeMs, now, startedAt) {
  const since = lastSuccessAt ?? startedAt ?? now
  const ageMs = lastSuccessAt === null ? null : now - lastSuccessAt
  return { name, lastSuccessAt, ageMs, maxAgeMs, error, stale: now - since > maxAgeMs }
}

/**
 * Whether the testnet data sets are doing their job now. The activity index must have backfilled and refreshed within
 * 3 polls plus 30 s. With `extra`, also each book's flows scan (3 syncs plus 60 s) and pool history sampler (2 samples
 * plus 60 s), and which RPC endpoint the labs lanes use. A process whose loops have stalled keeps answering, so the
 * age of the last success is what tells a stalled data set from a live one. Cheap: no chain reads.
 */
export function labsLiveness(c, s, now = Date.now(), extra = {}) {
  const startedAt = extra.startedAt ?? null
  const reasons = []
  if (!s.backfilled) reasons.push(s.error ?? 'the backfill has not completed')
  const datasets = []
  const success = s.lastSuccessAt ?? (s.error ? null : s.lastScanAt) ?? null
  const activity = freshness('activity', { lastSuccessAt: success, error: s.error }, 3 * c.interval + 30_000, now, startedAt)
  datasets.push(activity)
  if (s.backfilled && activity.stale) reasons.push(`activity: no successful refresh for ${Math.round((now - (success ?? startedAt ?? now)) / 1000)}s; the refresh loop has stalled or the RPC is not answering`)
  if (extra.flows) {
    const max = 3 * (extra.flows.syncMs ?? 10_000) + 60_000
    for (const b of extra.flows.books) {
      const h = extra.flows.health()
      const d = { ...freshness(`flows ${b.market}`, h, max, now, startedAt), caughtUp: h.caughtUp, scannedThrough: h.scannedThrough }
      datasets.push(d)
      if (d.stale) reasons.push(`${d.name}: no successful scan for over ${Math.round(max / 1000)}s`)
    }
  }
  if (extra.history) {
    const max = 2 * (extra.history.sampleMs ?? 300_000) + 60_000
    for (const b of extra.history.books) {
      const h = extra.history.health(b.market)
      const d = { ...freshness(`history ${b.market}`, h, max, now, startedAt), backfillDone: h.backfillDone, gaps: h.gaps }
      datasets.push(d)
      if (d.stale) reasons.push(`${d.name}: no successful sample for over ${Math.round(max / 1000)}s`)
    }
  }
  // The Ponder lane (shared/ponder.mjs): always reported; it counts toward health only while it serves a data set
  if (extra.ponder) {
    const d = extra.ponder.health()
    datasets.push(d)
    // Stale for long, mismatching, or not comparable (shared/ponder.mjs, `ponderFaults`)
    reasons.push(...(extra.ponder.faults?.() ?? []))
  }
  // Not a data fault, but something a person should see to: they do not change `healthy` or the status code
  const warnings = []
  const sim = extra.sim?.()
  if (sim?.configured && sim.funderLow === true) {
    const b = sim.funderBalances ?? {}
    const usdc = (v) => (v === undefined || v === null ? '?' : usdc6(v))
    const eth = (v) => (v === undefined || v === null ? '?' : `${wad(v, 5)} ETH`)
    const what = [b.usdcLow ? `USDC ${usdc(b.usdc)} for ${usdc(b.wantedUsdc)} wanted` : null, b.gasLow ? `gas ${eth(b.gas)} for ${eth(b.wantedGas)} wanted` : null].filter(Boolean)
    warnings.push(`sim-traders: the funder is low${what.length ? ` (${what.join('; ')})` : ''}; top it up, or the simulated wallets stop being refilled`)
  }
  // Ponder's handlers filled in a value they should have read (the expected kind, the ETH book's tradeFeeBps() before
  // it existed, is not counted): its tables may hold a guess. The comparison marks those rounds as mismatching too
  // Routes answered 503 `unavailable` lately, while Ponder was ready: a warning with the count and the routes (a real
  // outage, Ponder not ready or behind, is already a reason)
  const unavailable = extra.ponder?.health?.().unavailable
  const recent = Object.entries(unavailable?.by ?? {}).filter(([, u]) => now - u.lastAt < UNAVAILABLE_WINDOW_MS)
  if (recent.length) warnings.push(`ponder: ${recent.reduce((n, [, u]) => n + u.count, 0)} request(s) answered 503 unavailable in the last ${UNAVAILABLE_WINDOW_MS / 60_000} minutes (${recent.map(([d, u]) => `${d} ${u.count}`).join(', ')}): neither Ponder nor our own index could answer them (${unavailable.lastReason ?? 'see the route'})`)
  const other = extra.ponder?.health?.().readFallbacksOther
  if (other > 0) warnings.push(`ponder: ${other} value(s) in Ponder's tables were filled in by a fallback rather than read from the chain; see datasets.ponder.readFallbacks and Ponder's read_fallback table`)
  const age = success === null ? null : now - success
  // Our own index holds only the newest blocks (docs/design/after-rpc-pruning.md): green does not mean a full fallback.
  // Said here, not as a warning: scripts/check-health.sh fails on any warning, and this is the normal state
  const scanWindow =
    s.windowFrom !== undefined && s.windowFrom !== null
      ? { fromBlock: s.windowFrom, note: "our own index holds these blocks only: routes that need the whole history (summary, trader, queue and account lists, all-time flows) fall back to Ponder's last answers, then 503" }
      : null
  return {
    ...(scanWindow ? { scanWindow } : {}),
    ...(extra.ponder ? { sources: Object.fromEntries(Object.entries(extra.ponder.sources).filter(([k]) => k !== 'invalid')) } : {}),
    healthy: reasons.length === 0,
    status: reasons.length === 0 ? 'ok' : !s.backfilled && !s.error ? 'starting' : 'degraded',
    reasons,
    warnings,
    lastScanAgeMs: age,
    datasets,
    rpc: extra.rpc?.status() ?? { using: 'primary', endpoint: (() => { try { return new URL(c.rpc).host } catch { return null } })() },
  }
}

const EXPERIMENT = /^syntheticBook$/

/** GET /labs/{health,summary,activity}; returns undefined for any other path. */
export function labsRoute(u, c, s, now = Date.now(), extra = {}) {
  if (!u.pathname.startsWith('/labs/')) return undefined
  if (!c || !s) return { status: 404, body: { error: 'Testnet activity is off; set LABS_ADDRESSES and RISEX_NETWORK=testnet' } }
  // `now` is the server's clock, so a client judges the age of lastScanAt against it rather than its own
  const coverage = { now, scannedThrough: s.scannedThrough, head: s.head, backfilled: s.backfilled, lastScanAt: s.lastScanAt, error: s.error, sources: s.sources }
  if (u.pathname === '/labs/activity' || u.pathname === '/labs/summary') {
    const q = indexQuery(u)
    if (q.error) return { status: 400, body: { error: q.error } }
  }
  if (u.pathname === '/labs/health') {
    const liveness = labsLiveness(c, s, now, extra)
    return { status: liveness.healthy ? 200 : 503, body: { ...liveness, coverage, keeper: keeperStatus(c) } }
  }
  if (u.pathname === '/labs/summary') return { status: 200, body: { coverage, summary: ownActivity(s).summary(), keeper: keeperStatus(c) } }
  if (u.pathname === '/labs/activity') return { status: 200, body: { coverage, items: ownActivity(s).feed(indexQuery(u).params) } }
  return { status: 404, body: { error: 'Not found' } }
}

/**
 * The checks of /labs/activity and /labs/summary, with no index work: `{ error }` for a 400, else `{ params }` (the
 * feed's filters). The feed and the summary are the main list's: every experiment and the ETH book. `market=ETH` (or
 * empty) asks for exactly that; any other market is refused rather than quietly answered with the main list.
 */
export function indexQuery(u) {
  const market = (u.searchParams.get('market') || 'ETH').toUpperCase()
  if (market === 'BTC') return { error: `${u.pathname} does not include the BTC book; its events are on /labs/book, /labs/book/fills, /labs/book/queue and /labs/book/traders with market=BTC` }
  if (market !== 'ETH') return { error: 'market must be ETH (the feed and summary hold no other market)' }
  if (u.pathname !== '/labs/activity') return { params: {} }
  const experiment = u.searchParams.get('experiment')
  const account = u.searchParams.get('account')?.toLowerCase()
  const limit = Number(u.searchParams.get('limit') ?? 50)
  const era = u.searchParams.get('era')
  if (experiment && !EXPERIMENT.test(experiment)) return { error: 'Unknown experiment' }
  if (era && !['v0', 'queue'].includes(era)) return { error: 'era must be v0 or queue' }
  if (account && !/^0x[0-9a-f]{40}$/.test(account)) return { error: 'Invalid account' }
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) return { error: 'limit must be 1 to 500' }
  const raw = u.searchParams.get('cursor')
  if (raw === null) return { params: { experiment, account, era, limit } }
  // A later page: the first page's block and filters come from the cursor; filters sent beside it must be the same
  const cur = decodeCursor(raw)
  if (!cur) return { error: 'cursor is not one this server gave; start again from the first page' }
  const sent = { experiment, account, era }
  for (const k of ['experiment', 'account', 'era']) if (sent[k] && sent[k] !== cur.f[k]) return { error: 'cursor belongs to other filters; send it alone (with limit), or with the filters of its first page' }
  return { params: { ...cur.f, limit, toBlock: cur.b, before: cur.at, hash: cur.h } }
}

/**
 * The `next` cursor of a /labs/activity page: the first page's block `b` (every later page is cut there, so events
 * indexed meanwhile never shift a page), that block's hash `h` (null when it could not be read; a later page checks it
 * to see the chain was not reorganised under it), the last item's position `at` ([block, logIndex]) and the filters
 * `f`. Opaque to clients: base64url JSON.
 */
export function encodeCursor({ b, h, at, f }) {
  return Buffer.from(JSON.stringify({ v: 1, b, h, at, f: { experiment: f.experiment ?? null, account: f.account ?? null, era: f.era ?? null } })).toString('base64url')
}

/** A cursor `encodeCursor` made, checked field by field; null for anything else */
export function decodeCursor(raw) {
  let c
  try {
    c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  const block = (n) => Number.isSafeInteger(n) && n >= 0
  if (!c || c.v !== 1 || !block(c.b) || !(c.h === null || /^0x[0-9a-f]{64}$/.test(c.h))) return null
  if (!Array.isArray(c.at) || c.at.length !== 2 || !block(c.at[0]) || !block(c.at[1]) || c.at[0] > c.b) return null
  const f = c.f ?? {}
  if (f.experiment !== null && !EXPERIMENT.test(f.experiment ?? '')) return null
  if (f.account !== null && !/^0x[0-9a-f]{40}$/.test(f.account ?? '')) return null
  if (f.era !== null && !['v0', 'queue'].includes(f.era)) return null
  return { b: c.b, h: c.h, at: c.at, f: { experiment: f.experiment, account: f.account, era: f.era } }
}

/**
 * The hash of a block by number, from `client`, for the cursors of /labs/activity: the last `max` answers kept (a
 * hash at a block, once read, does not change unless the chain reorganises, which is what the check looks for, so a
 * page's check reads afresh). `read(n, { fresh: true })` skips the cache. Throws when the RPC does not answer.
 */
export function blockHashReader(client, max = 256) {
  const cache = new Map()
  return async (n, { fresh = false } = {}) => {
    if (!fresh && cache.has(n)) return cache.get(n)
    const { hash } = await client.getBlock({ blockNumber: BigInt(n) })
    if (cache.size >= max) cache.delete(cache.keys().next().value)
    cache.set(n, hash)
    return hash
  }
}

/**
 * /labs/activity and /labs/summary from the source their switches name (LABS_FEED_SOURCE, LABS_SUMMARY_SOURCE). The
 * request is checked first (the same 400s either way). Switched to Ponder, Ponder is asked first and the scanner's
 * answer is built only when Ponder cannot give one (`pick`): the summary needs the whole history (HISTORY), the feed
 * its newest `limit` items. Switched to own, the scanner answers as before. Returns undefined for any other path, else
 * a promise of { status, body } with `coverage.source`; 503 `unavailable` when no source can answer completely.
 */
export function labsIndexRoute(u, c, s, now = Date.now(), extra = {}) {
  if (u.pathname !== '/labs/activity' && u.pathname !== '/labs/summary') return undefined
  if (!c || !s) return Promise.resolve(labsRoute(u, c, s, now, extra))
  const q = indexQuery(u)
  if (q.error) return Promise.resolve({ status: 400, body: { error: q.error } })
  const ponder = extra.ponder ?? null
  const summary = u.pathname === '/labs/summary'
  const coverage = { now, scannedThrough: s.scannedThrough, head: s.head, backfilled: s.backfilled, lastScanAt: s.lastScanAt, error: s.error, sources: s.sources }
  // Switched to own, `pick` answers from the scanner and labels an answer it cannot give completely as partial
  const ctx = { ponder, s, key: `${u.pathname}${u.search}` }
  const answer = (r, body) => (r.unavailable ? unavailableRes(coverage, r) : withSource({ status: 200, body }, r))
  if (summary) return pick('summary', ctx, (p) => p.summary(), (o) => o.summary(), HISTORY).then((r) => answer(r, { coverage, summary: r.value, keeper: keeperStatus(c) }))
  return feedPage(q.params, { ctx, s, coverage, extra, answer })
}

/**
 * One page of /labs/activity. Every page says the block it is cut at (`page.block`: Ponder's block, or how far the
 * scanner has read) and carries `page.next`, a cursor, only when older rows exist (it asks for `limit + 1`). A later
 * page (`cursor=`) is cut at the first page's block with its filters, so rows indexed between pages never shift or
 * repeat one. If the chain was reorganised at or below that block since, the page is a 409 and the client starts
 * again; `page.reorgChecked` is false when the hash could not be compared. A partial answer (the scanner, short of
 * the oldest rows) has no next: it cannot say what lies beyond.
 */
async function feedPage(params, { ctx, s, coverage, extra, answer }) {
  const { limit, toBlock = null, before = null, hash = null } = params
  const later = toBlock !== null
  const ask = { experiment: params.experiment, account: params.account, era: params.era, limit: limit + 1, toBlock, before }
  // The scanner answers a later page only once it has read past the page's last item (Ponder may be ahead of it); short
  // of it, what it holds is not even a partial answer, since it lacks the newest rows of the page, not the oldest
  const enough = newest(limit + 1, (v) => v.length)
  const readPast = !later || (s.scannedThrough ?? -1) >= before[0]
  const complete = readPast ? enough : () => false
  // The hash check runs beside the read: a reorganised chain fails the page whatever source answered
  const check = later && hash && extra.blockHash ? extra.blockHash(toBlock, { fresh: true }).then((h) => h, () => null) : Promise.resolve(null)
  const [r, now] = await Promise.all([pick('feed', ctx, (p) => p.feed(ask), (o) => o.feed(ask), complete, { atBlock: toBlock, ...(readPast ? {} : { allowPartial: false }) }), check])
  if (now !== null && now !== hash) return { status: 409, body: { error: `the chain was reorganised at or below block ${toBlock} since this cursor's first page; start again from the first page`, code: 'cursor_reorged' } }
  if (r.unavailable) return answer(r)
  const rows = r.value
  const items = rows.slice(0, limit)
  const block = later ? toBlock : r.source === 'own' ? s.scannedThrough : r.block
  let next = null
  if (rows.length > limit && !r.partial && block !== null && block !== undefined) {
    const h = later ? hash : await (extra.blockHash?.(Number(block)) ?? Promise.resolve(null)).then((x) => x, () => null)
    const last = items.at(-1)
    next = encodeCursor({ b: Number(block), h, at: [last.block, last.logIndex], f: params })
  }
  const page = { block: block === null || block === undefined ? null : Number(block), next, ...(later ? { reorgChecked: now !== null } : {}) }
  return answer(r, { coverage, items, page })
}
