// The scanner's activity items (labs.mjs, `s.items`) or Ponder's activity table (backend/ponder, `activity`), for the
// routes built on them. Each consumer has its own switch, default `own`, so they move to Ponder one at a time:
//
//   LABS_FEED_SOURCE          /labs/activity
//   LABS_SUMMARY_SOURCE       /labs/summary
//   LABS_BOOK_RECENT_SOURCE   /labs/book: recent fills and the last resting order
//   LABS_FILLS_SOURCE         /labs/book/fills
//   LABS_TRADERS_SOURCE       /labs/book/traders and /labs/book/traders/0x…: who traded, a trader's fills and activity
//   LABS_QUEUE_SOURCE         /labs/book/queue: who queued, and the last resting order
//
// LABS_INDEX_SOURCE does not turn these on: it already serves flows and history in production. Only the index part
// moves: current debt, health, positions, queue sizes and the rest stay direct chain reads.
//
// The book routes take `market` (ETH by default, or BTC). The scanner keeps the BTC book in its own list
// (`s.markets.BTC`, labs.mjs) and Ponder answers it with `market=BTC`, so a BTC answer holds BTC rows only. The feed
// and the summary are the main list's (`market` ETH): they never include the BTC book.
//
// Both providers answer the same questions in the scanner's item shape, and the routes keep their own code on top, so
// a route's body differs only if the items do. `pick` asks Ponder only when it is ready and under 2 minutes behind
// (the same rule as flows and history), with the client's short timeout, and else uses the scanner and says why.
import { summarize } from '@dojima/book-sdk'
import { ponderUnusable } from './ponder.mjs'

export { LAST_GOOD_MAX_AGE_MS, LAST_GOOD_MAX_BYTES, LAST_GOOD_MAX_ENTRIES, createLastGood } from './last-good.mjs'

/**
 * Longest account list a route asks for. Ponder keeps every account the scanner has dropped past its cap, so its lists
 * can only grow; this bounds what one request can make the API read from the chain. Trader rows are one multicall in
 */
export const ACCOUNTS_MAX = 500

export const ACTIVITY_CONSUMERS = {
  feed: 'LABS_FEED_SOURCE',
  summary: 'LABS_SUMMARY_SOURCE',
  bookRecent: 'LABS_BOOK_RECENT_SOURCE',
  fills: 'LABS_FILLS_SOURCE',
  traders: 'LABS_TRADERS_SOURCE',
  queue: 'LABS_QUEUE_SOURCE',
}

/**
 * The scanner's items: the same filters every route used before, kept here so both providers sit side by side. With
 * `market` BTC, the BTC book's own list (empty when the scanner has none; the routes refuse such a market first)
 */
export function ownActivity(s, market = 'ETH') {
  const items = market === 'ETH' ? s.items : (s.markets?.[market]?.items ?? [])
  return {
    feed: ({ experiment, account, era, limit, toBlock = null, before = null }) =>
      items
        // A later page (labs.mjs `cursor`): no newer than the first page's block, and older than its last item
        .filter((i) => toBlock === null || i.block <= toBlock)
        .filter((i) => before === null || i.block < before[0] || (i.block === before[0] && i.logIndex < before[1]))
        .filter((i) => !experiment || i.experiment === experiment)
        .filter((i) => !account || i.account?.toLowerCase() === account || i.actor?.toLowerCase() === account)
        // only synthetic-book items carry an era; asking for one keeps the book's items of that era
        .filter((i) => !era || i.era === era)
        .slice(0, limit),
    summary: () => summarize(items),
    /** The book's fills, newest first, optionally of one trader (as account; a fill has no actor) */
    fills: (trader, limit) => items.filter((i) => i.experiment === 'syntheticBook' && i.event === 'Filled' && (!trader || i.account?.toLowerCase() === trader.toLowerCase())).slice(0, limit),
    lastResting: () => items.find((i) => i.experiment === 'syntheticBook' && (i.event === 'RestingPlaced' || i.event === 'RestingSkipped')) ?? null,
    /** Distinct accounts of `events` rows of one experiment, most recent first: the newest `limit`, and whether cut */
    accounts: (experiment, events, limit = ACCOUNTS_MAX) => {
      const all = [...new Set(items.filter((i) => i.experiment === experiment && events.includes(i.event) && i.account).map((i) => i.account))]
      return { accounts: all.slice(0, limit), truncated: all.length > limit }
    },
    /** Whether `address` is the account of an `event` row of one experiment (as account, not actor) */
    has: (experiment, event, address) => items.some((i) => i.experiment === experiment && i.event === event && i.account?.toLowerCase() === address.toLowerCase()),
    /** The last `limit` (50) items of one experiment naming an address as account or actor */
    activityOf: (experiment, address, limit = 50) =>
      items.filter((i) => i.experiment === experiment && (i.account?.toLowerCase() === address.toLowerCase() || i.actor?.toLowerCase() === address.toLowerCase())).slice(0, limit),
  }
}

/** Ponder's item without its extra `t`, so a body is the scanner's shape exactly */
const asItem = ({ t: _t, ...item }) => item

/**
 * The same questions asked of Ponder's activity routes. `toBlock` cuts every answer at a block (the comparison and the
 * proof use it; the routes ask for the head). `market` BTC asks for the BTC book's rows; ETH sends no market, so its
 * requests are exactly those from before the BTC book. Throws on any answer other than 200.
 */
export function ponderActivity(ponder, toBlock = null, market = 'ETH') {
  const at = `${toBlock === null ? '' : `&toBlock=${toBlock}`}${market === 'ETH' ? '' : `&market=${market}`}`
  const get = async (path) => {
    const r = await ponder.get(path)
    if (r.status !== 200 || !r.body) throw Object.assign(Error(`Ponder answered ${r.status}`), { status: r.status })
    // A Ponder build from before `market` would ignore it and answer with the ETH book: never served as BTC
    if (market !== 'ETH' && ((Array.isArray(r.body.items) && r.body.items.some((i) => i.market !== market)) || (Array.isArray(r.body.accounts) && r.body.market !== market)))
      throw Object.assign(Error(`Ponder answered rows of another market than ${market}`), { status: 200 })
    return r.body
  }
  const q = (params) => new URLSearchParams(Object.entries(params).filter(([, v]) => v !== null && v !== undefined && v !== '')).toString()
  return {
    feed: async ({ experiment, account, era, limit, before = null }) =>
      (await get(`/labs/ponder/activity?${q({ experiment, account, era, limit, before: before === null ? null : `${before[0]}:${before[1]}` })}${at}`)).items.map(asItem),
    summary: async () => (await get(`/labs/ponder/activity/summary?${at.slice(1)}`)).summary,
    fills: async (trader, limit) => (await get(`/labs/ponder/activity?${q({ experiment: 'syntheticBook', event: 'Filled', account: trader, limit })}${at}`)).items.map(asItem),
    lastResting: async () => (await get(`/labs/ponder/activity?${q({ experiment: 'syntheticBook', event: 'RestingPlaced,RestingSkipped', limit: 1 })}${at}`)).items.map(asItem)[0] ?? null,
    accounts: async (experiment, events, limit = ACCOUNTS_MAX) => {
      const b = await get(`/labs/ponder/activity/accounts?${q({ experiment, event: events.join(','), limit })}${at}`)
      return { accounts: b.accounts, truncated: b.truncated === true }
    },
    has: async (experiment, event, address) => (await get(`/labs/ponder/activity?${q({ experiment, event, account: address, role: 'account', limit: 1 })}${at}`)).items.length > 0,
    activityOf: async (experiment, address, limit = 50) => (await get(`/labs/ponder/activity?${q({ experiment, account: address, limit })}${at}`)).items.map(asItem),
  }
}

/**
 * What a route asks of the index decides when the scanner may answer it (`pick`'s `complete`). A list is `backfilled`
 * once its first scan finished, and `trimmed` once it dropped its oldest items at its cap.
 * - HISTORY: the question needs the whole history (summary counts, every trader, every account, who queued). Only a
 *   backfilled list that was never trimmed answers it.
 * - newest(n, count): the newest n items are enough (the feed, fills, recent fills). A trimmed list still answers when it
 *   found n (`count(value)`): everything it dropped is older than what it kept.
 */
export const HISTORY = (_value, list) => list.backfilled && !list.trimmed
export const newest = (n, count) => (value, list) => list.backfilled && (!list.trimmed || count(value) >= n)
const listOf = (s, market) => {
  const l = market === 'ETH' ? s : s?.markets?.[market]
  // Where the list is whole from. A windowed scanner holds everything from where it started, so that block, not its
  // oldest kept item (much later when the list is sparse). Once the cap has dropped rows, only from its oldest kept
  // item, or the window's start if that is later
  const oldest = l?.items?.at?.(-1)?.block ?? null
  const windowFrom = s?.windowFrom ?? null
  const capped = l?.capped === true || (l?.trimmed === true && windowFrom === null)
  const fromBlock = capped ? (windowFrom !== null && oldest !== null ? Math.max(windowFrom, oldest) : (oldest ?? windowFrom)) : (windowFrom ?? oldest)
  return { backfilled: s?.backfilled === true, trimmed: l?.trimmed === true, capped, windowed: windowFrom !== null, error: s?.error ?? null, fromBlock }
}
const incompleteWhy = (list) =>
  !list.backfilled
    ? 'our own index has not finished its backfill'
    : list.capped
      ? 'our own index no longer holds the oldest items this needs (it is full and dropped them)'
      : `our own index holds only the newest blocks (from block ${list.fromBlock}), not the whole history this needs`

/** How long a route waits before asking again, after an `unavailable` answer */
export const RETRY_AFTER_S = 30

/**
 * The index part of a route's answer: from Ponder's activity table when `consumer` is switched to Ponder and Ponder is
 * usable, else from the scanner. Returns `{ value, source, block?, partial?, sourceFallback? }`, or `{ unavailable }`.
 *
 * Switched to Ponder:
 * 1. Ponder answers, every question cut at one block: its progress, read fresh for the answer (shared for at most
 *    FRESH_PROGRESS_MS, `ponder.currentProgress`), so an event the app just saw confirmed is in it. The scanner does
 *    no work at all. The answer is kept per `key` (the route and its query) as the last good copy.
 * 2. Otherwise the scanner answers if it is complete for the question (`complete`, HISTORY or newest).
 * 3. Otherwise the last good copy Ponder served for this `key` answers, as `ponder-last` with its block and age.
 * 4. Otherwise the scanner answers what it holds, labelled `partial` from its oldest kept block, when it has backfilled
 *    and is not in error: it is short of the oldest history, and says so. Never kept as a last good copy. Only for
 *    questions about the newest rows: a question about the whole history (HISTORY), or whether something exists,
 *    skips this step (`allowPartial` false), because a count of recent rows reads as a total and a "not found" from
 *    recent rows is wrong for anything older.
 * 5. Otherwise `{ unavailable: { reason, retryAfter } }`: the route answers 503; nothing trustworthy is at hand.
 * `options.atBlock` cuts Ponder's answer at that block instead of its progress (a later page of /labs/activity), and
 * Ponder is passed over if it has not reached it.
 * A Ponder that fails mid-way falls back whole, so a body never mixes sources.
 *
 * Switched to own (the default): the scanner answers, as before these switches existed.
 */
export async function pick(consumer, { ponder, s, market = 'ETH', key = null }, load, ownLoad = load, complete = HISTORY, options = {}) {
  const allowPartial = options.allowPartial ?? complete !== HISTORY
  const atBlock = options.atBlock ?? null
  const own = async () => ownLoad(ownActivity(s, market))
  if (ponder?.sources?.[consumer] !== 'ponder') {
    // Switched to own: the scanner answers, as before; when it cannot answer completely (a windowed or trimmed list)
    // the answer says from which block it holds, rather than reading as the whole history
    const value = await own()
    const list = listOf(s, market)
    if (complete(value, list) || !list.backfilled) return { value, source: 'own' }
    // A caller that said no partial answer (whether something exists: a "no" from recent rows is wrong for anything
    // older) gets 503 here too, not a 404 from what the scanner happens to hold
    if (options.allowPartial === false) return { unavailable: { reason: `${incompleteWhy(list)}, and this route is switched to our own index`, retryAfter: RETRY_AFTER_S } }
    return { value, source: 'own', partial: { fromBlock: list.fromBlock } }
  }
  let why = ponderUnusable(ponder.health())
  if (!why) {
    try {
      // One block for every question of this answer, read fresh: an event indexed between two of them cannot appear
      // in one only, and one indexed a second ago is in all of them
      const p = await (ponder.currentProgress?.() ?? Promise.resolve(ponder.health()))
      if (p?.ready !== true || p.block === null || p.block === undefined) throw Object.assign(Error('Ponder is not ready'), { status: 'not ready' })
      // A later page of a paged answer is cut at its first page's block (`atBlock`), which Ponder must have reached
      const block = atBlock ?? p.block
      if (atBlock !== null && Number(p.block) < atBlock) throw Object.assign(Error(`Ponder is indexed to block ${p.block}, before this page's block ${atBlock}`), { status: 'behind' })
      const value = await load(ponderActivity(ponder, block, market))
      ponder.noteServed?.(consumer, true)
      if (key) ponder.lastGood?.set(`${consumer} ${key}`, value, block)
      return { value, source: 'ponder', block }
    } catch (e) {
      why = e?.name === 'TimeoutError' ? 'Ponder did not answer in time' : e?.status ? e.message : 'Ponder is not answering'
    }
  }
  ponder.noteServed?.(consumer, false)
  const list = listOf(s, market)
  const value = await own()
  if (complete(value, list)) return { value, source: 'own', sourceFallback: why }
  const last = key ? ponder.lastGood?.get(`${consumer} ${key}`) : null
  if (last) {
    ponder.noteLastGood?.(consumer)
    return { value: last.value, source: 'ponder-last', block: last.block, at: last.at, sourceFallback: `${why}; ${incompleteWhy(list)}, so this is the last answer Ponder gave` }
  }
  if (allowPartial && list.backfilled && !list.error) return { value, source: 'own', partial: { fromBlock: list.fromBlock }, sourceFallback: `${why}; ${incompleteWhy(list)}, and Ponder gave no earlier answer to this request: this is what our own index holds, from block ${list.fromBlock}` }
  const reason = `${why}, and ${list.backfilled && list.error ? `our own index is in error (${list.error})` : incompleteWhy(list)}; no earlier answer from Ponder is kept for this request`
  ponder.noteUnavailable?.(consumer, reason)
  return { unavailable: { reason, retryAfter: RETRY_AFTER_S } }
}

/** The 503 a route answers for `pick`'s `{ unavailable }`: says why, and when to ask again */
export function unavailableRes(coverage, picked) {
  return { status: 503, body: { unavailable: true, error: 'This answer needs data no source can give completely right now', reason: picked.unavailable.reason, retryAfter: picked.unavailable.retryAfter, coverage: { ...coverage, source: 'none' } } }
}

/**
 * A route's answer with `coverage.source` (and `sourceFallback`) from `pick`. Served by Ponder, `scannedThrough` is
 * Ponder's block (also as `ponderBlock`), the one block every Ponder question of the answer was cut at, not our
 * scanner's; `head` stays the chain head our scanner last saw. From the last good copy (`ponder-last`), also when Ponder
 * gave it (`ponderAt`) and how long ago (`ponderAgeMs`). A partial answer from the scanner says `partial: true` and the
 * oldest block it holds (`fromBlock`)
 */
export function withSource(res, picked) {
  if (!res?.body?.coverage) return res
  const position =
    picked.source === 'ponder'
      ? { scannedThrough: picked.block ?? null, ponderBlock: picked.block ?? null, backfilled: true }
      : picked.source === 'ponder-last'
        ? { scannedThrough: picked.block ?? null, ponderBlock: picked.block ?? null, backfilled: true, ponderAt: picked.at, ponderAgeMs: Math.max(0, (res.body.coverage.now ?? Date.now()) - picked.at) }
        : picked.partial
          ? { partial: true, fromBlock: picked.partial.fromBlock }
          : {}
  return { ...res, body: { ...res.body, coverage: { ...res.body.coverage, ...position, source: picked.source, ...(picked.sourceFallback ? { sourceFallback: picked.sourceFallback } : {}) } } }
}
