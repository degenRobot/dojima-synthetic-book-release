import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOUR, MAX_RETURNED, createPoolHistory, dec, historyBooks, isPruned, mergePoints, pick, poolHistoryRoute, thin, toPoint } from './book/history.mjs'
import { labsStateRoute } from './labs-state.mjs'

const WAD = 10n ** 18n
// The current round hour: the routes read the real clock, so a fixed date fails once it is more than a range old
const NOW = Math.floor(Date.now() / 3_600_000) * 3600
const ETH = '0xb070893EC0a416AC72ddD77D226f9513B327B1f1'
const ledger = JSON.parse(readFileSync(new URL('../../deploy/testnet.json', import.meta.url), 'utf8'))
const pt = (t, block = t) => ({ t, block: String(block), poolValue: '1' })
const every = (from, to, step) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => pt(from + i * step))

test('points: decimals cut toward zero, share price free of deposits', () => {
  assert.equal(dec(5162_829_999n * 10n ** 12n, 2), '5162.82')
  assert.equal(dec(-12n * 10n ** 17n), '-1.2')
  assert.equal(dec(0n), '0')
  assert.equal(dec(undefined), null)
  const p = toPoint({ t: 1n, block: 9n, poolValue: 5000n * WAD, totals: [4000n * WAD, 0n, WAD / 10n, WAD, 9n * WAD / 10n], tradersPnl: -WAD, venueSize: WAD / 10n, mark: 1831_555n * 10n ** 15n })
  assert.deepEqual(p, { t: 1, block: '9', poolValue: '5000', sharePrice: '1.25', totalShares: '4000', tradersPnl: '-1', longOI: '1', shortOI: '0.9', netSize: '0.1', venueSize: '0.1', mark: '1831.55' })
  // An LP deposit doubles value and shares; the share price does not move
  assert.equal(toPoint({ t: 2n, block: 10n, poolValue: 10_000n * WAD, totals: [8000n * WAD, 0n, 0n, 0n, 0n] }).sharePrice, '1.25')
  assert.equal(toPoint({ t: 2n, block: 10n, poolValue: 0n, totals: [0n, 0n, 0n, 0n, 0n] }).sharePrice, null)
})

test('the ledger names both books and where their history starts', () => {
  assert.deepEqual(
    historyBooks(ledger).map((b) => [b.market, b.address, b.fromBlock]),
    [
      ['ETH', ETH, 59_494_968n],
      ['BTC', '0x4CebD759CE967967Ca922eA63B6FB96d8fa4B8fb', 59_561_429n],
    ],
  )
})

test('thinning keeps 5-minute points for 7 days and the last point of each hour before that', () => {
  const points = every(NOW - 9 * 24 * HOUR, NOW, 300)
  const out = thin(points, NOW)
  const cutoff = NOW - 7 * 24 * HOUR
  const recent = out.filter((p) => p.t >= cutoff)
  const old = out.filter((p) => p.t < cutoff)
  assert.equal(recent.length, points.filter((p) => p.t >= cutoff).length)
  assert.equal(old.length, 48) // two days of hours
  for (const p of old) assert.equal(p.t % HOUR, HOUR - 300) // the hour's last 5-minute point
  // Thinning twice changes nothing, and the cap drops the oldest
  assert.deepEqual(thin(out, NOW), out)
  assert.deepEqual(thin(out, NOW, undefined, 10), out.slice(-10))
})

test('merging keeps block order and one point per block', () => {
  const out = mergePoints([pt(10), pt(30)], [pt(20), { ...pt(30), poolValue: '2' }])
  assert.deepEqual(out.map((p) => [p.block, p.poolValue]), [['10', '1'], ['20', '1'], ['30', '2']])
})

test('range filter and downsampling: at most 500 points, buckets on a 5-minute grid', () => {
  const points = [...every(NOW - 40 * 24 * HOUR, NOW - 7 * 24 * HOUR - HOUR, HOUR), ...every(NOW - 7 * 24 * HOUR, NOW, 300)]
  const day = pick(points, '1d', NOW)
  assert.equal(day.stepSeconds, 300)
  assert.equal(day.points.length, 289) // every 5-minute point of the last day, both ends included
  assert.ok(day.points.every((p) => p.t >= NOW - 24 * HOUR))
  const week = pick(points, '7d', NOW)
  assert.equal(week.stepSeconds, 1500)
  assert.ok(week.points.length <= MAX_RETURNED && week.points.length > 400)
  const month = pick(points, '30d', NOW)
  assert.equal(month.stepSeconds, 5400)
  assert.ok(month.points.every((p) => p.t >= NOW - 30 * 24 * HOUR))
  assert.ok(month.points.length <= MAX_RETURNED)
  const all = pick(points, 'all', NOW)
  assert.ok(all.points[0].t < NOW - 39 * 24 * HOUR)
  assert.ok(all.points.length <= MAX_RETURNED)
  // The newest point is always returned, and the same request gives the same answer
  for (const r of [day, week, month, all]) assert.equal(r.points.at(-1).t, NOW)
  assert.deepEqual(pick(points, '7d', NOW), week)
  assert.deepEqual(pick([], '7d', NOW), { stepSeconds: 1500, points: [] })
})

/**
 * A chain that answers the history multicall: block timestamps one second per block, pool views that change with
 * the block, and "state at block #N is pruned" below `prunedBelow`.
 */
function fakeChain({ head = 1_000_000n, prunedBelow = 0n, failAt = new Set(), nowSeconds = NOW } = {}) {
  const reads = []
  return {
    reads,
    client: {
      getBlockNumber: async () => head,
      multicall: async ({ contracts, blockNumber }) => {
        reads.push(blockNumber)
        if (failAt.has(blockNumber)) {
          failAt.delete(blockNumber)
          throw Object.assign(Error('HTTP request failed'), { details: 'HTTP error 503' })
        }
        if (blockNumber < prunedBelow) throw Object.assign(Error('RPC Request failed.'), { details: `state at block #${blockNumber} is pruned` })
        const t = nowSeconds - Number(head - blockNumber)
        const table = { poolValue: 1000n * WAD + blockNumber, totals: [1000n * WAD, 0n, 0n, 0n, 0n], tradersPnl: 0n, venueSize: 0n, markPrice: 1800n * WAD, getCurrentBlockTimestamp: BigInt(t) }
        return contracts.map((c) => ({ status: 'success', result: table[c.functionName] }))
      },
    },
  }
}

const quiet = { log: () => {}, error: () => {} }

test('backfill: hourly points back from the first sample, stopping cleanly at a pruned block, resuming after a restart', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'pool-history-')), 'h.json')
  // Start blocks sit on the 300-block grid through the head, so samples land on the head as before
  const books = [{ market: 'ETH', address: ETH, fromBlock: 900_100n }]
  const chain = fakeChain({ prunedBelow: 985_000n, failAt: new Set([996_400n]) })
  const h = createPoolHistory({ books, client: chain.client, file, now: () => NOW * 1000, log: quiet, saveEvery: 1 })
  await h.backfillStep() // nothing yet: the first sample fixes where the backfill starts
  assert.equal(chain.reads.length, 0)
  await h.sample()
  assert.equal(h.market('ETH').backfill.cursor, '996400')
  await h.backfillStep() // a 503 at 996,400 is retried, not taken as the end
  assert.equal(h.market('ETH').backfill.done, false)
  assert.equal(h.market('ETH').backfill.cursor, '996400')
  await h.backfillStep()
  await h.backfillStep()
  // Restart from the file: the points and the cursor come back
  const again = createPoolHistory({ books, client: chain.client, file, now: () => NOW * 1000, log: quiet })
  assert.equal(again.market('ETH').points.length, 3)
  assert.equal(again.market('ETH').backfill.cursor, '989200')
  while (!again.backfillDone()) await again.backfillStep()
  const m = again.market('ETH')
  assert.deepEqual(m.backfill, { cursor: '982000', until: '1000000', done: true, stoppedAt: '985600', reason: 'pruned' })
  assert.deepEqual(m.points.map((p) => p.block), ['985600', '989200', '992800', '996400', '1000000'])
  assert.deepEqual(m.points.map((p) => p.t), [NOW - 14_400, NOW - 10_800, NOW - 7200, NOW - 3600, NOW])
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).markets.ETH.state.backfill.reason, 'pruned')
})

test('backfill stops at the book start when the RPC holds everything', async () => {
  const chain = fakeChain()
  const h = createPoolHistory({ books: [{ market: 'ETH', address: ETH, fromBlock: 990_100n }], client: chain.client, now: () => NOW * 1000, log: quiet })
  await h.sample()
  for (let i = 0; i < 10 && !h.backfillDone(); i++) await h.backfillStep()
  assert.equal(h.backfillDone(), true)
  assert.equal(h.market('ETH').backfill.reason, 'start')
  // head, head − 1 h, head − 2 h, then the start block itself in place of head − 3 h
  assert.deepEqual(h.market('ETH').points.map((p) => p.block), ['990100', '992800', '996400', '1000000'])
})

test('pruned errors are told apart from transient ones', () => {
  assert.equal(isPruned({ shortMessage: 'RPC Request failed.', cause: { details: 'state at block #30000001 is pruned' } }), true)
  assert.equal(isPruned(Error('missing trie node abc')), true)
  assert.equal(isPruned({ details: 'HTTP error 503' }), false)
})

test('GET /labs/book/pool/history goes through the labs state route, checks its query and returns now', async () => {
  // The route reads the clock, so this chain's blocks end now
  const chain = fakeChain({ nowSeconds: Math.floor(Date.now() / 1000) })
  const h = createPoolHistory({ books: [{ market: 'ETH', address: ETH, fromBlock: 990_000n }], client: chain.client, log: quiet })
  await h.sample()
  const reader = { poolNow: async (m) => (m === 'ETH' ? { t: NOW, unsettled: '0', mirrorGap: '0', venueEquity: '5000' } : null) }
  const c = {}
  const s = { scannedThrough: 1, head: 1, backfilled: true, lastScanAt: 1, error: null, items: [] }
  const get = (q) => labsStateRoute(new URL(`http://x/labs/book/pool/history${q}`), c, s, reader, h)
  const r = await get('?market=eth&range=1d')
  assert.equal(r.status, 200)
  assert.equal(r.body.market, 'ETH')
  assert.equal(r.body.stepSeconds, 300)
  assert.equal(r.body.points.length, 1)
  assert.equal(r.body.now.venueEquity, '5000')
  assert.equal(r.body.coverage.history.points, 1)
  assert.equal(r.body.coverage.backfilled, true)
  assert.equal((await get('?range=2d')).status, 400)
  assert.equal((await get('?market=SOL')).status, 400)
  // A failed live read leaves the history answer intact
  const broken = await poolHistoryRoute(new URL('http://x/?range=all'), { history: h, poolNow: async () => Promise.reject(Error('rpc')), ok: (b) => ({ status: 200, body: b }), coverage: {} }, NOW * 1000)
  assert.equal(broken.body.now, null)
  assert.equal((await poolHistoryRoute(new URL('http://x/'), { history: null })).status, 404)
})

test('/labs/book/sim covers both books and refuses a market rather than ignoring it', async () => {
  const s = { scannedThrough: 1, head: 1, backfilled: true, lastScanAt: 1, error: null, items: [] }
  const r = await labsStateRoute(new URL('http://x/labs/book/sim?market=SOL'), {}, s, {}, { books: [] })
  assert.equal(r.status, 400)
  assert.match(r.body.error, /takes no market/)
  assert.equal((await labsStateRoute(new URL('http://x/labs/book/sim'), {}, s, {}, { books: [] })).status, 200)
})
