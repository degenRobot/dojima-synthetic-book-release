// What moved through each synthetic book pool, from the books' own events: fills (volume, opens, closes, fees),
// liquidations (value, rewards, estimated fees), bad debt and LP adds and removes. Served at /labs/book/pool/flows
// in time buckets, with the latest liquidations and closes as rows.
//
// The activity index (labs.mjs) holds only the ETH book and at most 20,000 items over every experiment, so this file
// scans both books itself from each book's start and keeps only the events it needs (see MAX_ROWS). Read-only: logs,
// block timestamps and two fee-rate views. Nothing here signs or writes.
import { readFileSync } from 'node:fs'
import { createPublicClient, decodeEventLog, getAddress, http, parseAbi } from 'viem'
import { ABIS, MAX_LOG_SPAN } from '@dojima/book-sdk'
import { readMany } from '@dojima/book-sdk/state'
import { MAX_RETURNED, RANGES, SAMPLE_SECONDS, dec, historyBooks } from './history.mjs'

/** Rows kept per market; past this the oldest go and `completeFrom` says from when the series is whole */
export const MAX_ROWS = 200_000
/** Most log spans one sync reads; a backfill longer than this carries on at the next sync */
export const SPANS_PER_SYNC = 40
/** How many recent liquidations and closes the route returns */
export const RECENT = 50
const WAD = 10n ** 18n
const BPS = 10_000n
/** USDC (6 decimals) to 1e18 */
const USDC_TO_WAD = 10n ** 12n
const RATES_ABI = parseAbi([
  'function tradeFeeBps() view returns (uint16)',
  'function params() view returns ((uint256 maxLongOI,uint256 maxShortOI,uint16 maxLeverage,uint16 maintenanceBps,uint16 winFeeBps,uint16 liquidationRewardBps,uint16 maxMidMarkBps,uint16 marketSlippageBps,uint16 poolCoverBps,bool opensPaused))',
])
const KEPT = new Set(['Filled', 'Liquidated', 'BadDebt', 'LiquidityAdded', 'LiquidityRemoved'])
const abs = (v) => (v < 0n ? -v : v)

/** One book log as a compact row, or null for events the flows do not use. Amounts stay in the contract's units. */
export function rowOf(log) {
  let d
  try {
    d = decodeEventLog({ abi: ABIS.book, data: log.data, topics: log.topics })
  } catch {
    return null
  }
  if (!KEPT.has(d.eventName)) return null
  const a = d.args
  const base = { event: d.eventName, block: BigInt(log.blockNumber), logIndex: Number(log.logIndex), tx: log.transactionHash }
  switch (d.eventName) {
    case 'Filled':
      return { ...base, trader: getAddress(a.trader), delta: a.sizeDelta, price: a.price, newSize: a.newSize, pnl: a.realizedPnl, fee: a.fee }
    case 'Liquidated':
      return { ...base, trader: getAddress(a.trader), liquidator: getAddress(a.liquidator), size: a.size, reward: a.reward }
    case 'BadDebt':
      return { ...base, trader: getAddress(a.trader), amount: a.amount }
    default:
      // LiquidityAdded / LiquidityRemoved: USDC with 6 decimals
      return { ...base, amount: a.amount * USDC_TO_WAD }
  }
}

/**
 * Block time from anchors ([block, unix seconds], in block order): interpolated between the anchors around it, and
 * one second a block past either end (the testnet makes exactly one block a second).
 */
export function timeAt(anchors, block) {
  if (!anchors.length) return null
  let lo = null
  let hi = null
  for (const a of anchors) {
    if (a[0] <= block) lo = a
    if (a[0] >= block && hi === null) hi = a
  }
  if (!lo) return hi[1] - Number(hi[0] - block)
  if (!hi) return lo[1] + Number(block - lo[0])
  if (hi[0] === lo[0]) return lo[1]
  return lo[1] + Math.round((Number(block - lo[0]) * (hi[1] - lo[1])) / Number(hi[0] - lo[0]))
}

/**
 * Rows (oldest first, each with `t`) into flow events. A fill opens when it grows the position. On a close the win
 * fee is the book's `winFeeBps` of a positive realised P&L and the rest of the fill's fee is the trade fee; an open's
 * fee is all trade fee. Fills in a liquidation's transaction for the liquidated trader belong to that liquidation.
 * The liquidation's own fee on order size is charged after the reward and no event carries it, so it is estimated as
 * closed value × `tradeFeeBps`, or zero when the same transaction booked bad debt (the margin is gone by then).
 */
export function deriveFlows(rows, rates) {
  const tradeBps = BigInt(rates?.tradeFeeBps ?? 0)
  const winBps = BigInt(rates?.winFeeBps ?? 0)
  const key = (r) => `${r.tx}:${r.trader}`
  const liqKeys = new Set(rows.filter((r) => r.event === 'Liquidated').map(key))
  const badByKey = new Map()
  for (const r of rows) if (r.event === 'BadDebt') badByKey.set(key(r), (badByKey.get(key(r)) ?? 0n) + r.amount)
  const fillsByKey = new Map()
  const out = []
  for (const r of rows) {
    if (r.event === 'Filled') {
      const before = r.newSize - r.delta
      const opening = abs(r.newSize) > abs(before)
      const notional = (abs(r.delta) * r.price) / WAD
      let winFee = 0n
      if (!opening && r.pnl > 0n) {
        winFee = (r.pnl * winBps) / BPS
        if (winFee > r.fee) winFee = r.fee
      }
      const liquidation = liqKeys.has(key(r))
      const f = { kind: 'fill', t: r.t, block: r.block, logIndex: r.logIndex, tx: r.tx, trader: r.trader, opening, liquidation, delta: r.delta, price: r.price, notional, pnl: r.pnl, fee: r.fee, winFee, tradeFee: r.fee - winFee, badDebt: badByKey.get(key(r)) ?? 0n }
      if (liquidation) {
        const list = fillsByKey.get(key(r)) ?? []
        list.push(f)
        fillsByKey.set(key(r), list)
      }
      out.push(f)
    } else if (r.event === 'Liquidated') {
      const fills = fillsByKey.get(key(r)) ?? []
      const value = fills.reduce((s, f) => s + f.notional, 0n)
      const closed = fills.reduce((s, f) => s + abs(f.delta), 0n)
      const badDebt = badByKey.get(key(r)) ?? 0n
      const estFee = badDebt > 0n ? 0n : (value * tradeBps) / BPS
      out.push({
        kind: 'liquidation',
        t: r.t,
        block: r.block,
        logIndex: r.logIndex,
        tx: r.tx,
        trader: r.trader,
        liquidator: r.liquidator,
        long: r.size > 0n,
        size: closed || abs(r.size),
        price: closed > 0n ? (value * WAD) / closed : null,
        value,
        pnl: fills.reduce((s, f) => s + f.pnl, 0n),
        fillFees: fills.reduce((s, f) => s + f.fee, 0n),
        winFee: fills.reduce((s, f) => s + f.winFee, 0n),
        estFee,
        reward: r.reward,
        badDebt,
      })
    } else if (r.event === 'BadDebt') {
      out.push({ kind: 'badDebt', t: r.t, block: r.block, amount: r.amount })
    } else {
      out.push({ kind: r.event === 'LiquidityAdded' ? 'lpAdd' : 'lpRemove', t: r.t, block: r.block, amount: r.amount })
    }
  }
  return out
}

const zero = () => ({ volume: 0n, fills: 0, opens: 0, closes: 0, tradeFees: 0n, winFees: 0n, liquidationFeesEstimated: 0n, liquidations: 0, liquidatedValue: 0n, badDebt: 0n, liquidatorRewards: 0n, lpAdded: 0n, lpRemoved: 0n })
function add(b, e) {
  if (e.kind === 'fill') {
    b.volume += e.notional
    b.fills++
    if (e.opening) b.opens++
    else if (!e.liquidation) b.closes++
    b.tradeFees += e.tradeFee
    b.winFees += e.winFee
  } else if (e.kind === 'liquidation') {
    b.liquidations++
    b.liquidatedValue += e.value
    b.liquidatorRewards += e.reward
    b.liquidationFeesEstimated += e.estFee
    b.tradeFees += e.estFee
  } else if (e.kind === 'badDebt') b.badDebt += e.amount
  else if (e.kind === 'lpAdd') b.lpAdded += e.amount
  else if (e.kind === 'lpRemove') b.lpRemoved += e.amount
}
const usd = (v) => dec(v, 6)
function show(b) {
  return {
    volume: usd(b.volume),
    fills: b.fills,
    opens: b.opens,
    closes: b.closes,
    tradeFees: usd(b.tradeFees),
    winFees: usd(b.winFees),
    liquidationFeesEstimated: usd(b.liquidationFeesEstimated),
    liquidations: b.liquidations,
    liquidatedValue: usd(b.liquidatedValue),
    badDebt: usd(b.badDebt),
    liquidatorRewards: usd(b.liquidatorRewards),
    lpAdded: usd(b.lpAdded),
    lpRemoved: usd(b.lpRemoved),
  }
}

/** Totals of derived events up to and including `block`, in the response's shape: the Ponder comparison in /labs/health */
export function totalsThrough(events, block) {
  const b = zero()
  for (const e of events) if (BigInt(e.block) <= BigInt(block)) add(b, e)
  return show(b)
}

/** The step rule pool history uses: 5-minute multiples, at most `max` buckets over the range. */
export function stepFor(fromSeconds, nowSeconds, max = MAX_RETURNED) {
  const width = Math.max(1, nowSeconds - fromSeconds)
  return Math.max(SAMPLE_SECONDS, Math.ceil(width / max / SAMPLE_SECONDS) * SAMPLE_SECONDS)
}

/**
 * Events into epoch-aligned buckets over the range, empty ones included, newest last, at most `max`. `startSeconds`
 * is when the book's history starts (the `all` range begins there). Totals cover the buckets returned.
 */
export function bucketize(events, range, nowSeconds, startSeconds, max = MAX_RETURNED) {
  const span = RANGES[range]
  const from = span === null ? Math.min(startSeconds ?? nowSeconds, nowSeconds) : nowSeconds - span
  const stepSeconds = stepFor(from, nowSeconds, max)
  const last = Math.floor(nowSeconds / stepSeconds) * stepSeconds
  let first = Math.floor(from / stepSeconds) * stepSeconds
  if ((last - first) / stepSeconds + 1 > max) first = last - (max - 1) * stepSeconds
  const sums = Array.from({ length: (last - first) / stepSeconds + 1 }, zero)
  const totals = zero()
  const inRange = []
  for (const e of events) {
    if (e.t === null || e.t < first || e.t > nowSeconds) continue
    add(sums[Math.floor((e.t - first) / stepSeconds)], e)
    add(totals, e)
    inRange.push(e)
  }
  return { stepSeconds, from: first, buckets: sums.map((b, i) => ({ t: first + i * stepSeconds, ...show(b) })), totals: show(totals), events: inRange }
}

/** The latest liquidations and closes in `events` (oldest first) as rows, newest first. */
export function recentRows(events, sim, n = RECENT) {
  const simulated = (a) => sim.has(a.toLowerCase())
  const liquidations = []
  const closes = []
  for (let i = events.length - 1; i >= 0 && (liquidations.length < n || closes.length < n); i--) {
    const e = events[i]
    if (e.kind === 'liquidation' && liquidations.length < n)
      liquidations.push({
        t: e.t,
        block: e.block.toString(),
        tx: e.tx,
        trader: e.trader,
        liquidator: e.liquidator,
        side: e.long ? 'long' : 'short',
        size: dec(e.size, 6),
        price: e.price === null ? null : dec(e.price, 2),
        realisedPnl: usd(e.pnl),
        fee: usd(e.fillFees + e.estFee),
        feeEstimated: true,
        badDebt: usd(e.badDebt),
        reward: usd(e.reward),
        simulated: simulated(e.trader),
      })
    else if (e.kind === 'fill' && !e.opening && !e.liquidation && closes.length < n)
      closes.push({
        t: e.t,
        block: e.block.toString(),
        tx: e.tx,
        trader: e.trader,
        // the side of the position that was closed: selling closes a long
        side: e.delta < 0n ? 'long' : 'short',
        size: dec(abs(e.delta), 6),
        price: dec(e.price, 2),
        realisedPnl: usd(e.pnl),
        fee: usd(e.fee),
        tradeFee: usd(e.tradeFee),
        winFee: usd(e.winFee),
        badDebt: usd(e.badDebt),
        reward: '0',
        simulated: simulated(e.trader),
      })
  }
  return { liquidations, closes }
}

const freshMarket = (book) => ({ rows: [], anchors: [], scannedThrough: null, rates: null, truncated: false, error: null, startT: null, events: null })

/**
 * The scanner. `sync()` reads up to SPANS_PER_SYNC log spans from where it stopped toward the head, both books in
 * one `eth_getLogs` per span, and refreshes the fee rates. An anchor timestamp is read at the start of each book
 * and at the end of every sync, and block times in between are interpolated.
 */
export function createPoolFlows({ books, client, spansPerSync = SPANS_PER_SYNC, span = MAX_LOG_SPAN, maxRows = MAX_ROWS, headLag = 5n, window = 0n, log = console }) {
  const markets = new Map(books.map((b) => [b.market, freshMarket(b)]))
  const byAddress = new Map(books.map((b) => [b.address.toLowerCase(), b]))
  const earliest = books.reduce((m, b) => (b.fromBlock < m ? b.fromBlock : m), books[0]?.fromBlock ?? 0n)
  /**
   * Where the scan starts, fixed at the first sync: the earliest book, or the start of the newest `window` blocks when
   * that is later (labs.mjs `scanWindow`; a pruned RPC refuses older blocks). Each book's series is then whole from
   * the later of its own start and this block: `truncated` with `completeFrom` there, as when the row cap bites.
   */
  let start = window > 0n ? null : earliest
  const from = (b) => (start !== null && start > b.fromBlock ? start : b.fromBlock)
  let cursor = null
  let head = null
  /** The block scans may read up to: `headLag` behind the head */
  let target = null
  let lastSyncAt = null
  let error = null
  let busy = false
  const anchorAt = async (block) => [block, Number((await client.getBlock({ blockNumber: block })).timestamp)]

  async function rates() {
    const calls = books.flatMap((b) => [
      { address: b.address, abi: RATES_ABI, functionName: 'tradeFeeBps' },
      { address: b.address, abi: RATES_ABI, functionName: 'params' },
    ])
    const out = await readMany(client, calls)
    books.forEach((b, i) => {
      const [fee, params] = [out[2 * i], out[2 * i + 1]]
      if (fee !== undefined && params !== undefined) markets.get(b.market).rates = { tradeFeeBps: Number(fee), winFeeBps: Number(params.winFeeBps) }
    })
  }

  /** One pass; resolves true when it succeeded. A failure keeps the cursor, so the same blocks are read again. */
  async function sync() {
    if (busy) return true
    busy = true
    try {
      const latest = await client.getBlockNumber({ cacheTime: 0 })
      head = latest - BigInt(headLag) > 0n ? latest - BigInt(headLag) : 0n
      // A node behind what was already read must not pull the target back
      target = cursor !== null && head < cursor ? cursor : head
      head = latest
      if (start === null) {
        const w = target > window ? target - window : 0n
        start = w > earliest ? w : earliest
        for (const b of books) if (start > b.fromBlock) markets.get(b.market).windowed = true
      }
      // The first anchor is where each book's series starts, never a block older than the scan (a pruned RPC refuses it)
      for (const b of books) {
        const m = markets.get(b.market)
        if (!m.anchors.length && from(b) <= head) m.anchors.push(await anchorAt(from(b)))
      }
      const begin = cursor === null ? start : cursor + 1n
      if (begin <= target) {
        let to = begin + BigInt(spansPerSync) * span - 1n
        if (to > target) to = target
        const anchor = await anchorAt(to)
        const fresh = new Map(books.map((b) => [b.market, []]))
        for (let s = begin; s <= to; s += span) {
          const e = s + span - 1n < to ? s + span - 1n : to
          const live = books.filter((b) => b.fromBlock <= e)
          if (!live.length) continue
          const logs = await client.getLogs({ address: live.map((b) => b.address), fromBlock: s, toBlock: e })
          for (const l of logs) {
            const b = byAddress.get(l.address.toLowerCase())
            if (!b || BigInt(l.blockNumber) < b.fromBlock) continue
            const r = rowOf(l)
            if (r) fresh.get(b.market).push(r)
          }
        }
        for (const b of books) {
          const m = markets.get(b.market)
          if (b.fromBlock <= to) m.anchors.push(anchor)
          const rows = fresh.get(b.market).sort((x, y) => (x.block === y.block ? x.logIndex - y.logIndex : x.block < y.block ? -1 : 1))
          for (const r of rows) r.t = timeAt(m.anchors, r.block)
          m.rows.push(...rows)
          if (m.rows.length > maxRows) {
            m.rows.splice(0, m.rows.length - maxRows)
            m.truncated = true
          }
          // Rows already carry their time and the next sync's rows all fall after the last anchor, so the book start
          // and the latest anchor are all that is kept
          if (m.anchors.length > 2) m.anchors = [m.anchors[0], m.anchors.at(-1)]
          m.startT = m.anchors[0]?.[1] ?? null
          m.scannedThrough = to
          m.events = null
        }
        cursor = to
      }
      await rates().catch((e) => log.error?.(`pool flows: fee rates unreadable: ${e?.shortMessage ?? e?.message}`))
      for (const m of markets.values()) m.events = null
      error = null
      lastSyncAt = Date.now()
      return true
    } catch (e) {
      // The message can carry the RPC URL, so only a fixed text is kept for the API
      error = 'Pool flows refresh failed; the last scanned block is kept'
      log.error?.(`pool flows: ${e?.shortMessage ?? e?.message}`)
      return false
    } finally {
      busy = false
    }
  }

  return {
    books,
    sync,
    caughtUp: () => cursor !== null && target !== null && cursor >= target,
    /** For /labs/health: the last successful sync and the last error */
    health: () => ({ lastSuccessAt: lastSyncAt, error, caughtUp: cursor !== null && target !== null && cursor >= target, scannedThrough: cursor === null ? null : cursor.toString() }),
    market(name) {
      const m = markets.get(name)
      if (!m) return null
      m.events ??= deriveFlows(m.rows, m.rates)
      return m
    },
    coverage(name) {
      const m = markets.get(name)
      const b = books.find((x) => x.market === name)
      return {
        fromBlock: b.fromBlock.toString(),
        startT: m.startT,
        scannedThrough: m.scannedThrough === null ? null : m.scannedThrough.toString(),
        scannedThroughT: m.scannedThrough === null ? null : timeAt(m.anchors, m.scannedThrough),
        head: head === null ? null : head.toString(),
        caughtUp: cursor !== null && target !== null && cursor >= target,
        rows: m.rows.length,
        // Every event since this time is in the series: the book's start (or the window's, when the scan began inside
        // the window), or the oldest row kept once the cap bites
        completeFrom: m.truncated ? (m.rows[0]?.t ?? null) : m.startT,
        truncated: m.truncated || m.windowed === true,
        windowed: m.windowed === true,
        // The first block this series holds every event from: the book's start, or the scan's when it began later
        scanFrom: (start !== null && start > b.fromBlock ? start : b.fromBlock).toString(),
        rates: m.rates,
        liquidationFeesEstimated: true,
        lastSyncAt,
        error,
      }
    },
  }
}

/** The simulated traders' wallet addresses, lower case, from the sim lane's summary (never keys). */
export function simWallets(summary) {
  return new Set((summary?.wallets ?? []).map((w) => String(w.address ?? '').toLowerCase()).filter(Boolean))
}

/** GET /labs/book/pool/flows?market=ETH|BTC&range=1d|7d|30d|all[&toBlock=] */
export function poolFlowsRoute(u, { flows, sim = new Set(), ok, coverage }, nowMs = Date.now()) {
  if (!flows) return { status: 404, body: { error: 'Pool flows are off' } }
  const market = (u.searchParams.get('market') ?? 'ETH').toUpperCase()
  const range = u.searchParams.get('range') ?? '7d'
  if (!Object.hasOwn(RANGES, range)) return { status: 400, body: { error: 'range must be 1d, 7d, 30d or all' } }
  const m = flows.market(market)
  if (!m) return { status: 400, body: { error: `market must be one of ${flows.books.map((b) => b.market).join(', ')}` } }
  const now = Math.floor(nowMs / 1000)
  // `toBlock` cuts the series at a block, as the Ponder lane's route does: the comparison in /labs/health asks both
  // for the same block
  const raw = u.searchParams.get('toBlock')
  if (raw !== null && !/^\d+$/.test(raw)) return { status: 400, body: { error: 'toBlock must be a block number' } }
  const toBlock = raw === null ? null : BigInt(raw)
  const series = toBlock === null ? m.events : m.events.filter((e) => BigInt(e.block) <= toBlock)
  const { stepSeconds, from, buckets, totals, events } = bucketize(series, range, now, m.startT)
  const cov = flows.coverage(market)
  const reached = toBlock !== null && cov.scannedThrough !== null && BigInt(cov.scannedThrough) > toBlock ? toBlock.toString() : cov.scannedThrough
  // While the scan has not reached the head (a first start, or catching up after downtime) the totals are partial:
  // said at the top level so no client can take them for the whole series. So are they when the series is not whole
  // over the range: `all` needs the book's whole history, and any other range needs the series whole from its first
  // bucket (a scan that began inside the window, or rows dropped at the cap)
  const whole = !cov.truncated || (range !== 'all' && cov.completeFrom !== null && cov.completeFrom <= from)
  const complete = cov.caughtUp && whole && (toBlock === null || (cov.scannedThrough !== null && BigInt(cov.scannedThrough) >= toBlock))
  return ok({ complete, reachedBlock: reached, reachedT: cov.scannedThroughT, coverage: { ...coverage, flows: cov }, market, range, stepSeconds, from, buckets, totals, recent: recentRows(events, sim) })
}

export function flowsFromEnv(env, labsConfig, client = null) {
  if (!labsConfig || !env.LABS_ADDRESSES || env.POOL_FLOWS === 'off') return null
  const books = historyBooks(JSON.parse(readFileSync(env.LABS_ADDRESSES, 'utf8')))
  if (!books.length) return null
  client ??= createPublicClient({ transport: http(labsConfig.rpc, { timeout: 12_000 }) })
  return { ...createPoolFlows({ books, client, headLag: labsConfig.headLag ?? 5n, window: labsConfig.scanWindow ?? 0n }), syncMs: Number(env.POOL_FLOWS_MS ?? 10_000) }
}
