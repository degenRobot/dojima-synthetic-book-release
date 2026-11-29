// History of each synthetic book's pool: value, share price, traders' open P&L and exposure, one point every 5
// minutes, kept in memory and in a file on the volume. Served at /labs/book/pool/history. Read-only: every chain call
// is an eth_call pinned to a block.
//
// Retention: 5-minute points for the last 7 days; older points are thinned to the last one in each UTC hour. On first
// start the sampler backfills hourly points from the newest block back to the book's start, one call at a time, and
// stops cleanly at the first block the RPC no longer holds state for (live testnet answers "state at block #N is
// pruned" for blocks about 2.6 million behind the head, about 30 days, checked 15 Nov 2026). The backfill cursor is
// saved with the points, so a restart resumes where it stopped.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createPublicClient, formatUnits, getAddress, http, isAddress, parseAbi } from 'viem'
import { QUEUE_BOOK_START_BLOCK } from '@dojima/book-sdk'
import { MULTICALL3, STATE_ABIS, readBook, readBookSuite, readMany } from '@dojima/book-sdk/state'

export const SAMPLE_SECONDS = 300
export const HOUR = 3600
export const FINE_FOR_SECONDS = 7 * 24 * HOUR
export const MAX_POINTS = 20_000
export const MAX_RETURNED = 500
/** Most points one gap fill reads; a longer gap is filled at a wider spacing so an outage cannot flood the RPC */
export const GAP_MAX_POINTS = 288
export const RANGES = { '1d': 24 * HOUR, '7d': 7 * 24 * HOUR, '30d': 30 * 24 * HOUR, all: null }
const WAD = 10n ** 18n
const MULTICALL_ABI = parseAbi(['function getCurrentBlockTimestamp() view returns (uint256)'])

/** The books to sample, from the testnet ledger: the ETH book from the queue upgrade, the BTC book from its deploy. */
export function historyBooks(ledger) {
  const out = []
  const eth = ledger.proxies?.syntheticBook
  if (typeof eth === 'string' && isAddress(eth)) out.push({ market: 'ETH', address: getAddress(eth), fromBlock: BigInt(ledger.syntheticBook?.queueUpgradeBlock ?? QUEUE_BOOK_START_BLOCK) })
  const btc = ledger.syntheticBookBtc?.proxy
  if (typeof btc === 'string' && isAddress(btc) && ledger.syntheticBookBtc?.proxyDeployBlock)
    out.push({ market: 'BTC', address: getAddress(btc), fromBlock: BigInt(ledger.syntheticBookBtc.proxyDeployBlock) })
  return out
}

/** A WAD amount as a decimal string cut (toward zero) to `places` decimals. */
export function dec(x, places = 6) {
  if (x === null || x === undefined) return null
  const s = formatUnits(x, 18)
  const [whole, frac = ''] = s.split('.')
  const cut = frac.slice(0, places).replace(/0+$/, '')
  return cut ? `${whole}.${cut}` : whole === '-0' ? '0' : whole
}

/** Turns the raw views into a stored point. Sizes are in the market's asset (ETH or BTC), money in USDC. */
export function toPoint({ t, block, poolValue, totals, tradersPnl, venueSize, mark }) {
  const [totalShares, , netSize, longOI, shortOI] = totals ?? []
  return {
    t: Number(t),
    block: block.toString(),
    poolValue: dec(poolValue, 6),
    sharePrice: poolValue !== undefined && poolValue !== null && totalShares ? dec((poolValue * WAD) / totalShares, 6) : null,
    totalShares: dec(totalShares, 6),
    tradersPnl: dec(tradersPnl, 6),
    longOI: dec(longOI, 6),
    shortOI: dec(shortOI, 6),
    netSize: dec(netSize, 6),
    venueSize: dec(venueSize, 6),
    mark: dec(mark, 2),
  }
}

/** One point for `book` at `block`, in one multicall that also returns the block's timestamp. */
export async function readPoint(client, book, block) {
  const b = { address: book, abi: STATE_ABIS.book }
  const [t, poolValue, totals, tradersPnl, venueSize, mark] = await readMany(
    client,
    [
      { address: MULTICALL3, abi: MULTICALL_ABI, functionName: 'getCurrentBlockTimestamp' },
      ...['poolValue', 'totals', 'tradersPnl', 'venueSize', 'markPrice'].map((functionName) => ({ ...b, functionName })),
    ],
    block,
  )
  if (t === undefined) throw Error(`no block timestamp at ${block}`)
  // Before the book existed every view fails; that is not a point
  if (totals === undefined) return null
  return toPoint({ t, block, poolValue, totals, tradersPnl, venueSize, mark })
}

/** The RPC no longer holds state this old. Anything else (a timeout, a 503) is worth retrying. */
export const isPruned = (error) => {
  for (let e = error, depth = 0; e && depth < 8; e = e.cause, depth++)
    if (/pruned|missing trie node|historical state .* (is )?not available|state (is )?not available/i.test(`${e.shortMessage ?? ''} ${e.details ?? ''} ${e.message ?? ''}`)) return true
  return false
}

/** Adds points, keeps them in block order, one per block. */
export function mergePoints(points, add) {
  const byBlock = new Map(points.map((p) => [p.block, p]))
  for (const p of add) byBlock.set(p.block, p)
  return [...byBlock.values()].sort((a, b) => (BigInt(a.block) < BigInt(b.block) ? -1 : 1))
}

/**
 * Points newer than `FINE_FOR_SECONDS` stay as they are; older ones keep the last point of each UTC hour. The list
 * never grows past `MAX_POINTS` (the oldest go first). `points` is in time order.
 */
export function thin(points, nowSeconds, fineFor = FINE_FOR_SECONDS, max = MAX_POINTS) {
  const cutoff = nowSeconds - fineFor
  const out = []
  for (let i = 0; i < points.length; i++) {
    const p = points[i]
    const next = points[i + 1]
    if (p.t >= cutoff || !next || Math.floor(next.t / HOUR) !== Math.floor(p.t / HOUR) || next.t >= cutoff) out.push(p)
  }
  return out.length > max ? out.slice(out.length - max) : out
}

/**
 * The points in `range` up to `nowSeconds`, at most `max` of them: the span is cut into buckets of `stepSeconds` (a
 * multiple of 5 minutes, at least 5 minutes, wide enough that the span holds at most `max`) aligned to the epoch, and
 * the last point in each bucket is kept. Buckets line up across calls, so the same request returns the same points
 * until a new one lands.
 */
export function pick(points, range, nowSeconds, max = MAX_RETURNED) {
  const span = RANGES[range]
  const from = span === null ? (points[0]?.t ?? nowSeconds) : nowSeconds - span
  const inRange = points.filter((p) => p.t >= from && p.t <= nowSeconds)
  const width = Math.max(1, nowSeconds - from)
  const stepSeconds = Math.max(SAMPLE_SECONDS, Math.ceil(width / max / SAMPLE_SECONDS) * SAMPLE_SECONDS)
  const out = []
  for (let i = 0; i < inRange.length; i++) {
    const next = inRange[i + 1]
    if (!next || Math.floor(next.t / stepSeconds) !== Math.floor(inRange[i].t / stepSeconds)) out.push(inRange[i])
  }
  return { stepSeconds, points: out.length > max ? out.slice(out.length - max) : out }
}

const freshMarket = () => ({ points: [], backfill: { cursor: null, until: null, done: false, stoppedAt: null, reason: null }, gaps: [], lastSampleAt: null, error: null })

/**
 * The gap fill for a sample at `head` whose previous point is at `prevBlock`, or null when they are no more than two
 * sample spacings apart. It covers the blocks strictly between them at `sampleBlocks` spacing, or wider so that it
 * reads at most `maxPoints`.
 */
export function gapFill(prevBlock, head, sampleBlocks = BigInt(SAMPLE_SECONDS), maxPoints = GAP_MAX_POINTS, fromBlock = null) {
  const prev = BigInt(prevBlock)
  const span = BigInt(head) - prev
  if (span <= 2n * sampleBlocks) return null
  const wanted = (span + BigInt(maxPoints)) / BigInt(maxPoints + 1)
  // A whole number of spacings, so the gap's points stay on the sampling grid
  const step = wanted > sampleBlocks ? ((wanted + sampleBlocks - 1n) / sampleBlocks) * sampleBlocks : sampleBlocks
  // With the book's start block, the first point is the next grid block after `prev`, even when `prev` is off the grid
  // (a point stored before samples moved to the grid): the gap's points then have twins in the Ponder lane
  const first = fromBlock === null || prev < BigInt(fromBlock) ? prev + step : onGrid(prev, fromBlock, sampleBlocks) + sampleBlocks
  return { cursor: first.toString(), until: BigInt(head).toString(), step: step.toString() }
}

/**
 * The sampling grid of a book: its start block plus whole multiples of `spacing` (300 blocks, 5 minutes). The Ponder
 * lane samples the same grid, from the same start blocks. Returns the latest grid block at or before `block`.
 */
export function onGrid(block, fromBlock, spacing = BigInt(SAMPLE_SECONDS)) {
  const b = BigInt(block)
  const from = BigInt(fromBlock)
  return b <= from ? b : from + ((b - from) / BigInt(spacing)) * BigInt(spacing)
}

/**
 * The sampler for every book. `client` is a viem public client; `file` (optional) is where points and the backfill
 * cursor are kept between restarts. Call `sample()` every 5 minutes and `backfillStep()` about once a second until
 * `backfillDone()`; both are safe to call while another is running (they skip).
 */
export function createPoolHistory({ books, client, file = '', now = () => Date.now(), hourBlocks = 3600n, sampleBlocks = BigInt(SAMPLE_SECONDS), gapMaxPoints = GAP_MAX_POINTS, saveEvery = 24, log = console }) {
  const markets = Object.fromEntries(books.map((b) => [b.market, freshMarket()]))
  if (file) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      for (const b of books) if (saved?.markets?.[b.market]?.address === b.address) Object.assign(markets[b.market], saved.markets[b.market].state)
    } catch {
      // first start, or an unreadable file: begin again
    }
  }
  let dirty = 0
  const save = () => {
    if (!file) return
    const body = { version: 1, markets: Object.fromEntries(books.map((b) => [b.market, { address: b.address, state: markets[b.market] }])) }
    writeFileSync(`${file}.tmp`, JSON.stringify(body))
    renameSync(`${file}.tmp`, file)
    dirty = 0
  }
  const store = (m, add) => {
    m.points = thin(mergePoints(m.points, add), Math.floor(now() / 1000))
  }
  let sampling = false
  let backfilling = false
  let turn = 0

  return {
    books,
    market: (market) => markets[market] ?? null,
    backfillDone: () => books.every((b) => markets[b.market].backfill.done && !markets[b.market].gaps?.length),
    /** For /labs/health */
    health: (market) => {
      const m = markets[market]
      return m && { lastSuccessAt: m.lastSampleAt, error: m.error, backfillDone: m.backfill.done, gaps: m.gaps?.length ?? 0 }
    },

    /**
     * One point per book at the current head; resolves false when no book could be read. The first sample also fixes
     * where the backfill starts, and a sample more than two spacings after the previous point (a restart after
     * downtime, or failed samples) queues a gap fill for `backfillStep`.
     */
    async sample() {
      if (sampling) return true
      sampling = true
      try {
        let head
        try {
          head = await client.getBlockNumber({ cacheTime: 0 })
        } catch {
          for (const b of books) markets[b.market].error = 'Sample failed; retrying with back-off'
          log.error?.('pool history: head read failed')
          return false
        }
        let any = false
        for (const b of books) {
          const m = markets[b.market]
          m.gaps ??= []
          try {
            // The latest grid block, not the head itself: the same blocks the Ponder lane samples, so the two
            // histories can be compared point for point. A grid block already stored is not read again
            const at = onGrid(head, b.fromBlock, sampleBlocks)
            const prev = m.points.at(-1)
            const p = prev?.block === at.toString() ? null : await readPoint(client, b.address, at)
            if (p && prev) {
              const gap = gapFill(prev.block, at, sampleBlocks, gapMaxPoints, b.fromBlock)
              if (gap) {
                m.gaps.push(gap)
                log.log?.(`pool history ${b.market}: ${Number(at - BigInt(prev.block))} blocks since the last point; filling every ${gap.step} blocks`)
              }
            }
            if (p) store(m, [p])
            if (m.backfill.until === null) {
              m.backfill.until = at.toString()
              m.backfill.cursor = (at - hourBlocks).toString()
            }
            m.lastSampleAt = now()
            m.error = null
            any = true
          } catch (e) {
            m.error = 'Sample failed; retrying with back-off'
            log.error?.(`pool history ${b.market}: sample failed: ${e?.shortMessage ?? e?.message}`)
          }
        }
        save()
        return any
      } finally {
        sampling = false
      }
    },

    /**
     * One hourly point for one book (books take turns), going back from the first sample's block toward the book's
     * start. A pruned block ends that book's backfill; any other error leaves the cursor for the next step.
     */
    async backfillStep() {
      if (backfilling) return true
      // Gaps first: they are the recent past, which the charts show
      const gapped = books.find((b) => markets[b.market].gaps?.length)
      if (gapped) {
        backfilling = true
        const m = markets[gapped.market]
        const g = m.gaps[0]
        const at = BigInt(g.cursor)
        try {
          if (at >= BigInt(g.until)) {
            m.gaps.shift()
            save()
            return true
          }
          const p = await readPoint(client, gapped.address, at)
          if (p) store(m, [p])
          g.cursor = (at + BigInt(g.step)).toString()
          if (BigInt(g.cursor) >= BigInt(g.until)) m.gaps.shift()
          if (++dirty >= saveEvery || !m.gaps.length) save()
          return true
        } catch (e) {
          if (isPruned(e)) {
            m.gaps.shift()
            save()
            return true
          }
          log.error?.(`pool history ${gapped.market}: gap read at ${at} failed; retrying`)
          return false
        } finally {
          backfilling = false
        }
      }
      const open = books.filter((b) => !markets[b.market].backfill.done && markets[b.market].backfill.cursor !== null)
      if (!open.length) return true
      backfilling = true
      const b = open[turn++ % open.length]
      const m = markets[b.market]
      const cursor = BigInt(m.backfill.cursor)
      // The last step reads the book's start block itself, so the chart begins where the book does
      const at = cursor < b.fromBlock ? b.fromBlock : cursor
      try {
        if (cursor + hourBlocks <= b.fromBlock) {
          Object.assign(m.backfill, { done: true, stoppedAt: b.fromBlock.toString(), reason: 'start' })
          save()
          return true
        }
        const p = await readPoint(client, b.address, at)
        if (p) store(m, [p])
        m.backfill.cursor = (cursor - hourBlocks).toString()
        if (!p || at === b.fromBlock) Object.assign(m.backfill, { done: true, stoppedAt: at.toString(), reason: 'start' })
        if (++dirty >= saveEvery || m.backfill.done) save()
        return true
      } catch (e) {
        if (isPruned(e)) {
          Object.assign(m.backfill, { done: true, stoppedAt: (cursor + hourBlocks).toString(), reason: 'pruned' })
          log.log?.(`pool history ${b.market}: the RPC holds no state at block ${at}; backfill stops at ${cursor + hourBlocks}`)
          save()
          return true
        }
        log.error?.(`pool history ${b.market}: backfill read at ${at} failed; retrying`)
        return false
      } finally {
        backfilling = false
      }
    },
  }
}

/** The book now, at the head: a point's fields plus the queue's unsettled fills, the mirror gap and RISEx equity. */
export function createPoolNow(books, client, cached, ttlMs = 2000) {
  return async (market) => {
    const b = books.find((x) => x.market === market)
    if (!b) return null
    return cached(`poolNow:${market}`, ttlMs, async () => {
      const suite = await cached(`poolSuite:${market}`, 60_000, () => readBookSuite(client, b.address))
      const head = await client.getBlockNumber({ cacheTime: 0 })
      const [book, t] = await Promise.all([
        readBook(client, suite, head),
        client.readContract({ address: MULTICALL3, abi: MULTICALL_ABI, functionName: 'getCurrentBlockTimestamp', blockNumber: head }),
      ])
      const point = toPoint({ t, block: head, poolValue: book.poolValue, totals: [book.totalShares, book.totalCollateral, book.netSize, book.longOI, book.shortOI], tradersPnl: book.tradersPnl, venueSize: book.venueSize, mark: book.mark })
      return {
        ...point,
        // Signed like netSize: what RISEx has filled on the resting order that the book has not settled yet
        unsettled: dec(BigInt(book.queue.side) * book.queue.unsettled, 6),
        mirrorGap: dec(book.mirrorGap, 6),
        venueEquity: dec(book.venueEquity, 6),
      }
    })
  }
}

/** GET /labs/book/pool/history?market=ETH|BTC&range=1d|7d|30d|all */
export async function poolHistoryRoute(u, { history, poolNow, ok, coverage }, nowMs = Date.now()) {
  if (!history) return { status: 404, body: { error: 'Pool history is off' } }
  const market = (u.searchParams.get('market') ?? 'ETH').toUpperCase()
  const range = u.searchParams.get('range') ?? '7d'
  if (!Object.hasOwn(RANGES, range)) return { status: 400, body: { error: 'range must be 1d, 7d, 30d or all' } }
  const m = history.market(market)
  if (!m) return { status: 400, body: { error: `market must be one of ${history.books.map((b) => b.market).join(', ')}` } }
  const { stepSeconds, points } = pick(m.points, range, Math.floor(nowMs / 1000))
  const now = await poolNow(market).catch(() => null)
  return ok({
    coverage: {
      ...coverage,
      history: {
        points: m.points.length,
        oldest: m.points[0] ? { t: m.points[0].t, block: m.points[0].block } : null,
        newest: m.points.at(-1) ? { t: m.points.at(-1).t, block: m.points.at(-1).block } : null,
        lastSampleAt: m.lastSampleAt,
        error: m.error,
        backfill: { done: m.backfill.done, cursor: m.backfill.cursor, stoppedAt: m.backfill.stoppedAt, reason: m.backfill.reason },
      },
    },
    market,
    stepSeconds,
    points,
    now,
  })
}

/**
 * The sampler from the environment, or null when testnet activity is off or POOL_HISTORY=off. POOL_HISTORY_FILE keeps
 * the points between restarts (on Fly: /data/pool-history.json); without it they live in memory and the backfill
 * runs again after a restart.
 */
export function historyFromEnv(env, labsConfig, client = null) {
  if (!labsConfig || !env.LABS_ADDRESSES || env.POOL_HISTORY === 'off') return null
  const books = historyBooks(JSON.parse(readFileSync(env.LABS_ADDRESSES, 'utf8')))
  if (!books.length) return null
  client ??= createPublicClient({ transport: http(labsConfig.rpc, { timeout: 12_000 }) })
  const h = createPoolHistory({ books, client, file: env.POOL_HISTORY_FILE || '' })
  return { ...h, sampleMs: Number(env.POOL_HISTORY_SAMPLE_MS ?? SAMPLE_SECONDS * 1000), backfillMs: Number(env.POOL_HISTORY_BACKFILL_MS ?? 1000) }
}
