#!/usr/bin/env node
// Liquidation episodes export (see docs/design/book-liquidation-episodes.md). Read-only.
//
//   node backend/api/scripts/episodes-export.mjs --market ETH [--api http://127.0.0.1:8080] [--out file.json]
//   node backend/api/scripts/episodes-export.mjs --market ETH --from-block 60095000 [--rpc URL]
//
// Source: the API's /labs/book/pool/episodes (chain episodes joined with the keeper legs), or with --from-block the
// book's own logs read from the RPC and rebuilt here by the same derivation (no keeper legs: for a trace before the
// route is deployed, or a check against Ponder). Then, from archive state at earlier blocks:
// - the crossing: `isLiquidatable(trader)` one block at a time back from the block before the first liquidation event
//   to the first `false` (the start of the run that ended in the liquidation), at most --walk-cap blocks;
// - the mark around each fill and the first liquidation event: `markPrice()` at the end of the block before and at the
//   end of the block itself. An oracle update can land in the same block before the liquidation, so which of the two
//   the transaction saw is not known from state alone; costs are given against both;
// - the maintenance in force, from `params()` at the first liquidation event's block, when the source gave none.
// Archive state is pruned too, so every probe result is written to the output, which can be read back later.
// Writes JSON (episodes with their bound, costs and probes, then distributions by route and size) to --out or stdout,
// and a short summary to stderr.
import { writeFileSync } from 'node:fs'
import { createPublicClient, decodeEventLog, getAddress, http, parseAbi } from 'viem'
import { deriveEpisodes, episodeRow, plainEpisode } from '@dojima/book-sdk/episodes'
import { crossingBound, delayRange, episodeCosts, presentEpisode } from '../book/episodes.mjs'

const BOOKS = { ETH: '0xb070893EC0a416AC72ddD77D226f9513B327B1f1', BTC: '0x4CebD759CE967967Ca922eA63B6FB96d8fa4B8fb' }
const EVENTS = parseAbi([
  'event Filled(address indexed trader, int256 sizeDelta, uint256 price, int256 newSize, int256 realizedPnl, uint256 fee, uint8 source)',
  'event Liquidated(address indexed trader, address indexed liquidator, int256 size, int256 equity, uint256 reward)',
  'event LiquidationQueued(address indexed trader, address indexed liquidator, int256 size)',
  'event Queued(address indexed trader, int256 size)',
  'event QueueCancelled(address indexed trader, int256 size)',
  'event BadDebt(address indexed trader, uint256 amount)',
  'event MarginDeposited(address indexed trader, uint256 amount)',
])
const VIEWS = parseAbi([
  'function isLiquidatable(address) view returns (bool)',
  'function markPrice() view returns (uint256)',
  'function params() view returns ((uint256 maxLongOI,uint256 maxShortOI,uint16 maxLeverage,uint16 maintenanceBps,uint16 winFeeBps,uint16 liquidationRewardBps,uint16 maxMidMarkBps,uint16 marketSlippageBps,uint16 poolCoverBps,bool opensPaused))',
])
const SPAN = 5_000n
const SIZE_BUCKETS = [
  ['under $100', 0, 100],
  ['$100 to $1k', 100, 1_000],
  ['$1k to $10k', 1_000, 10_000],
  ['$10k and over', 10_000, Number.POSITIVE_INFINITY],
]

function args(argv) {
  const out = { market: 'ETH', api: 'http://127.0.0.1:8080', rpc: process.env.LABS_RPC_DEFAULT || 'https://indexing.testnet.riselabs.xyz', walkCap: 2_000, out: null, fromBlock: null, toBlock: null, trader: null }
  for (let i = 2; i < argv.length; i += 2) {
    const [k, v] = [argv[i], argv[i + 1]]
    if (k === '--market') out.market = v.toUpperCase()
    else if (k === '--api') out.api = v
    else if (k === '--rpc') out.rpc = v
    else if (k === '--walk-cap') out.walkCap = Number(v)
    else if (k === '--out') out.out = v
    else if (k === '--from-block') out.fromBlock = BigInt(v)
    else if (k === '--to-block') out.toBlock = BigInt(v)
    else if (k === '--trader') out.trader = v.toLowerCase()
    else throw Error(`unknown option ${k}`)
  }
  if (!BOOKS[out.market]) throw Error('--market must be ETH or BTC')
  return out
}

/** The chain episodes rebuilt from the book's logs over [from, to] */
async function fromLogs(client, book, market, from, to) {
  const rows = []
  for (let s = from; s <= to; s += SPAN) {
    const e = s + SPAN - 1n < to ? s + SPAN - 1n : to
    const logs = await client.getLogs({ address: book, fromBlock: s, toBlock: e })
    for (const l of logs) {
      let d
      try {
        d = decodeEventLog({ abi: EVENTS, data: l.data, topics: l.topics })
      } catch {
        continue
      }
      rows.push(episodeRow({ event: d.eventName, block: l.blockNumber, logIndex: l.logIndex, tx: l.transactionHash, args: d.args }))
    }
  }
  return deriveEpisodes(rows, { chainId: await client.getChainId(), book, market }).map(plainEpisode)
}

/**
 * Every episode from the API, page by page (newest first, 1,000 a page) until `page.next` is empty, all pinned to the
 * block the first page reached so new episodes cannot shift the pages. Fails unless the pages add up to the total the
 * route reports.
 */
export async function allPages(api, market, get = (url) => fetch(url).then(async (r) => ({ ok: r.ok, status: r.status, body: r.ok ? await r.json() : null }))) {
  const episodes = []
  let first = null
  let before = null
  let pages = 0
  let toBlock = null
  for (;;) {
    const q = new URLSearchParams({ market, limit: '1000' })
    if (toBlock !== null) q.set('toBlock', toBlock)
    if (before !== null) q.set('before', before)
    const r = await get(`${api}${api === 'https://dojima-testnet.fly.dev' ? '/labs' : ''}/book/pool/episodes?${q}`)
    if (!r.ok) throw Error(`episodes route answered ${r.status}`)
    first ??= r.body
    toBlock ??= r.body.sources?.chain?.reachedBlock ?? null
    episodes.push(...r.body.episodes)
    pages++
    before = r.body.page?.next ?? null
    if (before === null) break
  }
  const total = first.page?.total ?? episodes.length
  if (episodes.length !== total) throw Error(`pages hold ${episodes.length} episodes but the route reports ${total}`)
  return { episodes: episodes.reverse(), total, pages, first }
}

/** Back from `start` to the first block where the trader was not liquidatable; null past the cap */
async function walkBack(client, book, trader, start, cap) {
  const probes = []
  for (let b = start, n = 0; n < cap && b > 0n; b--, n++) {
    const v = await client.readContract({ address: book, abi: VIEWS, functionName: 'isLiquidatable', args: [getAddress(trader)], blockNumber: b }).catch(() => null)
    probes.push([b.toString(), v])
    if (v === null) return { found: false, reason: 'archive state unreadable', probes }
    if (v === false) return { found: true, lower: b, probes }
  }
  return { found: false, reason: `more than ${cap} blocks`, probes }
}

const markAt = (client, book, block) =>
  client
    .readContract({ address: book, abi: VIEWS, functionName: 'markPrice', blockNumber: block })
    .then((v) => v.toString())
    .catch(() => null)

const quantile = (xs, q) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))]
}
const dist = (xs) => ({ n: xs.length, min: quantile(xs, 0), median: quantile(xs, 0.5), p90: quantile(xs, 0.9), max: quantile(xs, 1) })

/** Distributions by route and size bucket, with how much of each is missing */
export function distributions(episodes) {
  const groups = new Map()
  for (const e of episodes) {
    const route = e.route ?? (e.attempts.some((a) => a.kind === 'queue-wait') ? 'queue' : 'market')
    const usd = e.costs.notionalAtFirst === null ? null : Number(BigInt(e.costs.notionalAtFirst) / 10n ** 12n) / 1e6
    const bucket = usd === null ? 'notional unknown' : SIZE_BUCKETS.find(([, lo, hi]) => usd >= lo && usd < hi)[0]
    for (const key of [`${route} | all sizes`, `${route} | ${bucket}`]) {
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(e)
    }
  }
  const out = {}
  for (const [key, list] of [...groups].sort()) {
    const num = (f) => list.map(f).filter((v) => v !== null && v !== undefined && Number.isFinite(v))
    out[key] = {
      episodes: list.length,
      statuses: Object.fromEntries([...new Set(list.map((e) => e.status))].map((s) => [s, list.filter((e) => e.status === s).length])),
      crossingToLastFillBlocks: { lowerEnd: dist(num((e) => e.timing.crossingToLastFill?.minBlocks)), upperEnd: dist(num((e) => e.timing.crossingToLastFill?.maxBlocks)) },
      boundWidthBlocks: dist(num((e) => e.crossing.widthBlocks)),
      firstObservedToFirstAttemptMs: dist(num((e) => e.timing.firstObservedToFirstAttemptMs)),
      lineOvershootBps: dist(num((e) => e.costs.lineOvershootBps)),
      executionCostBps: dist(num((e) => e.costs.executionCostBps)),
      executionCostBpsAtBlockEnd: dist(num((e) => e.costsAtBlockEnd?.executionCostBps)),
      waitDriftBps: dist(num((e) => e.costs.waitDriftBps)),
      badDebtBps: dist(num((e) => e.costs.observed.badDebtBps)),
      missing: {
        noKeeperLeg: list.filter((e) => !e.legs?.length).length,
        boundFromKeeper: list.filter((e) => e.crossing.source === 'keeper').length,
        boundFromWalk: list.filter((e) => e.crossing.source === 'walk').length,
        noBound: list.filter((e) => e.crossing.source === 'none').length,
        unknownOpen: list.filter((e) => !e.lifecycle.openKnown).length,
        noMark: list.filter((e) => e.costs.notionalAtFirst === null).length,
        unattributedSize: list.filter((e) => BigInt(e.unattributed) !== 0n).length,
        routeFromChainOnly: list.filter((e) => e.evidence === 'chain').length,
      },
      // The design keeps two boundary rules simple; these say how often they bite. A position that went below, came
      // back with no liquidation, then went below again is one episode while no fill or deposit came between
      multiAttemptOrLeg: list.filter((e) => e.attempts.filter((a) => a.kind !== 'queue-wait').length > 1 || (e.legs?.length ?? 0) > 1).length,
      // A deposit under 1 USDC ends an episode and the next liquidation of the same position starts another
      possibleDustSplit: list.filter((e) => e.status === 'topped-up' && e.closedBy && BigInt(e.closedBy.amount) < 1_000_000n && episodes.some((x) => x !== e && x.lifecycle.open === e.lifecycle.open && BigInt(x.startBlock) > BigInt(e.startBlock))).length,
    }
  }
  return out
}

async function main() {
  const o = args(process.argv)
  const book = BOOKS[o.market]
  const client = createPublicClient({ transport: http(o.rpc, { timeout: 20_000 }) })
  let episodes
  let source
  if (o.fromBlock !== null) {
    const to = o.toBlock ?? (await client.getBlockNumber())
    episodes = (await fromLogs(client, book, o.market, o.fromBlock, to)).map((e) => presentEpisode(e, [], []))
    source = { kind: 'rpc logs', fromBlock: o.fromBlock.toString(), toBlock: to.toString(), note: 'no keeper legs; lifecycles opened before fromBlock have an unknown open' }
  } else {
    const pages = await allPages(o.api, o.market)
    episodes = pages.episodes
    source = { kind: 'api', api: o.api, pages: pages.pages, total: pages.total, chain: pages.first.sources?.chain ?? null, keeper: pages.first.sources?.keeper ?? null }
  }
  if (o.trader) episodes = episodes.filter((e) => e.trader.toLowerCase() === o.trader)
  const out = []
  for (const e of episodes) {
    const firstEvent = BigInt(e.attempts[0]?.block ?? e.startBlock)
    const liqBlock = BigInt(e.attempts.find((a) => a.kind !== 'queue-wait')?.block ?? firstEvent)
    const probes = { walk: null, marks: {} }
    let bound = e.crossing
    if (bound.source !== 'keeper' || bound.upper === null) {
      const w = await walkBack(client, book, e.trader, firstEvent - 1n, o.walkCap)
      probes.walk = { start: (firstEvent - 1n).toString(), found: w.found, reason: w.reason ?? null, probes: w.probes.length, lastProbes: w.probes.slice(-3) }
      if (w.found) bound = { source: 'walk', lower: w.lower.toString(), upper: (w.lower + 1n).toString(), widthBlocks: 1, note: 'isLiquidatable read at each block back from the first liquidation event' }
      else bound = { ...crossingBound(e, e.legs ?? []), walk: w.reason }
    }
    // the mark before and after each fill's block and the first liquidation event's block
    const blocks = new Set([firstEvent, liqBlock, ...e.fills.map((f) => BigInt(f.block))])
    const before = new Map()
    const after = new Map()
    for (const b of blocks) {
      const [m0, m1] = await Promise.all([markAt(client, book, b - 1n), markAt(client, book, b)])
      probes.marks[b.toString()] = { before: m0, end: m1 }
      if (m0 !== null) before.set(b.toString(), m0)
      if (m1 !== null) after.set(b.toString(), m1)
    }
    // maintenance in force at the first Liquidated log (the source's ParamsSet history, else an archive read there)
    let maintenanceBps = e.parameters?.maintenanceBps ?? null
    if (maintenanceBps === null) {
      const p = await client.readContract({ address: book, abi: VIEWS, functionName: 'params', blockNumber: liqBlock }).catch(() => null)
      maintenanceBps = p ? Number(p.maintenanceBps) : null
    }
    const lastFill = e.fills.at(-1)?.block ?? null
    out.push({
      ...e,
      crossing: bound,
      timing: { ...e.timing, crossingToLastFill: delayRange(bound, lastFill) },
      costs: episodeCosts(e, { marks: before, maintenanceBps }),
      costsAtBlockEnd: episodeCosts(e, { marks: after, maintenanceBps }),
      probes,
    })
  }
  const result = { generatedAt: new Date().toISOString(), market: o.market, book, rpc: new URL(o.rpc).host, walkCap: o.walkCap, source, distributions: distributions(out), episodes: out }
  const json = JSON.stringify(result, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)
  if (o.out) writeFileSync(o.out, json)
  else process.stdout.write(`${json}\n`)
  const all = Object.entries(result.distributions).filter(([k]) => k.endsWith('all sizes'))
  for (const [k, d] of all) process.stderr.write(`${o.market} ${k}: ${d.episodes} episodes; crossing to last fill ${d.crossingToLastFillBlocks.lowerEnd.median ?? '?'} to ${d.crossingToLastFillBlocks.upperEnd.median ?? '?'} blocks (median); bad debt median ${d.badDebtBps.median ?? '?'} bp; no bound ${d.missing.noBound}\n`)
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => {
  process.stderr.write(`${e?.shortMessage ?? e?.message ?? e}\n`)
  process.exit(1)
})
