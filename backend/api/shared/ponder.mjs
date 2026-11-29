// The Ponder lane (backend/ponder), seen from the API. Ponder runs beside our own scanners on the same machine and
// answers on localhost. This module:
// - says which source serves flows and pool history (LABS_INDEX_SOURCE=own|ponder, or per data set with
//   LABS_FLOWS_SOURCE and LABS_HISTORY_SOURCE); `own` is the default;
// - forwards a request to Ponder with a short timeout; the caller falls back to its own data when Ponder does not
//   answer;
// - polls Ponder's progress for /labs/health (ready or not, block reached, age) without blocking a request;
// - compares the two sources: flows totals per book at a common block, and the pool history's point counts and
//   latest point (Ponder's latest point checked against a fresh chain read at the same block).
import { readFileSync } from 'node:fs'
import { readPoint, toPoint } from '../book/history.mjs'
/** How long a route waits before asking again after a 503 (as shared/activity-source.mjs) */
const RETRY_AFTER_S = 30
import { poolFlowsRoute, totalsThrough } from '../book/flows.mjs'
import { createLastGood } from './last-good.mjs'

export const PONDER_URL = 'http://127.0.0.1:42069'
export const SOURCES = ['own', 'ponder']
/**
 * Everything Ponder can serve: flows, pool history, and the activity consumers (shared/activity-source.mjs, one switch
 * each). `COMPARED_AS` names the comparison that checks each: the activity consumers all read the activity table
 */
export const ACTIVITY_DATASETS = ['feed', 'summary', 'bookRecent', 'fills', 'traders', 'queue']
export const DATASETS = ['flows', 'history', ...ACTIVITY_DATASETS]
export const COMPARED_AS = { flows: 'flows', history: 'history', ...Object.fromEntries(ACTIVITY_DATASETS.map((d) => [d, 'activity'])) }
/** Switch per activity consumer; LABS_INDEX_SOURCE does not reach them (it already serves flows and history) */
const ACTIVITY_SWITCHES = { feed: 'LABS_FEED_SOURCE', summary: 'LABS_SUMMARY_SOURCE', bookRecent: 'LABS_BOOK_RECENT_SOURCE', fills: 'LABS_FILLS_SOURCE', traders: 'LABS_TRADERS_SOURCE', queue: 'LABS_QUEUE_SOURCE' }
export const PONDER_TIMEOUT_MS = 1500
/** How often /labs/health's view of Ponder is refreshed, and how often the two sources are compared */
export const PROGRESS_MS = 10_000
export const COMPARE_MS = 60_000

// When a data set Ponder serves makes /labs/health unhealthy (`ponderFaults`). The comparison runs once a minute.
/** Comparable rounds in a row that must mismatch: 3 minutes rules out the two sources simply being a block apart */
export const MISMATCH_ROUNDS = 3
/** No comparable round for this long is a fault: 15 rounds in a row that could not compare anything */
export const NO_COMPARISON_MS = 15 * 60_000
/** ...but only once Ponder has been ready this long, so a restart, a deploy or a backup pause does not count */
export const READY_GRACE_MS = 15 * 60_000
/** Serving our own data instead of Ponder's for longer than this is a fault: past a restart or a backup pause */
/** How long after a 503 `unavailable` answer /labs/health still warns about it */
export const UNAVAILABLE_WINDOW_MS = 5 * 60_000
/**
 * 503s in the first two minutes of a process are not counted: a deploy restarts the API and Ponder together, and the
 * app's polling meets the gap before Ponder's first answer (Ponder is then not ready, which its own reason covers)
 */
export const UNAVAILABLE_GRACE_MS = 2 * 60_000
/** How long one reading of Ponder's progress serves as the block of every answer (`currentProgress`) */
export const FRESH_PROGRESS_MS = 1000
export const FALLBACK_LIMIT_MS = 5 * 60_000

/** The lane's status file (backend/ponder/scripts/start.mjs writes it), or null */
export function readLaneStatus(file) {
  if (!file) return null
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'))
    return { status: s.status ?? null, reason: s.reason ?? null, at: s.at ?? null, storage: s.storage ?? null }
  } catch {
    return null
  }
}

/** Per data set over the recorded rounds: how many could be compared, and how many of those matched */
function tally(rounds) {
  const one = (k) => ({ comparable: rounds.filter((r) => r[k] !== null && r[k] !== undefined).length, matched: rounds.filter((r) => r[k] === true).length })
  return { of: rounds.length, flows: one('flows'), history: one('history'), activity: one('activity') }
}

/** Which source serves each data set. An unknown value counts as `own` and is reported in `invalid` */
export function indexSources(env = process.env) {
  const invalid = []
  const pick = (key, fallback) => {
    const v = (env[key] ?? '').trim().toLowerCase()
    if (!v) return fallback
    if (SOURCES.includes(v)) return v
    invalid.push(`${key}=${env[key]}`)
    return fallback
  }
  const all = pick('LABS_INDEX_SOURCE', 'own')
  const activity = Object.fromEntries(Object.entries(ACTIVITY_SWITCHES).map(([d, key]) => [d, pick(key, 'own')]))
  return { flows: pick('LABS_FLOWS_SOURCE', all), history: pick('LABS_HISTORY_SOURCE', all), ...activity, invalid }
}

/**
 * The client. `fetch` and `now` are injectable for tests. `sources` comes from `indexSources`. `get` resolves
 * `{ status, body }` or throws on a timeout or a refused connection.
 */
export function createPonder({ url = PONDER_URL, timeoutMs = PONDER_TIMEOUT_MS, sources = { flows: 'own', history: 'own' }, statusFile = null, fetch = globalThis.fetch, now = () => Date.now() } = {}) {
  let progress = null
  let lane = null
  const rounds = []
  let checkedAt = null
  let error = null
  let failed = false
  let comparison = null
  // For ponderFaults: since when Ponder has been ready, since when it has been stale, the last round each data set
  // could be compared, and since when requests for it have been answered from our own data
  let readySince = null
  let staleSince = null
  const lastComparableAt = {}
  const fallingBack = {}
  // The last answer Ponder gave per route and query, and how often routes leaned on it or found no source at all
  const lastGood = createLastGood({ now })
  const startedAt = now()
  let fresh = null
  const lastGoodServed = { count: 0, lastAt: null, by: {} }
  const unavailable = { count: 0, lastAt: null, lastReason: null, by: {} }

  async function get(path) {
    const r = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(timeoutMs) })
    let body = null
    try {
      body = await r.json()
    } catch {}
    return { status: r.status, body }
  }

  return {
    url,
    sources,
    get,
    /** Ponder serves at least one data set, so its health counts toward /labs/health's */
    inUse: () => DATASETS.some((d) => sources[d] === 'ponder'),

    /** One look at Ponder's progress, and at the lane's status file; never throws */
    async refresh() {
      lane = readLaneStatus(statusFile)
      try {
        const { status, body } = await get('/labs/ponder/progress')
        if (status === 200 && body) {
          progress = body
          error = null
          failed = false
        } else {
          progress = null
          failed = body?.status === 'failed'
          error = body?.reasons?.[0] ?? `Ponder answered ${status}`
        }
      } catch (e) {
        progress = null
        failed = false
        error = e?.name === 'TimeoutError' ? `Ponder did not answer within ${timeoutMs} ms` : 'Ponder is not answering'
      }
      // The lane's own word wins when it could not start Ponder (a foreign process on the port, say)
      if (!progress && lane?.reason && lane.status !== 'running' && lane.status !== 'ready') {
        error = lane.reason
        failed = true
      }
      checkedAt = now()
      const t = now()
      readySince = progress?.ready === true ? (readySince ?? t) : null
      staleSince = this.health().stale ? (staleSince ?? t) : null
      return true
    },

    /** A request for `dataset` was answered by Ponder (true) or from our own data (false); for ponderFaults */
    noteServed(dataset, fromPonder) {
      if (fromPonder) delete fallingBack[dataset]
      else fallingBack[dataset] = { since: fallingBack[dataset]?.since ?? now(), last: now() }
    },

    lastGood,
    /**
     * Ponder's progress read now, for one answer's block (`pick`): shared by the answers within `maxAgeMs`
     * (FRESH_PROGRESS_MS), so a burst of requests costs one read, and an event indexed a second ago is seen, which the
     * PROGRESS_MS poll behind `health()` would miss. Updates what `health()` reports. Throws when Ponder does not answer
     */
    currentProgress(maxAgeMs = FRESH_PROGRESS_MS) {
      if (fresh && now() - fresh.at < maxAgeMs) return fresh.promise
      const promise = get('/labs/ponder/progress').then(({ status, body }) => {
        if (status !== 200 || !body) throw Object.assign(Error(`Ponder answered ${status}`), { status })
        progress = body
        return body
      })
      fresh = { at: now(), promise }
      promise.catch(() => {
        if (fresh?.promise === promise) fresh = null
      })
      return promise
    },
    /** A request for `dataset` was answered from the last good copy Ponder gave (`ponder-last`) */
    noteLastGood(dataset) {
      lastGoodServed.count++
      lastGoodServed.lastAt = now()
      lastGoodServed.by[dataset] = (lastGoodServed.by[dataset] ?? 0) + 1
    },
    /**
     * A request for `dataset` was answered 503 `unavailable`. Not counted while Ponder is not ready (its own reason
     * covers an outage) nor in the first UNAVAILABLE_GRACE_MS after this process started, when the app's polling meets
     * the moments before Ponder first answers after every deploy
     */
    noteUnavailable(dataset, reason) {
      if (progress?.ready !== true || now() - startedAt < UNAVAILABLE_GRACE_MS) return
      unavailable.count++
      unavailable.lastAt = now()
      unavailable.lastReason = reason
      unavailable.by[dataset] = { count: (unavailable.by[dataset]?.count ?? 0) + 1, lastAt: now() }
    },

    /** The `ponder` data set of /labs/health. `stale` only makes the API unhealthy while Ponder serves a data set */
    health(maxAgeMs = 120_000) {
      const t = progress?.t ?? null
      const ageMs = t === null ? null : now() - t * 1000
      const ready = progress?.ready === true
      const stale = !ready || ageMs === null || ageMs > maxAgeMs
      return {
        name: 'ponder',
        serves: DATASETS.filter((d) => sources[d] === 'ponder'),
        ready,
        failed,
        block: progress?.block ?? null,
        t,
        ageMs,
        maxAgeMs,
        stale,
        readFallbacks: progress?.readFallbacks ?? null,
        readFallbacksOther: progress?.readFallbacksOther ?? null,
        schema: progress?.schema ?? null,
        checkedAt,
        error,
        lane,
        comparison,
        rounds: tally(rounds),
        readySince,
        staleSince,
        // Answers from the last good copy (`ponder-last`) and 503 `unavailable` answers since this process started
        lastGood: { ...lastGood.stats(), served: { ...lastGoodServed, by: { ...lastGoodServed.by } } },
        unavailable: { ...unavailable, by: Object.fromEntries(Object.entries(unavailable.by).map(([k, v]) => [k, { ...v }])) },
      }
    },
    /** Why the data sets Ponder serves are not trustworthy now (`ponderFaults`): strings for /labs/health's reasons */
    faults() {
      return ponderFaults({ health: this.health(), rounds, lastComparableAt, fallingBack, now: now() })
    },
    recordRound(r) {
      rounds.push(r)
      if (rounds.length > ROUNDS) rounds.shift()
      for (const d of ['flows', 'history', 'activity']) if (r[d] !== null && r[d] !== undefined) lastComparableAt[d] = r.at
    },

    setComparison(c) {
      comparison = c
    },
    progress: () => progress,
  }
}

/** What differed in the latest comparison of one data set, briefly: "ETH served fills, volume; BTC at block badDebt" */
export function mismatchSummary(dataset, comparison) {
  const markets = comparison?.[dataset]?.markets ?? comparison?.[dataset]?.experiments ?? []
  const names = (xs) => [...new Set((xs ?? []).map((x) => x.field))].join(', ')
  const parts = markets
    .filter((m) => m.match === false)
    .map((m) => {
      if (dataset === 'activity') return `${m.experiment} ${m.reason ?? 'differs'}`
      if (dataset === 'flows') {
        const bits = [m.served?.match === false ? `served ${names(m.served.differing)}` : null, m.atBlock?.match === false ? `at block ${m.atBlock.block ?? m.block} ${names(m.atBlock.differing)}` : null].filter(Boolean)
        return `${m.market} ${bits.join('; ')}`
      }
      const bits = [
        m.common?.match === false ? `${m.common.mismatched.length} of ${m.common.checked} common points (${names(m.common.mismatched.flatMap((x) => x.differing))})` : null,
        m.check?.match === false ? `the latest point against the chain at block ${m.check.block} (${names(m.check.differing)})` : null,
      ].filter(Boolean)
      return `${m.market} ${bits.join('; ')}`
    })
  return parts.join('; ') || 'see /labs/health datasets.ponder.comparison'
}

/**
 * Reasons /labs/health is unhealthy because of a data set Ponder serves (none for a data set it does not serve):
 * - the last MISMATCH_ROUNDS comparable rounds all mismatched;
 * - no comparable round for NO_COMPARISON_MS, once Ponder has been ready for READY_GRACE_MS;
 * - its requests answered from our own data for over FALLBACK_LIMIT_MS: Ponder stale (not ready, or behind) for that
 *   long, or requests still falling back for that long though it looked fine (timeouts, errors).
 * A shorter mismatch, a restart or a backup pause stays healthy; the routes fall back meanwhile and say so.
 */
export function ponderFaults({ health: h, rounds, lastComparableAt = {}, fallingBack = {}, now }) {
  const out = []
  const mins = (ms) => `${Math.round(ms / 60_000)} min`
  // One reason per comparison (the activity consumers share one), for the data sets served
  for (const d of [...new Set(h.serves.map((x) => COMPARED_AS[x] ?? x))]) {
    const comparable = rounds.filter((r) => r[d] !== null && r[d] !== undefined)
    const last = comparable.slice(-MISMATCH_ROUNDS)
    if (last.length === MISMATCH_ROUNDS && last.every((r) => r[d] === false))
      out.push(`ponder ${d}: the comparison with our own data mismatched in the last ${MISMATCH_ROUNDS} comparable rounds: ${mismatchSummary(d, h.comparison)}`)
    const readyFor = h.readySince === null || h.readySince === undefined ? 0 : now - h.readySince
    const since = lastComparableAt[d] ?? null
    if (readyFor >= READY_GRACE_MS && (since === null || now - since > NO_COMPARISON_MS))
      out.push(`ponder ${d}: no comparable round for ${since === null ? `the ${mins(readyFor)} Ponder has been ready` : mins(now - since)}; the comparison cannot check what is served (${h.comparison?.[d]?.reason ?? h.comparison?.reason ?? 'see the comparison'})`)
  }
  if (h.serves.length) {
    const staleFor = h.staleSince === null || h.staleSince === undefined ? 0 : now - h.staleSince
    if (h.stale && staleFor > FALLBACK_LIMIT_MS)
      out.push(`ponder: serves ${h.serves.join(' and ')} but has been ${h.ready ? 'behind' : 'not ready'} for ${mins(staleFor)}${h.ready ? ` (${Math.round((h.ageMs ?? 0) / 1000)}s behind now)` : ''}; those routes answer from our own data meanwhile`)
    else
      for (const d of h.serves) {
        const f = fallingBack[d]
        // Still falling back (a request in the last 2 minutes did), and for longer than the limit
        if (f && now - f.since > FALLBACK_LIMIT_MS && now - f.last < 2 * 60_000) out.push(`ponder ${d}: requests have been answered from our own data for ${mins(now - f.since)} though Ponder looks ready; see coverage.sourceFallback on the route`)
      }
  }
  return out
}

const FIELDS = ['volume', 'fills', 'opens', 'closes', 'tradeFees', 'winFees', 'liquidationFeesEstimated', 'liquidations', 'liquidatedValue', 'badDebt', 'liquidatorRewards', 'lpAdded', 'lpRemoved']
const POINT_FIELDS = ['t', 'block', 'poolValue', 'sharePrice', 'totalShares', 'tradersPnl', 'longOI', 'shortOI', 'netSize', 'venueSize', 'mark']

/** Fields whose values differ, as [{ field, own, ponder }] */
export function differing(own, ponder, fields) {
  return fields.filter((f) => String(own?.[f] ?? null) !== String(ponder?.[f] ?? null)).map((f) => ({ field: f, own: own?.[f] ?? null, ponder: ponder?.[f] ?? null }))
}

/**
 * Ponder's totals cut at a block, from its tables; with `fromBlock`, over `fromBlock`..`block`. A Ponder that does not
 * echo the `fromBlock` it was given summed from the book's start: null, not comparable
 */
async function ponderTotalsAt(ponder, market, block, fromBlock = null) {
  const r = await ponder.get(`/labs/ponder/totals?market=${market}&toBlock=${block}${fromBlock === null ? '' : `&fromBlock=${fromBlock}`}`)
  if (r.status !== 200 || !r.body?.totals) throw Error(`Ponder answered ${r.status}`)
  if (fromBlock !== null && String(r.body.fromBlock) !== String(fromBlock)) return null
  return r.body.totals
}

/** false if any is false; null if none is false but one could not be compared; true when every one matched */
export const allMatch = (xs) => (xs.some((x) => x === false) ? false : xs.some((x) => x !== true) ? null : true)

/**
 * Flows per book, both at the lower of the two blocks reached (`block`):
 * - `served`: what each source's /labs/book/pool/flows?range=all&toBlock= returns. This is the code path the app's
 *   requests take: our bucketing, and Ponder's sums of its 5-minute buckets.
 * - `atBlock`: our derived events and Ponder's tables, each cut at the block.
 * A book's `match` is null with a reason when either could not be compared. Nothing is comparable while either side is
 * still catching up, or once our series has dropped its oldest rows.
 */
export async function compareFlows(ponder, flows, nowMs = Date.now()) {
  const p = ponder.progress()
  if (!p?.ready || p.block === null) return { comparable: false, match: null, reason: 'Ponder is not ready' }
  const out = []
  for (const b of flows.books) {
    const m = b.market
    const cov = flows.coverage(m)
    if (!cov.caughtUp || cov.scannedThrough === null) {
      out.push({ market: m, comparable: false, match: null, reason: 'our flows scan has not caught up' })
      continue
    }
    const ownAt = BigInt(cov.scannedThrough)
    const ponderAt = BigInt(p.block)
    const block = ownAt < ponderAt ? ownAt : ponderAt
    // A scan that began inside the window (docs/design/after-rpc-pruning.md) holds every event from `scanFrom` on:
    // compared over that window, our events against Ponder's tables cut the same way. The served route sums from the
    // book's start in time buckets, which a window cannot match, so it is not compared
    if (cov.windowed) {
      // rows dropped at the cap as well: nothing whole to compare
      if (flows.market(m).truncated === true) {
        out.push({ market: m, comparable: false, match: null, reason: 'our flows series has dropped its oldest rows' })
        continue
      }
      const ownLo = totalsThrough(flows.market(m).events, block)
      const ponderLo = await ponderTotalsAt(ponder, m, block, cov.scanFrom)
      if (ponderLo === null) {
        out.push({ market: m, comparable: false, match: null, reason: 'Ponder cannot cut its totals at our window yet (no fromBlock in its answer)' })
        continue
      }
      const atDiff = differing(ownLo, ponderLo, FIELDS)
      out.push({ market: m, comparable: true, block: block.toString(), window: { fromBlock: cov.scanFrom }, match: atDiff.length === 0, atBlock: { match: atDiff.length === 0, differing: atDiff, own: ownLo, ponder: ponderLo }, served: { comparable: false, match: null, reason: 'our scan holds only the window; the served totals sum from the book start' } })
      continue
    }
    if (cov.truncated) {
      out.push({ market: m, comparable: false, match: null, reason: 'our flows series has dropped its oldest rows' })
      continue
    }
    const query = `market=${m}&range=all&toBlock=${block}`

    let served
    const own = poolFlowsRoute(new URL(`http://x/?${query}`), { flows, ok: (body) => ({ status: 200, body }), coverage: {} }, nowMs).body
    const pr = await ponder.get(`/labs/book/pool/flows?${query}`)
    if (pr.status !== 200 || !pr.body?.totals) served = { comparable: false, match: null, reason: `Ponder answered ${pr.status}` }
    else if (pr.body.complete === false) served = { comparable: false, match: null, reason: 'Ponder answered with complete: false' }
    else {
      const diff = differing(own.totals, pr.body.totals, FIELDS)
      served = { comparable: true, match: diff.length === 0, differing: diff }
    }

    const ownLo = totalsThrough(flows.market(m).events, block)
    const ponderLo = await ponderTotalsAt(ponder, m, block)
    const atDiff = differing(ownLo, ponderLo, FIELDS)
    const atBlock = { match: atDiff.length === 0, differing: atDiff, own: ownLo, ponder: ponderLo }
    const match = allMatch([served.match, atBlock.match])
    out.push({ market: m, comparable: true, block: block.toString(), match, ...(match === null ? { reason: `served totals not compared: ${served.reason}` } : {}), served, atBlock })
  }
  return { comparable: out.some((x) => x.comparable), match: allMatch(out.map((x) => x.match)), markets: out }
}

/** Ponder's stored raw point as a formatted point, the shape our history keeps */
function ponderPoint(raw) {
  const big = (v) => (v === null || v === undefined ? null : BigInt(v))
  return toPoint({
    t: raw.t,
    block: raw.block,
    poolValue: big(raw.poolValue),
    totals: [big(raw.totalShares), null, big(raw.netSize), big(raw.longOI), big(raw.shortOI)],
    tradersPnl: big(raw.tradersPnl),
    venueSize: big(raw.venueSize),
    mark: big(raw.mark),
  })
}

/** Our points checked against Ponder's at the same blocks: the latest COMMON_POINTS of ours */
export const COMMON_POINTS = 48

/**
 * Pool history per book:
 * - `common`: our latest stored points against Ponder's at the same blocks. Both sample every 300 blocks from the
 *   book's start block (`onGrid` in book/history.mjs), so every point we stored since that change has a twin; older
 *   points ours took at the head have none and count as `unmatched`.
 * - `check`: Ponder's latest point against a fresh chain read at its block, which also covers the blocks we have not
 *   sampled yet.
 * - `counts` and both `latest` points, for a glance.
 */
export async function compareHistory(ponder, history, client, read = readPoint) {
  const out = []
  for (const b of history.books) {
    const own = history.market(b.market)?.points ?? []
    const recent = own.slice(-COMMON_POINTS)
    const r = await ponder.get(`/labs/ponder/history?market=${b.market}&blocks=${recent.map((x) => x.block).join(',')}`)
    if (r.status !== 200 || !r.body) {
      out.push({ market: b.market, comparable: false, match: null, reason: `Ponder answered ${r.status}` })
      continue
    }
    const counts = { own: own.length, ponder: r.body.points }
    const latest = r.body.latest
    const byBlock = new Map((r.body.at ?? []).map((x) => [String(x.block), ponderPoint(x)]))
    const mismatched = []
    for (const x of recent) {
      const twin = byBlock.get(String(x.block))
      if (!twin) continue
      const diff = differing(x, twin, POINT_FIELDS)
      if (diff.length) mismatched.push({ block: x.block, differing: diff })
    }
    const common = byBlock.size
      ? { checked: byBlock.size, unmatched: recent.length - byBlock.size, match: mismatched.length === 0, mismatched: mismatched.slice(0, 5) }
      : { checked: 0, unmatched: recent.length, match: null, reason: 'no common points yet: our recent points were taken off the 300-block grid', mismatched: [] }
    if (!latest) {
      out.push({ market: b.market, comparable: false, match: null, reason: 'Ponder has no points yet', counts, common, latest: { own: own.at(-1) ?? null, ponder: null } })
      continue
    }
    const theirs = ponderPoint(latest)
    let chain = null
    let reason = null
    try {
      chain = await read(client, b.address, BigInt(latest.block))
    } catch {
      reason = `chain read at block ${latest.block} failed`
    }
    const diff = chain ? differing(chain, theirs, POINT_FIELDS) : null
    const check = chain ? { block: latest.block, match: diff.length === 0, differing: diff } : null
    out.push({
      market: b.market,
      comparable: chain !== null,
      ...(reason ? { reason } : {}),
      match: allMatch([common.match, check?.match ?? null]),
      counts,
      common,
      check,
      latest: { own: own.at(-1) ?? null, ponder: theirs },
    })
  }
  return { comparable: out.some((m) => m.comparable), match: allMatch(out.map((m) => m.match)), markets: out }
}

/** How many of each experiment's newest items the activity comparison checks, id by id and in order */
export const ACTIVITY_NEWEST = 50
const EXPERIMENT_NAMES = ['syntheticBook']

/**
 * One scanner list against Ponder's rows of the same market, at `block`: per experiment, the newest ACTIVITY_NEWEST ids
 * in the same order, and the count of every item. A full list (at `max`) is compared only above the oldest block it
 * still holds (that block itself may be cut part-way), and says `limited`.
 */
async function compareList(ponder, items, max, block, market, experiments, windowFrom = null) {
  const full = items.length >= max
  // Above this block both sides hold everything: the cap's (the list is full), the scan window's (it began at
  // `windowFrom`, inclusive), or the later of the two
  const capFloor = full ? (items.at(-1)?.block ?? null) : null
  const windowFloor = windowFrom === null || windowFrom === undefined ? null : Number(windowFrom) - 1
  const floor = capFloor === null ? windowFloor : windowFloor === null ? capFloor : Math.max(capFloor, windowFloor)
  const why = floor === capFloor && capFloor !== null ? `is full (${items.length} items) and holds nothing older than block ${floor}` : `began inside the scan window at block ${windowFrom}`
  const limited = floor === null ? null : { fromBlock: floor + 1, reason: `our scanner's ${market === 'ETH' ? 'main' : market} list ${why}; compared above it` }
  const m = market === 'ETH' ? '' : `&market=${market}`
  const src = await ponder.get(`/labs/ponder/activity/sources?toBlock=${block}${floor === null ? '' : `&fromBlock=${floor + 1}`}`)
  if (src.status !== 200 || !src.body?.sources) return { limited, out: experiments.map((x) => ({ experiment: x, ...(m ? { market } : {}), comparable: false, match: null, reason: `Ponder answered ${src.status}` })) }
  const inWindow = (i) => i.block <= block && (floor === null || i.block > floor)
  const upTo = items.filter(inWindow)
  // Each source's rows count toward its list: the BTC book's toward BTC, every other source's toward the main list
  const ofList = (y) => (market === 'ETH' ? !y.market || y.market === 'ETH' : y.market === market)
  const out = []
  for (const x of experiments) {
    const own = upTo.filter((i) => i.experiment === x)
    const r = await ponder.get(`/labs/ponder/activity?experiment=${x}&limit=${ACTIVITY_NEWEST}&toBlock=${block}${m}`)
    if (r.status !== 200 || !Array.isArray(r.body?.items)) {
      out.push({ experiment: x, ...(m ? { market } : {}), comparable: false, match: null, reason: `Ponder answered ${r.status}` })
      continue
    }
    const ownIds = own.slice(0, ACTIVITY_NEWEST).map((i) => i.id)
    const theirIds = r.body.items.filter(inWindow).map((i) => i.id)
    const at = ownIds.findIndex((id, k) => id !== theirIds[k])
    const first = at >= 0 ? at : ownIds.length !== theirIds.length ? Math.min(ownIds.length, theirIds.length) : -1
    const newest = { checked: ownIds.length, match: first === -1, ...(first >= 0 ? { firstDifference: { position: first, own: ownIds[first] ?? null, ponder: theirIds[first] ?? null } } : {}) }
    const ponderCount = src.body.sources.filter((y) => y.experiment === x && ofList(y)).reduce((n, y) => n + y.rows, 0)
    const counts = { own: own.length, ponder: ponderCount, match: own.length === ponderCount }
    const match = allMatch([newest.match, counts.match])
    const reason =
      match === false
        ? [newest.match === false ? `newest ${ACTIVITY_NEWEST} differ at position ${first} (own ${newest.firstDifference.own}, ponder ${newest.firstDifference.ponder})` : null, counts.match === false ? `count own ${counts.own}, ponder ${counts.ponder}` : null].filter(Boolean).join('; ')
        : null
    out.push({ experiment: x, ...(m ? { market } : {}), comparable: true, match, ...(reason ? { reason } : {}), newest, counts, ...(m && limited ? { limited } : {}) })
  }
  return { limited, out }
}

/**
 * The activity index (our scanner's items) against Ponder's activity table, at the lower of the two blocks reached,
 * list by list (`compareList`): the main list (every experiment, the ETH book included) against Ponder's rows without
 * `market`, and each other market's book list (`s.markets.BTC`) against Ponder's `market=BTC` rows, as one more
 * entry in `experiments` with its `market`.
 *
 * Our scanner keeps at most `maxItems` (labs.mjs LABS_MAX_ITEMS) in its main list and, once full, drops its oldest
 * items across every experiment together, so a small, old experiment loses items Ponder keeps. A market's list has its
 * own cap (`marketMax`, LABS_MARKET_MAX_ITEMS) and its own window: each is compared above its own oldest block.
 */
export async function compareActivityIndex(ponder, s, maxItems = 20_000, marketMax = 20_000) {
  const p = ponder.progress()
  if (!p?.ready || p.block === null) return { comparable: false, match: null, reason: 'Ponder is not ready' }
  if (!s?.backfilled || s.scannedThrough === null) return { comparable: false, match: null, reason: 'our activity index has not backfilled' }
  const block = Math.min(Number(s.scannedThrough), Number(p.block))
  const main = await compareList(ponder, s.items, maxItems, block, 'ETH', EXPERIMENT_NAMES, s.windowFrom ?? null)
  const out = [...main.out]
  for (const [market, list] of Object.entries(s.markets ?? {})) out.push(...(await compareList(ponder, list.items, marketMax, block, market, ['syntheticBook'], s.windowFrom ?? null)).out)
  return { comparable: out.some((x) => x.comparable), block, ...(main.limited ? { limited: main.limited } : {}), match: allMatch(out.map((x) => x.match)), experiments: out }
}

/** How many of the last ROUNDS comparisons could be made, and how many matched, per data set */
export const ROUNDS = 20

/**
 * Runs both comparisons and stores the result on the client for /labs/health; never throws. `match` is true only when
 * both data sets match and Ponder filled in no value it should have read (`readFallbacksOther`; the expected kind is
 * the ETH book's tradeFeeBps() before it existed).
 */
export async function compareSources(ponder, { flows, history, client, read = readPoint, labs = null, maxItems, marketMax }, now = () => Date.now()) {
  const at = now()
  const p = ponder.progress()
  const safe = (f) => f().catch(() => ({ comparable: false, match: null, reason: 'comparison failed' }))
  let result
  if (!p) result = { at, match: null, reason: 'Ponder is not answering', flows: null, history: null, activity: null }
  else {
    const f = flows ? await safe(() => compareFlows(ponder, flows, at)) : null
    // History reads the chain at Ponder's latest point; not worth it while Ponder is still backfilling
    const h = !history || !client ? null : p.ready ? await safe(() => compareHistory(ponder, history, client, read)) : { comparable: false, match: null, reason: 'Ponder is not ready' }
    // The activity index against Ponder's activity table (`labs` returns our scanner's state)
    const a = labs ? await safe(() => compareActivityIndex(ponder, labs(), maxItems, marketMax)) : null
    const fallbacks = { total: p.readFallbacks ?? null, expected: p.readFallbacksExpected ?? null, other: p.readFallbacksOther ?? null }
    const present = [f, h, a].filter(Boolean)
    const match = fallbacks.other > 0 ? false : present.length ? allMatch(present.map((x) => x.match)) : null
    result = {
      at,
      match,
      ...(fallbacks.other > 0 ? { reason: `${fallbacks.other} value(s) in Ponder were filled in by a fallback rather than read` } : match === null ? { reason: 'not everything could be compared this round; see flows, history and activity' } : {}),
      readFallbacks: fallbacks,
      flows: f,
      history: h,
      activity: a,
    }
  }
  ponder.recordRound({ at, flows: result.flows?.match ?? null, history: result.history?.match ?? null, activity: result.activity?.match ?? null })
  ponder.setComparison(result)
  return result
}

/**
 * Ponder's answer, or a string saying why it is not used. Only a Ponder that its last progress poll found ready and
 * within its age limit is asked, and an answer that says `complete: false` (a backfill still running) is not used:
 * our own data is more complete then.
 */
/** Why Ponder must not be asked now (not ready, failed, or over its age limit behind), or null when it may be */
export function ponderUnusable(h) {
  if (!h.ready) return h.failed ? 'Ponder has failed; see /labs/health' : 'Ponder is not ready'
  if (h.stale) return `Ponder is ${Math.round((h.ageMs ?? 0) / 1000)}s behind`
  return null
}

async function fromPonder(ponder, u, { ok, coverage }, adapt) {
  const why = ponderUnusable(ponder.health())
  if (why) return why
  try {
    const r = await ponder.get(`${u.pathname}${u.search}`)
    if (r.status !== 200 || !r.body) return `Ponder answered ${r.status}`
    if (r.body.complete === false) return 'Ponder answered with complete: false'
    const body = await adapt(r.body)
    return ok({ ...body, coverage: { ...coverage, ...body.coverage, now: coverage.now, source: 'ponder' } })
  } catch (e) {
    return e?.name === 'TimeoutError' ? 'Ponder did not answer in time' : 'Ponder is not answering'
  }
}

/**
 * Serves `dataset` from its configured source. With `ponder`, the request is forwarded to the Ponder process when it
 * is ready (`fromPonder`); otherwise, or if it does not answer 200 within the timeout, `own()` serves it and `coverage.sourceFallback` says why. `adapt` may
 * replace parts of Ponder's body (pool history puts our live head read in `now`). Every 200 says
 * `coverage.source`.
 */
export async function served(dataset, u, { ponder, ok, coverage }, own, adapt = async (body) => body) {
  let fallback = null
  if (ponder?.sources?.[dataset] === 'ponder') {
    fallback = await fromPonder(ponder, u, { ok, coverage }, adapt)
    ponder.noteServed?.(dataset, typeof fallback === 'object' && fallback !== null)
  }
  if (fallback && typeof fallback === 'object') return fallback
  const res = await own()
  if (res?.status !== 200 || !res.body?.coverage) return res
  // Ponder serves this data set but could not answer, and our own series is not whole for the request (still catching
  // up, or it began inside the scan window, docs/design/after-rpc-pruning.md): totals that read as the whole range would
  // be wrong, so say so with a 503 the app treats as "keep what you showed" rather than a 200 it could display. Not
  // counted toward the 503 warning: with a windowed scan every Ponder miss on `all` or `30d` lands here, and one
  // timeout must not open a backend-down issue. A Ponder that keeps missing is already a reason (`fallingBack`)
  if (fallback && res.body.complete === false) {
    return { status: 503, body: { unavailable: true, error: 'This answer needs data no source can give completely right now', reason: `${fallback}; our own data does not cover the whole range (from ${res.body.coverage?.flows?.completeFrom ?? 'unknown'})`, retryAfter: RETRY_AFTER_S, coverage: { ...res.body.coverage, source: 'none' } } }
  }
  return { ...res, body: { ...res.body, coverage: { ...res.body.coverage, source: 'own', ...(fallback ? { sourceFallback: fallback } : {}) } } }
}
