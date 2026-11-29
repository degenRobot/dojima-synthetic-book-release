// Liquidation episodes (docs/design/book-liquidation-episodes.md), served at /labs/book/pool/episodes.
// The chain half comes from the Ponder lane (/labs/ponder/book/episodes, rebuilt from its activity table); the keeper
// half from each book lane's legs file on the shared volume (BOOK_EPISODES_FILES). Joined here by trader and block.
// Read-only: nothing here signs, writes or reads the chain.
import { readFileSync } from 'node:fs'

const WAD = 10n ** 18n
const BPS = 10_000n
const big = (v) => (v === null || v === undefined ? null : BigInt(v))
const abs = (v) => (v < 0n ? -v : v)
const str = (v) => (v === null || v === undefined ? null : v.toString())

/** `ETH=/data/book-episodes.json,BTC=/data/book-btc-episodes.json` into { ETH: path, BTC: path } */
export function episodeFiles(env) {
  const out = {}
  for (const part of String(env.BOOK_EPISODES_FILES ?? '').split(',')) {
    const [m, p] = part.split('=').map((x) => x?.trim())
    if (m && p) out[m.toUpperCase()] = p
  }
  return out
}

/** One book lane's legs (the keeper's Journal file: { scope, state: { open, closed } }), or why there are none */
export function readLegs(path, read = (p) => readFileSync(p, 'utf8')) {
  if (!path) return { legs: [], file: { status: 'not configured' } }
  try {
    const f = JSON.parse(read(path))
    const legs = [...(f.state?.closed ?? []), ...(f.state?.open ?? [])]
    return { legs, file: { status: 'read', scope: f.scope ?? null, open: f.state?.open?.length ?? 0, closed: f.state?.closed?.length ?? 0 } }
  } catch (e) {
    return { legs: [], file: { status: e?.code === 'ENOENT' ? 'missing' : 'unreadable' } }
  }
}

/** The parameters in force at `block`: the latest ParamsSet and TradeFeeSet at or before it */
export function settingsAt(settings, block) {
  let params = null
  let tradeFeeBps = null
  for (const s of settings ?? []) {
    if (BigInt(s.block) > BigInt(block)) break
    if (s.event === 'ParamsSet') params = s.args?.params ?? null
    if (s.event === 'TradeFeeSet') tradeFeeBps = Number(s.args?.bps)
  }
  return {
    maintenanceBps: params ? Number(params.maintenanceBps) : null,
    liquidationRewardBps: params ? Number(params.liquidationRewardBps) : null,
    maxLeverage: params ? Number(params.maxLeverage) : null,
    tradeFeeBps,
  }
}

/**
 * Each leg onto the chain episode it belongs to. The episodes of one lifecycle split it into stretches: from
 * `stretchFrom` (the previous episode's end, or the lifecycle's open, fixed by the derivation over the whole history)
 * to the episode's own end, or for ever while open. A leg belongs to the episode whose stretch holds its first block;
 * at a shared boundary block the later episode wins (the earlier one ended there). Because the stretches come with
 * each episode, a page that holds only some of a lifecycle's episodes never moves a leg to the wrong one; legs whose
 * episode is on another page come back unmatched. Legs with no episode come back as `observedOnly`.
 */
export function joinLegs(episodes, legs) {
  const byTrader = new Map()
  for (const e of episodes) {
    const k = e.trader.toLowerCase()
    if (!byTrader.has(k)) byTrader.set(k, [])
    byTrader.get(k).push(e)
  }
  for (const list of byTrader.values()) list.sort((a, b) => (BigInt(a.startBlock) < BigInt(b.startBlock) ? -1 : 1))
  const legsOf = new Map(episodes.map((e) => [e.key, []]))
  const observedOnly = []
  for (const leg of legs) {
    const at = BigInt(leg.first.block)
    let home = null
    for (const e of byTrader.get(String(leg.trader).toLowerCase()) ?? []) {
      const from = e.stretchFrom === null || e.stretchFrom === undefined ? null : BigInt(e.stretchFrom)
      // an unknown start (the open predates the history) admits a leg only from the episode's own first event
      const lo = from ?? (e.n === 1 ? null : BigInt(e.startBlock))
      const to = e.endBlock === null ? null : BigInt(e.endBlock)
      if ((lo === null || at >= lo) && (to === null || at <= to)) home = e
    }
    if (home) legsOf.get(home.key).push(leg)
    else observedOnly.push(leg)
  }
  return { legsOf, observedOnly }
}

/**
 * The crossing as a bound `(lower, upper]` and its source, from the episode's earliest leg only.
 * - `keeper`: that leg's previous healthy read and its first read below. The lane's reads run at the latest block, so
 *   each read's head is the lowest block it can have seen: the healthy read's head is a safe lower end, and the first
 *   read below gives the upper end when the recorder's pinned read confirmed it there (`blockExact`), or the next
 *   pass's head (`blockAtMost`); without either the upper end is unknown.
 * - `keeper-open-below`: the earliest leg had no healthy read (first seen below, or a restart): the lower end is the
 *   lifecycle's open, or unknown when that predates the indexed history.
 * - `none`: no leg; the lifecycle's open and the episode's first liquidation event. The export's archive walk
 *   replaces it with `walk`.
 */
export function crossingBound(e, legs) {
  const earliest = legs.slice().sort((a, b) => (BigInt(a.first.block) < BigInt(b.first.block) ? -1 : BigInt(a.first.block) > BigInt(b.first.block) ? 1 : 0))[0] ?? null
  const open = e.lifecycle.openKnown ? BigInt(e.lifecycle.openBlock) : null
  const width = (lo, hi) => (lo === null || hi === null ? null : Number(BigInt(hi) - BigInt(lo)))
  if (earliest) {
    const upper = earliest.first.blockExact ? earliest.first.block : (earliest.first.blockAtMost ?? null)
    if (earliest.lastHealthyBlock !== null) return { source: 'keeper', lower: earliest.lastHealthyBlock, upper, widthBlocks: width(earliest.lastHealthyBlock, upper) }
    return { source: 'keeper-open-below', lower: str(open), upper, widthBlocks: width(open, upper) }
  }
  const upper = BigInt(e.startBlock)
  return { source: 'none', lower: str(open), upper: str(upper), widthBlocks: width(open, upper) }
}

/** Blocks from the crossing to the episode's last fill, as the range the bound allows */
export function delayRange(bound, lastFillBlock) {
  if (lastFillBlock === null || bound.upper === null) return null
  const last = BigInt(lastFillBlock)
  const min = last - BigInt(bound.upper)
  const max = bound.lower === null ? null : last - BigInt(bound.lower) - 1n
  return { minBlocks: Number(min), maxBlocks: max === null ? null : Number(max) }
}

/** The episode's first `Liquidated` (market or matched) and the position size just before its own fills */
export function firstLiquidation(e) {
  const liq = e.attempts.find((a) => a.kind !== 'queue-wait') ?? null
  if (!liq || e.sizeAtStart === null) return { liq, sizeBefore: null }
  const before = (f) => BigInt(f.block) < BigInt(liq.block) || (BigInt(f.block) === BigInt(liq.block) && f.logIndex < liq.logIndex)
  const earlier = e.fills.filter((f) => before(f) && !(f.tx === liq.tx && f.via === 'liquidate'))
  return { liq, sizeBefore: BigInt(e.sizeAtStart) - earlier.reduce((s, f) => s + abs(BigInt(f.delta)), 0n) }
}

/**
 * Cost after the line for one episode, in USD (1e18) and bp. Two bases, each named in the result: every term but the
 * overshoot is in bp of the position at the episode's start (its size at the mark of the first event), the base the
 * size buckets use too; the overshoot is in bp of the position at the first `Liquidated`, where it is measured. `marks` maps a
 * block to the mark at that block (from a keeper read or an archive read); a term that needs a missing mark is null.
 * `maintenanceBps` must be the value in force at the first `Liquidated` log. BadDebt is reported beside the terms,
 * never added to them.
 * - `lineOvershoot`: at the first `Liquidated`, maintenance on the position as it stood just before that log's own
 *   fills (after any queue fills), at the mark of that block, less the `equity` that log reports: one size, one
 *   block. Null for an episode with no `Liquidated` (a queued close not yet finished).
 * - `executionCost`: against the mark at each fill's block, signed so a favourable match lowers it. Resting fills are
 *   logged at settlement at the resting tick, so they are left out.
 * - `waitDrift`: for fills that came through the queue, the mark's move from the episode's first event to the fill.
 */
export function episodeCosts(e, { marks = new Map(), maintenanceBps = null } = {}) {
  const markAt = (b) => (marks.has(String(b)) ? BigInt(marks.get(String(b))) : null)
  const long = e.long
  const { liq, sizeBefore } = firstLiquidation(e)
  const firstBlock = e.attempts[0]?.block ?? null
  const markFirst = firstBlock === null ? null : markAt(firstBlock)
  const markLiq = liq ? markAt(liq.block) : null
  // The episode's base: the whole position when the liquidation began (9 filled through the queue and 1 sold later is
  // 10, not 1). The overshoot's own base: what was left at the first Liquidated
  const notional = e.sizeAtStart !== null ? (markFirst !== null ? (BigInt(e.sizeAtStart) * markFirst) / WAD : null) : null
  const notionalLiq = liq && sizeBefore !== null && markLiq !== null ? (sizeBefore * markLiq) / WAD : null
  const bpOf = (base) => (v) => (v === null || base === null || base === 0n ? null : Number((v * BPS * 100n) / base) / 100)
  const bp = bpOf(notional)
  const overshoot = liq && notionalLiq !== null && maintenanceBps !== null ? (notionalLiq * BigInt(maintenanceBps)) / BPS - BigInt(liq.equity) : null
  let execution = 0n
  let executionKnown = true
  let wait = 0n
  let waitKnown = true
  let waited = false
  for (const f of e.fills) {
    const closed = abs(BigInt(f.delta))
    const price = BigInt(f.price)
    const sign = long ? 1n : -1n
    if (f.source !== 'resting') {
      const m = markAt(f.block)
      if (m === null) executionKnown = false
      else execution += (sign * closed * (m - price)) / WAD
    }
    if (f.via === 'queue') {
      waited = true
      const m = markAt(f.block)
      if (m === null || markFirst === null) waitKnown = false
      else wait += (sign * closed * (markFirst - m)) / WAD
    }
  }
  const execTerm = e.fills.some((f) => f.source !== 'resting') ? (executionKnown ? execution : null) : 0n
  const waitTerm = waited ? (waitKnown ? wait : null) : 0n
  const estFee = e.attempts.reduce((s, a) => (a.estFee === undefined || a.estFee === null ? s : s + BigInt(a.estFee)), 0n)
  const reward = e.attempts.reduce((s, a) => s + (a.reward ? BigInt(a.reward) : 0n), 0n)
  const fees = e.fills.reduce((s, f) => s + BigInt(f.fee), 0n)
  const badDebt = BigInt(e.badDebt)
  return {
    notionalAtFirst: str(notional),
    bpBase: 'notionalAtFirst: sizeAtStart at the mark of the episode first event (lineOvershootBps: notionalAtFirstLiquidation)',
    notionalAtFirstLiquidation: str(notionalLiq),
    sizeAtFirstLiquidation: str(sizeBefore),
    maintenanceBps,
    observed: { equityAtFirstLiquidation: liq ? liq.equity : null, fillFees: str(fees), reward: str(reward), badDebt: str(badDebt), badDebtBps: bp(badDebt) },
    lineOvershoot: str(overshoot),
    lineOvershootBps: bpOf(notionalLiq)(overshoot),
    executionCost: str(execTerm),
    executionCostBps: bp(execTerm),
    executionNote: 'Market fill prices include the RISEx taker fee; Resting fills are left out (logged at settlement)',
    waitDrift: str(waitTerm),
    waitDriftBps: bp(waitTerm),
    estimated: { liquidationFee: str(estFee), note: 'fee on order size, closed value x tradeFeeBps, zero when bad debt was booked' },
  }
}

/**
 * Which route the episode took. `queue` when a `LiquidationQueued` was emitted or the keeper's matched attempt was
 * `liquidateToQueue`. A `liquidateToQueue` that matched in full emits no `LiquidationQueued` and leaves the same logs
 * as `liquidate`, so without a keeper leg such an episode reads `market` and says the chain cannot tell.
 */
export function routeOf(e, attempts) {
  if (e.attempts.some((a) => a.kind === 'queue-wait')) return { route: 'queue', evidence: 'LiquidationQueued' }
  const fns = attempts.map((a) => a.keeper?.fn).filter(Boolean)
  if (fns.includes('liquidateToQueue')) return { route: 'queue', evidence: 'keeper' }
  if (fns.length) return { route: 'market', evidence: 'keeper' }
  return { route: 'market', evidence: 'chain', note: 'market, or a liquidateToQueue that matched in full: the logs are the same' }
}

/** One served episode: the chain episode, its legs, the crossing bound, delays and costs */
export function presentEpisode(e, legs, settings, marks = new Map()) {
  const bound = crossingBound(e, legs)
  const lastFill = e.fills.at(-1)?.block ?? null
  const firstLiq = e.attempts.find((a) => a.kind !== 'queue-wait') ?? null
  const inForce = settingsAt(settings, firstLiq?.block ?? e.startBlock)
  const hashes = new Map()
  for (const l of legs) for (const a of l.attempts ?? []) if (a.hash) hashes.set(a.hash.toLowerCase(), { leg: l.id, fn: a.fn, outcome: a.outcome, at: a.at, nonce: a.nonce ?? null })
  const firstAttempt = legs.flatMap((l) => (l.attempts ?? []).map((a) => ({ ...a, leg: l }))).sort((a, b) => a.at - b.at)[0] ?? null
  const firstLeg = legs.slice().sort((a, b) => (BigInt(a.first.block) < BigInt(b.first.block) ? -1 : 1))[0] ?? null
  const attempts = e.attempts.map((a) => ({ ...a, keeper: hashes.get(String(a.tx).toLowerCase()) ?? null }))
  return {
    ...e,
    attempts,
    ...routeOf(e, attempts),
    legs,
    parameters: inForce,
    crossing: bound,
    timing: {
      firstObservedBlock: firstLeg?.first.block ?? null,
      firstObservedToFirstAttemptMs: firstLeg && firstAttempt ? firstAttempt.at - firstLeg.first.at : null,
      firstObservedToFirstLiquidationBlocks: firstLeg && firstLiq ? Number(BigInt(firstLiq.block) - BigInt(firstLeg.first.block)) : null,
      crossingToLastFill: delayRange(bound, lastFill),
    },
    // The legs' marks come from unpinned reads, so they are not tied to a block: marks come from the export's archive reads
    costs: episodeCosts(e, { marks, maintenanceBps: inForce.maintenanceBps }),
  }
}

/**
 * GET /labs/book/pool/episodes?market=ETH|BTC[&toBlock=]. Only the Ponder lane holds the events the episodes need
 * (the scanner drops Filled.source and Liquidated.equity), so with Ponder down this answers 503 rather than a partial
 * list. `files` maps a market to its legs file.
 */
export async function episodesRoute(u, { ponder, ok, files, read }) {
  const market = (u.searchParams.get('market') ?? 'ETH').toUpperCase()
  if (market !== 'ETH' && market !== 'BTC') return { status: 400, body: { error: 'market must be one of ETH, BTC' } }
  const raw = u.searchParams.get('toBlock')
  if (raw !== null && !/^\d+$/.test(raw)) return { status: 400, body: { error: 'toBlock must be a block number' } }
  const before = u.searchParams.get('before')
  if (before !== null && !/^\d+$/.test(before)) return { status: 400, body: { error: 'before must be a block number' } }
  const limit = u.searchParams.get('limit') ?? '200'
  if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 1000) return { status: 400, body: { error: 'limit must be 1 to 1000' } }
  if (!ponder) return { status: 503, body: { error: 'Episodes come from the Ponder lane, which is not configured' } }
  let r
  try {
    r = await ponder.get(`/labs/ponder/book/episodes?market=${market}&limit=${limit}${raw === null ? '' : `&toBlock=${raw}`}${before === null ? '' : `&before=${before}`}`)
  } catch {
    r = { status: 0 }
  }
  if (r.status !== 200 || !r.body?.episodes) return { status: 503, body: { error: 'The Ponder lane did not answer; episodes are not served from any other source' } }
  const { legs, file } = readLegs(files?.[market], read)
  const upTo = raw === null ? null : BigInt(raw)
  const inView = upTo === null ? legs : legs.filter((l) => BigInt(l.first.block) <= upTo)
  const { legsOf, observedOnly } = joinLegs(r.body.episodes, inView)
  const episodes = r.body.episodes.map((e) => presentEpisode(e, legsOf.get(e.key) ?? [], r.body.settings))
  const latest = settingsAt(r.body.settings, raw ?? r.body.coverage?.reachedBlock ?? Number.MAX_SAFE_INTEGER)
  // Observed-only legs are known only when every episode is on this page: otherwise a leg's episode may be on another
  const whole = before === null && !r.body.page?.next
  const counts = { episodes: episodes.length, withLegs: episodes.filter((e) => e.legs.length).length, keeperBound: episodes.filter((e) => e.crossing.source === 'keeper').length, unknownOpen: episodes.filter((e) => !e.lifecycle.openKnown).length, observedOnly: whole ? observedOnly.length : null }
  return ok({
    market,
    book: r.body.book,
    parameters: latest,
    keeper: { file, routes: [...new Set(inView.map((l) => l.route))], implementations: [...new Set(inView.map((l) => l.implementation).filter(Boolean))] },
    counts,
    sources: { chain: r.body.coverage, keeper: file },
    page: r.body.page ?? null,
    episodes,
    observedOnly: whole ? observedOnly : null,
  })
}
