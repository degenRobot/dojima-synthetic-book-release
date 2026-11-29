// Live state of the synthetic queue book: the book, its queue and resting order, fills and traders. Routes under
// /labs/book. Every read goes through the shared cache in ../labs-state.mjs; nothing here signs or writes.
import { readFileSync } from 'node:fs'
import { getAddress, isAddress } from 'viem'
import { readBook, readBookSuite, readBookTraders } from '@dojima/book-sdk/state'
import { ADDRESS } from '../shared/state.mjs'
import { poolHistoryRoute } from './history.mjs'
import { poolFlowsRoute, simWallets } from './flows.mjs'
import { episodeFiles, episodesRoute } from './episodes.mjs'
import { served } from '../shared/ponder.mjs'
import { HISTORY, newest, pick, unavailableRes, withSource } from '../shared/activity-source.mjs'

/** The ETH book proxy the routes read, from the testnet ledger. */
export function bookTarget(ledger) {
  const v = ledger.proxies?.syntheticBook
  return typeof v === 'string' && isAddress(v) ? getAddress(v) : null
}

/** The BTC book proxy, from the testnet ledger (`syntheticBookBtc.proxy`), or null. */
export function btcBookTarget(ledger) {
  const v = ledger.syntheticBookBtc?.proxy
  return typeof v === 'string' && isAddress(v) ? getAddress(v) : null
}

/**
 * Book reads behind `cached(key, ttl, load)`. `prefix` keeps one book's cache keys apart from another's: the ETH
 * book's are unprefixed, as before the BTC book; the BTC book's start `BTC:`.
 */
export function bookReader(book, client, cached, ttlMs, prefix = '') {
  // Suite wiring changes only when the owner re-points a contract, so it lives longer than book state
  const bookSuite = () => {
    if (!book) throw Error('no synthetic book in the ledger')
    return cached(`${prefix}bookSuite`, 60_000, () => readBookSuite(client, book))
  }
  return {
    /**
     * The chain head the reads of one answer are pinned to (`book(at)`, `traders(xs, at)`); one per TTL, shared by both
     * books. `fresh` asks the node again, for a retry after a node that did not have the cached head yet
     */
    head: (fresh = false) => (fresh ? client.getBlockNumber({ cacheTime: 0 }).then(Number) : cached('head', ttlMs, async () => Number(await client.getBlockNumber({ cacheTime: 0 })))),
    /** The book's state, at block `at` when given, else at the head as the RPC sees it */
    book: (at) => cached(`${prefix}book${at === undefined ? '' : `@${at}`}`, ttlMs, async () => readBook(client, await bookSuite(), at === undefined ? undefined : BigInt(at))),
    bookSuite,
    traders: (addresses, at) => cached(`${prefix}traders${at === undefined ? '' : `@${at}`}:${addresses.join(',')}`, ttlMs, async () => readBookTraders(client, await bookSuite(), addresses, at === undefined ? undefined : BigInt(at))),
  }
}

/**
 * The market a book route asks for: `market`, ETH when absent or empty (as before `market` existed), any case.
 * `{ market }` when this server has that book (its chain reads, and its list in the scanner), else `{ error }` for a
 * 400: a market we do not serve is refused, never answered with another market's data.
 */
export function bookMarket(u, { reader, s }) {
  const asked = u.searchParams.get('market') || null
  const market = (asked ?? 'ETH').toUpperCase()
  const served = ['ETH', ...Object.keys(reader.books ?? {}).filter((m) => m !== 'ETH' && s.markets?.[m])]
  return served.includes(market) ? { market } : { error: `market must be one of ${served.join(', ')}` }
}

/** What an RPC node says when asked for a block it does not have yet */
const BLOCK_MISSING = /header not found|block not found|unknown block|block .* not found|after last accepted block/i

// Who traded: margin deposits include the first design's (era v0), whose balances were migrated into the queue book
const TRADER_EVENTS = ['MarginDeposited', 'Queued', 'Filled']

/**
 * The simulated traders' summary (backend/keeper/sim), written by that lane to SIM_SUMMARY_FILE: wallet addresses,
 * positions, counts of opens, closes and liquidations, USDC handed out. It never holds a key; a file that mentions one
 * is not served.
 */
export function simSummary(path) {
  if (!path) return { configured: false, note: 'Set SIM_SUMMARY_FILE to the simulated traders lane summary file.' }
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { configured: true, running: false, note: 'No summary yet: the sim-traders lane has not run on this machine.' }
  }
  if (/privatekey/i.test(text)) return { configured: true, running: false, note: 'Summary refused: it mentions a key.' }
  try {
    return { configured: true, ...JSON.parse(text) }
  } catch {
    return { configured: true, running: false, note: 'Summary unreadable; the lane rewrites it on its next tick.' }
  }
}

/**
 * GET /labs/book, /labs/book/queue, /labs/book/fills, /labs/book/traders[/0x…], /labs/book/sim, /labs/book/pool/{history,flows,episodes}. `u` is the request URL and `parts`
 * its split path; returns { status, body } or undefined when no book route matches.
 */
export async function bookStateRoute(u, parts, ctx0) {
  const { s, ok, coverage, history, flows, ponder } = ctx0
  // /labs/book, queue, fills and traders describe one book: `market` picks it (ETH by default). Every body says which.
  // Pool history and flows take `market` themselves; sim has none
  let reader = ctx0.reader
  let market = null
  if (parts.length === 2 || ['queue', 'fills', 'traders'].includes(parts[2])) {
    const m = bookMarket(u, ctx0)
    if (m.error) return { status: 400, body: { error: m.error } }
    market = m.market
    if (market !== 'ETH') reader = { ...reader, ...reader.books[market] }
  }
  // The index part of each route (who traded, fills, the last resting order) comes from the scanner or Ponder's
  // activity table, by its own switch (shared/activity-source.mjs), of this market only; Ponder is asked first and the
  // scanner only when Ponder cannot answer. The book's state is a chain read of this market's book, every read of one
  // answer at one block, reported as `coverage.chainBlock` (Ponder's block, `coverage.ponderBlock`, is the index's)
  const ctx = { ponder, s, market: market ?? 'ETH', key: `${u.pathname}${u.search}` }
  const answer = async (idx, body) => {
    if (idx.unavailable) return unavailableRes(coverage, idx)
    const res = withSource(ok({ market, ...(await body()) }), idx)
    // `chainBlock` only on the routes that read the chain (fills reads none)
    return chainAt === null ? res : { ...res, body: { ...res.body, coverage: { ...res.body.coverage, chainBlock: chainAt } } }
  }
  let chainAt = null
  const head = async () => (chainAt = await reader.head())
  // Every chain read of the answer at `chainAt`. A node behind the head we pinned to answers "block not found" or
  // "header not found": then once more at the head that node reports, which becomes the answer's `chainBlock`
  const atChain = async (read) => {
    try {
      return await read(chainAt)
    } catch (e) {
      if (!BLOCK_MISSING.test(`${e?.shortMessage ?? ''} ${e?.details ?? ''} ${e?.message ?? ''}`)) throw e
      chainAt = await reader.head(true)
      return read(chainAt)
    }
  }
  if (parts.length === 2) {
    // Newest 20 fills and the last resting order: a full scanner still has them if it found them
    const reads = head().then(() => atChain((at) => Promise.all([reader.bookSuite(), reader.book(at)])))
    const [[suite, book], idx] = await Promise.all([reads, pick('bookRecent', ctx, async (p) => ({ recentFills: await p.fills(null, 20), lastResting: await p.lastResting() }), undefined, newest(20, (v) => (v.lastResting ? v.recentFills.length : 0)))])
    return answer(idx, () => ({ suite, book, orderRole: book.orderRole, recentFills: idx.value.recentFills, lastResting: idx.value.lastResting }))
  }
  if (parts[2] === 'queue' && parts.length === 3) {
    // Everyone who ever queued is asked for their order (the newest 500, ACCOUNTS_MAX): the whole history. Only those
    // still waiting or filled-but-unsettled are listed. Trader rows are one multicall in requests of at most 64 KB of
    // calldata (readMany in packages/labs), about 80 traders each, so 500 is about 7 requests
    const reads = head().then(() => atChain((at) => Promise.all([reader.book(at), reader.bookSuite()])))
    const [[book, suite], idx] = await Promise.all([reads, pick('queue', ctx, async (p) => ({ queued: await p.accounts('syntheticBook', ['Queued']), lastResting: await p.lastResting() }), undefined, HISTORY)])
    if (idx.unavailable) return unavailableRes(coverage, idx)
    const rows = await atChain((at) => reader.traders(idx.value.queued.accounts, at))
    const orders = rows.filter((t) => (t.waiting ?? 0n) !== 0n || (t.filled ?? 0n) !== 0n).map((t) => ({ trader: t.trader, waiting: t.waiting, filled: t.filled }))
    return answer(idx, () => ({ queue: book.queue, openOrders: book.openOrders, mid: book.mid, bid: book.bid, ask: book.ask, mark: book.mark, minOrderSize: suite.minOrderSize, orders, lastResting: idx.value.lastResting, ...(idx.value.queued.truncated ? { truncated: true } : {}) }))
  }
  // Flows and pool history come from our own scanners, or from the Ponder lane when LABS_INDEX_SOURCE says so
  // (shared/ponder.mjs); Ponder's history keeps its stored points but takes our live read at the head as `now`
  if (parts[2] === 'pool' && parts[3] === 'history' && parts.length === 4)
    return served('history', u, { ponder, ok, coverage }, () => poolHistoryRoute(u, { history, poolNow: reader.poolNow, ok, coverage }), async (body) => ({ ...body, now: (await reader.poolNow(body.market).catch(() => null)) ?? body.now }))
  if (parts[2] === 'pool' && parts[3] === 'flows' && parts.length === 4) {
    const res = await served('flows', u, { ponder, ok, coverage }, () => poolFlowsRoute(u, { flows, sim: simWallets(simSummary(process.env.SIM_SUMMARY_FILE)), ok, coverage }))
    // Each liquidation row's episode (first observation, attempts, crossing bound, cost after the line) is one link away
    if (res?.status !== 200 || !res.body) return res
    const m = res.body.market ?? (u.searchParams.get('market') ?? 'ETH').toUpperCase()
    return { ...res, body: { ...res.body, links: { ...(res.body.links ?? {}), episodes: `/labs/book/pool/episodes?market=${m}` } } }
  }
  // Liquidation episodes: the Ponder lane's chain episodes joined with the book keepers' legs files
  if (parts[2] === 'pool' && parts[3] === 'episodes' && parts.length === 4) return episodesRoute(u, { ponder, ok, files: episodeFiles(process.env) })
  // The simulated traders cover both books in one summary: a `market` would be ignored, so it is refused instead
  if (parts[2] === 'sim' && parts.length === 3) {
    if (u.searchParams.has('market')) return { status: 400, body: { error: '/labs/book/sim covers both books and takes no market' } }
    return ok({ sim: simSummary(process.env.SIM_SUMMARY_FILE) })
  }
  if (parts[2] === 'fills' && parts.length === 3) {
    const trader = u.searchParams.get('trader')
    const limit = Number(u.searchParams.get('limit') ?? 50)
    if (trader && !ADDRESS.test(trader)) return { status: 400, body: { error: 'Invalid trader' } }
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return { status: 400, body: { error: 'limit must be 1 to 500' } }
    // The newest `limit` fills: a full scanner still has them if it found that many
    const idx = await pick('fills', ctx, (p) => p.fills(trader, limit), undefined, newest(limit, (v) => v.length))
    return answer(idx, () => ({ fills: idx.value }))
  }
  if (parts[2] === 'traders' && parts.length === 3) {
    // Every trader who ever posted margin, queued or filled: the whole history
    const reads = head().then(() => atChain((at) => reader.book(at)))
    const [book, idx] = await Promise.all([reads, pick('traders', ctx, (p) => p.accounts('syntheticBook', TRADER_EVENTS), undefined, HISTORY)])
    if (idx.unavailable) return unavailableRes(coverage, idx)
    const rows = await atChain((at) => reader.traders(idx.value.accounts, at))
    return answer(idx, () => ({ maintenanceBps: book.params.maintenanceBps, mark: book.mark, traders: rows, ...(idx.value.truncated ? { truncated: true } : {}) }))
  }
  if (parts[2] === 'traders' && parts.length === 4) {
    if (!ADDRESS.test(parts[3])) return { status: 400, body: { error: 'Invalid trader' } }
    const address = getAddress(parts[3])
    // One trader's newest 50 fills and 50 items: a full scanner still has them if it found 50 of each
    // `limit` (default 50, at most 500): the trader's newest fills and items, as many of each
    const limit = Number(u.searchParams.get('limit') ?? 50)
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return { status: 400, body: { error: 'limit must be 1 to 500' } }
    const reads = head().then(() => atChain((at) => Promise.all([reader.traders([address], at), reader.book(at)])))
    const [[[row], book], idx] = await Promise.all([reads, pick('traders', ctx, async (p) => ({ fills: await p.fills(address, limit), activity: await p.activityOf('syntheticBook', address, limit) }), undefined, newest(limit, (v) => Math.min(v.fills.length, v.activity.length)))])
    return answer(idx, () => ({ maintenanceBps: book.params.maintenanceBps, mark: book.mark, trader: row, fills: idx.value.fills, activity: idx.value.activity }))
  }
  return undefined
}
