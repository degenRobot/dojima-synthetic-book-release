import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeAbiParameters, encodeEventTopics, getAddress } from 'viem'
import { ABIS } from '@dojima/book-sdk'
import { bucketize, createPoolFlows, deriveFlows, poolFlowsRoute, recentRows, rowOf, simWallets, stepFor, timeAt, totalsThrough } from './book/flows.mjs'
import { labsStateRoute } from './labs-state.mjs'

const WAD = 10n ** 18n
// The current round hour: the routes read the real clock, so a fixed date fails once it is more than a range old
const NOW = Math.floor(Date.now() / 3_600_000) * 3600
const ETH = '0xb070893EC0a416AC72ddD77D226f9513B327B1f1'
const BTC = '0x4CebD759CE967967Ca922eA63B6FB96d8fa4B8fb'
const A = getAddress('0x00000000000000000000000000000000000000aa')
const B = getAddress('0x00000000000000000000000000000000000000bb')
const L = getAddress('0x000000000000000000000000000000000000000c')
const rates = { tradeFeeBps: 5, winFeeBps: 1000 }
const usd = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n
const size = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n

/** A book log as the RPC returns it */
function bookLog(address, eventName, args, block, logIndex = 0, tx = `0x${block.toString(16).padStart(64, '0')}`) {
  const ev = ABIS.book.find((x) => x.type === 'event' && x.name === eventName)
  const topics = encodeEventTopics({ abi: ABIS.book, eventName, args })
  const plain = ev.inputs.filter((i) => !i.indexed)
  const data = encodeAbiParameters(plain, plain.map((i) => args[i.name]))
  return { address, topics, data, blockNumber: BigInt(block), logIndex, transactionHash: tx }
}
const fill = (trader, delta, price, newSize, pnl, fee) => ({ trader, sizeDelta: delta, price, newSize, realizedPnl: pnl, fee, source: 0 })

test('rows: each kept book event decodes, LP amounts move to 1e18, other events are dropped', () => {
  const f = rowOf(bookLog(ETH, 'Filled', fill(A, size(0.2), 1800n * WAD, size(0.2), 0n, usd(0.18)), 10, 3))
  assert.deepEqual({ ...f }, { event: 'Filled', block: 10n, logIndex: 3, tx: f.tx, trader: A, delta: size(0.2), price: 1800n * WAD, newSize: size(0.2), pnl: 0n, fee: usd(0.18) })
  assert.equal(rowOf(bookLog(ETH, 'LiquidityAdded', { lp: A, amount: 2_500_000_000n, shares: 1n }, 11)).amount, 2500n * WAD)
  assert.equal(rowOf(bookLog(ETH, 'Liquidated', { trader: A, liquidator: L, size: size(0.5), equity: 0n, reward: usd(0.4) }, 12)).liquidator, L)
  assert.equal(rowOf(bookLog(ETH, 'Queued', { trader: A, size: size(0.1) }, 13)), null)
})

test('block times interpolate between anchors and run at one a second past the ends', () => {
  const anchors = [[100n, 1000], [200n, 1110]]
  assert.equal(timeAt(anchors, 150n), 1055)
  assert.equal(timeAt(anchors, 100n), 1000)
  assert.equal(timeAt(anchors, 90n), 990)
  assert.equal(timeAt(anchors, 210n), 1120)
  assert.equal(timeAt([], 5n), null)
})

/** Rows for one trader's day: an open, a profitable close, a second open and its liquidation with bad debt, LP moves */
function day() {
  const rows = [
    { event: 'LiquidityAdded', block: 1n, logIndex: 0, tx: '0x1', amount: 1000n * WAD, t: NOW - 3000 },
    { event: 'Filled', block: 2n, logIndex: 0, tx: '0x2', trader: A, delta: size(1), price: 2000n * WAD, newSize: size(1), pnl: 0n, fee: usd(1), t: NOW - 2000 },
    // closing 1 ETH at 2,100: P&L 100, win fee 10, trade fee 1.05
    { event: 'Filled', block: 3n, logIndex: 0, tx: '0x3', trader: A, delta: -size(1), price: 2100n * WAD, newSize: 0n, pnl: usd(100), fee: usd(11.05), t: NOW - 1000 },
    { event: 'Filled', block: 4n, logIndex: 0, tx: '0x4', trader: B, delta: -size(2), price: 2000n * WAD, newSize: -size(2), pnl: 0n, fee: usd(2), t: NOW - 900 },
    // B is liquidated: the closing fill, bad debt, then the Liquidated event, all in one transaction
    { event: 'Filled', block: 5n, logIndex: 0, tx: '0x5', trader: B, delta: size(2), price: 2200n * WAD, newSize: 0n, pnl: -usd(400), fee: 0n, t: NOW - 600 },
    { event: 'BadDebt', block: 5n, logIndex: 1, tx: '0x5', trader: B, amount: usd(150), t: NOW - 600 },
    { event: 'Liquidated', block: 5n, logIndex: 2, tx: '0x5', trader: B, liquidator: L, size: -size(2), reward: 0n, t: NOW - 600 },
    // a liquidation without bad debt: its fee on order size is estimated
    { event: 'Filled', block: 6n, logIndex: 0, tx: '0x6', trader: A, delta: size(0.5), price: 2000n * WAD, newSize: size(0.5), pnl: 0n, fee: usd(0.5), t: NOW - 500 },
    { event: 'Filled', block: 7n, logIndex: 0, tx: '0x7', trader: A, delta: -size(0.5), price: 1990n * WAD, newSize: 0n, pnl: -usd(5), fee: 0n, t: NOW - 100 },
    { event: 'Liquidated', block: 7n, logIndex: 1, tx: '0x7', trader: A, liquidator: L, size: size(0.5), reward: usd(4.975), t: NOW - 100 },
    { event: 'LiquidityRemoved', block: 8n, logIndex: 0, tx: '0x8', amount: 40n * WAD, t: NOW - 50 },
  ]
  return rows
}

test('flows: fees split into trade and win, liquidation fills belong to the liquidation, its fee estimated', () => {
  const events = deriveFlows(day(), rates)
  const close = events.find((e) => e.kind === 'fill' && e.tx === '0x3')
  assert.equal(close.winFee, usd(10))
  assert.equal(close.tradeFee, usd(1.05))
  assert.equal(events.find((e) => e.tx === '0x2').tradeFee, usd(1))
  const [bad, clean] = events.filter((e) => e.kind === 'liquidation')
  assert.deepEqual([bad.long, bad.size, bad.value, bad.pnl, bad.badDebt, bad.estFee], [false, size(2), usd(4400), -usd(400), usd(150), 0n])
  assert.equal(bad.price, 2200n * WAD)
  assert.equal(clean.estFee, (usd(995) * 5n) / 10_000n) // 0.4975 on 995 of closed value
  assert.equal(clean.reward, usd(4.975))
  const { totals } = bucketize(events, '1d', NOW, NOW - 3600)
  assert.deepEqual(totals, {
    volume: '14495', // 2,000 + 2,100 + 4,000 + 4,400 + 1,000 + 995
    fills: 6,
    opens: 3,
    closes: 1,
    tradeFees: '5.0475', // 1 + 1.05 + 2 + 0.5 on fills, plus the estimated 0.4975 on the clean liquidation
    winFees: '10',
    liquidationFeesEstimated: '0.4975',
    liquidations: 2,
    liquidatedValue: '5395',
    badDebt: '150',
    liquidatorRewards: '4.975',
    lpAdded: '1000',
    lpRemoved: '40',
  })
})

test('buckets: the pool-history step rule, at most 500, empty buckets kept, the range filters', () => {
  assert.equal(stepFor(NOW - 86_400, NOW), 300)
  assert.equal(stepFor(NOW - 7 * 86_400, NOW), 1500)
  assert.equal(stepFor(NOW - 30 * 86_400, NOW), 5400)
  const events = deriveFlows(day(), rates)
  const d = bucketize(events, '1d', NOW, NOW - 40 * 86_400)
  assert.equal(d.stepSeconds, 300)
  assert.equal(d.buckets.length, 289)
  assert.equal(d.buckets.at(-1).t, NOW)
  assert.equal(d.buckets.filter((b) => b.fills > 0).length, 5)
  assert.equal(d.buckets[0].volume, '0')
  for (const range of ['7d', '30d', 'all']) {
    const r = bucketize(events, range, NOW, NOW - 40 * 86_400)
    assert.ok(r.buckets.length <= 500, range)
    assert.equal(r.totals.fills, 6)
    assert.equal(r.buckets.every((b, i) => i === 0 || b.t - r.buckets[i - 1].t === r.stepSeconds), true)
  }
  // `all` starts at the book's start
  assert.ok(bucketize(events, 'all', NOW, NOW - 40 * 86_400).from <= NOW - 40 * 86_400)
  // an event before the range is left out of buckets and totals
  const old = deriveFlows([{ ...day()[1], t: NOW - 2 * 86_400 }], rates)
  assert.equal(bucketize(old, '1d', NOW, NOW - 3 * 86_400).totals.fills, 0)
})

test('recent rows: newest first, closes without liquidation fills, the simulated flag from the sim wallets', () => {
  const events = deriveFlows(day(), rates)
  const { liquidations, closes } = recentRows(events, simWallets({ wallets: [{ address: B }] }))
  assert.deepEqual(liquidations.map((r) => [r.trader, r.side, r.size, r.price, r.badDebt, r.fee, r.simulated]), [
    [A, 'long', '0.5', '1990', '0', '0.4975', false],
    [B, 'short', '2', '2200', '150', '0', true],
  ])
  assert.deepEqual(closes, [{ t: NOW - 1000, block: '3', tx: '0x3', trader: A, side: 'long', size: '1', price: '2100', realisedPnl: '100', fee: '11.05', tradeFee: '1.05', winFee: '10', badDebt: '0', reward: '0', simulated: false }])
  const many = deriveFlows(Array.from({ length: 80 }, (_, i) => ({ ...day()[2], block: BigInt(i + 1), tx: `0x${i}`, t: NOW - 80 + i })), rates)
  const r = recentRows(many, new Set(), 50)
  assert.equal(r.closes.length, 50)
  assert.equal(r.closes[0].t, NOW - 1)
})

/** A chain that serves book logs by block, block timestamps at one a second ending at NOW, and the fee views */
function fakeChain(logs, head, nowSeconds = NOW) {
  const calls = { getLogs: 0 }
  return {
    calls,
    client: {
      getBlockNumber: async () => head,
      getBlock: async ({ blockNumber }) => ({ timestamp: BigInt(nowSeconds - Number(head - blockNumber)) }),
      getLogs: async ({ address, fromBlock, toBlock }) => {
        calls.getLogs++
        const want = new Set(address.map((a) => a.toLowerCase()))
        return logs.filter((l) => want.has(l.address.toLowerCase()) && l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
      },
      multicall: async ({ contracts }) => contracts.map((c) => ({ status: 'success', result: c.functionName === 'tradeFeeBps' ? 5 : { winFeeBps: c.address === BTC ? 200 : 1000 } })),
    },
  }
}

test('the scanner backfills both books a few spans per sync, times rows, and reports where the series is complete', async () => {
  const books = [
    { market: 'ETH', address: ETH, fromBlock: 1_000n },
    { market: 'BTC', address: BTC, fromBlock: 21_000n },
  ]
  const logs = [
    bookLog(ETH, 'Filled', fill(A, size(1), 2000n * WAD, size(1), 0n, usd(1)), 500), // before the ETH start: ignored
    bookLog(ETH, 'Filled', fill(A, size(1), 2000n * WAD, size(1), 0n, usd(1)), 2_000),
    bookLog(BTC, 'Filled', fill(B, size(0.01), 65_000n * WAD, size(0.01), 0n, usd(0.325)), 22_000),
    bookLog(ETH, 'Filled', fill(A, -size(1), 2100n * WAD, 0n, usd(100), usd(11.05)), 39_000),
    bookLog(BTC, 'LiquidityAdded', { lp: L, amount: 2_500_000_000n, shares: 1n }, 39_500),
  ]
  const head = 40_000n
  const chain = fakeChain(logs, head)
  const flows = createPoolFlows({ books, client: chain.client, spansPerSync: 2, span: 5_000n, log: { error: () => {} } })
  await flows.sync()
  assert.equal(flows.caughtUp(), false)
  assert.equal(flows.coverage('ETH').scannedThrough, '10999')
  for (let i = 0; i < 10 && !flows.caughtUp(); i++) await flows.sync()
  assert.equal(flows.caughtUp(), true)
  const eth = flows.market('ETH')
  assert.deepEqual(eth.rows.map((r) => [r.block, r.t]), [[2_000n, NOW - 38_000], [39_000n, NOW - 1_000]])
  assert.equal(flows.market('BTC').rows.length, 2)
  assert.deepEqual(flows.coverage('BTC'), {
    fromBlock: '21000',
    startT: NOW - 19_000,
    // the scan stops 5 blocks behind the head
    scannedThrough: '39995',
    scannedThroughT: NOW - 5,
    head: '40000',
    caughtUp: true,
    rows: 2,
    completeFrom: NOW - 19_000,
    truncated: false,
    windowed: false,
    scanFrom: '21000',
    rates: { tradeFeeBps: 5, winFeeBps: 200 },
    liquidationFeesEstimated: true,
    lastSyncAt: flows.coverage('BTC').lastSyncAt,
    error: null,
  })
  // ETH's win fee uses ETH's rate
  assert.equal(eth.events.find((e) => e.kind === 'fill' && !e.opening).winFee, usd(10))
  // A cap on rows drops the oldest and moves completeFrom to the oldest row kept
  const capped = createPoolFlows({ books, client: fakeChain(logs, head).client, spansPerSync: 20, span: 5_000n, maxRows: 1 })
  await capped.sync()
  assert.equal(capped.coverage('ETH').truncated, true)
  assert.equal(capped.coverage('ETH').completeFrom, NOW - 1_000)
})

test('a failed sync keeps what was scanned and says so without the RPC message', async () => {
  const chain = fakeChain([], 10_000n)
  const flows = createPoolFlows({ books: [{ market: 'ETH', address: ETH, fromBlock: 1n }], client: chain.client, spansPerSync: 1, span: 5_000n, log: { error: () => {} } })
  await flows.sync()
  chain.client.getLogs = async () => {
    throw Error('https://secret-rpc.example/key failed')
  }
  await flows.sync()
  const c = flows.coverage('ETH')
  assert.equal(c.scannedThrough, '5000')
  assert.match(c.error, /^Pool flows refresh failed/)
  assert.doesNotMatch(c.error, /secret/)
})

test('GET /labs/book/pool/flows goes through the labs state route and checks its query', async () => {
  const flows = createPoolFlows({ books: [{ market: 'ETH', address: ETH, fromBlock: 1_000n }], client: fakeChain([bookLog(ETH, 'Filled', fill(A, size(1), 2000n * WAD, size(1), 0n, usd(1)), 39_000)], 40_000n, Math.floor(Date.now() / 1000)).client, spansPerSync: 20, span: 5_000n })
  await flows.sync()
  const s = { scannedThrough: 1, head: 1, backfilled: true, lastScanAt: 1, error: null, items: [] }
  const get = (q) => labsStateRoute(new URL(`http://x/labs/book/pool/flows${q}`), {}, s, {}, null, flows)
  const r = await get('?market=eth&range=1d')
  assert.equal(r.status, 200)
  assert.equal(r.body.market, 'ETH')
  assert.equal(r.body.stepSeconds, 300)
  assert.equal(r.body.coverage.flows.caughtUp, true)
  assert.equal(r.body.complete, true)
  assert.equal(r.body.reachedBlock, '39995') // 5 blocks behind the head
  assert.equal(r.body.coverage.backfilled, true)
  assert.ok(r.body.buckets.length <= 289 && r.body.buckets.length >= 288)
  assert.equal(r.body.totals.opens, 1)
  assert.deepEqual(r.body.recent, { liquidations: [], closes: [] })
  assert.equal(r.body.links.episodes, '/labs/book/pool/episodes?market=ETH', 'each liquidation row is one link from its episode')
  assert.equal((await get('?range=2d')).status, 400)
  assert.equal((await get('?market=SOL')).status, 400)
  assert.equal(poolFlowsRoute(new URL('http://x/'), { flows: null }).status, 404)
})

test('a scan that starts inside the window: anchored at its start, never asking older blocks; short ranges complete, `all` never', async () => {
  const now = Math.floor(Date.now() / 1000)
  // The book started at block 1,000; the head is 40,000; the window is the newest 10,000 blocks
  const chain = fakeChain([bookLog(ETH, 'Filled', fill(A, size(1), 2000n * WAD, size(1), 0n, usd(1)), 35_000)], 40_000n, now)
  const asked = []
  const getBlock = chain.client.getBlock
  chain.client.getBlock = async (q) => {
    asked.push(Number(q.blockNumber))
    return getBlock(q)
  }
  const getLogs = chain.client.getLogs
  chain.client.getLogs = async (q) => {
    asked.push(Number(q.fromBlock))
    return getLogs(q)
  }
  const flows = createPoolFlows({ books: [{ market: 'ETH', address: ETH, fromBlock: 1_000n }], client: chain.client, spansPerSync: 20, span: 5_000n, window: 10_000n })
  await flows.sync()
  assert.ok(Math.min(...asked) >= 29_995, `nothing older than the window is asked for (oldest ${Math.min(...asked)})`)
  const cov = flows.coverage('ETH')
  assert.deepEqual([cov.windowed, cov.truncated, cov.caughtUp], [true, true, true])
  const s = { scannedThrough: 1, head: 1, backfilled: true, lastScanAt: 1, error: null, items: [] }
  const get = async (q) => (await labsStateRoute(new URL(`http://x/labs/book/pool/flows${q}`), {}, s, {}, null, flows)).body
  // The window is 10,000 blocks, about 2.8 hours: a 1-day range starts before it, so it is not complete either; with
  // a window of a day or more (production: 8 days) `1d` and `7d` are
  assert.equal((await get('?range=1d')).complete, false)
  assert.equal((await get('?range=all')).complete, false, '`all` needs the whole history')
  assert.equal((await get('?range=all')).totals.opens, 1, 'what the window holds is still served, with complete false')
  const wide = createPoolFlows({ books: [{ market: 'ETH', address: ETH, fromBlock: 1_000n }], client: fakeChain([], 400_000n, now).client, spansPerSync: 200, span: 5_000n, window: 200_000n })
  while (!wide.caughtUp()) await wide.sync()
  const wget = async (q) => (await labsStateRoute(new URL(`http://x/labs/book/pool/flows${q}`), {}, s, {}, null, wide)).body
  assert.equal((await wget('?range=1d')).complete, true, 'a window over two days covers 1d')
  assert.equal((await wget('?range=all')).complete, false)
})

test('flows switched to Ponder: when Ponder cannot answer and our own series is not whole for the range, 503, never a partial total', async () => {
  const { served } = await import('./shared/ponder.mjs')
  const now = Math.floor(Date.now() / 1000)
  const flows = createPoolFlows({ books: [{ market: 'ETH', address: ETH, fromBlock: 1_000n }], client: fakeChain([bookLog(ETH, 'Filled', fill(A, size(1), 2000n * WAD, size(1), 0n, usd(1)), 35_000)], 40_000n, now).client, spansPerSync: 20, span: 5_000n, window: 10_000n })
  await flows.sync()
  const unavailable = []
  // Ponder serves flows but is not ready
  const ponder = { sources: { flows: 'ponder' }, health: () => ({ ready: false, stale: true, failed: false }), noteServed() {}, noteUnavailable: (d, why) => unavailable.push([d, why]) }
  const ok = (body) => ({ status: 200, body })
  const coverage = { now: Date.now() }
  const ask = (range) => {
    const u = new URL(`http://x/labs/book/pool/flows?market=ETH&range=${range}`)
    return served('flows', u, { ponder, ok, coverage }, () => poolFlowsRoute(u, { flows, ok, coverage }))
  }
  const all = await ask('all')
  assert.equal(all.status, 503)
  assert.equal(all.body.unavailable, true)
  assert.match(all.body.reason, /does not cover the whole range/)
  assert.equal(unavailable.length, 0, 'not counted toward the 503 warning: one miss must not fail the health check')
  // switched to own, the old answer stands: a 200 that says complete: false
  const own = await served('flows', new URL('http://x/labs/book/pool/flows?market=ETH&range=all'), { ponder: { sources: {} }, ok, coverage }, () => poolFlowsRoute(new URL('http://x/?market=ETH&range=all'), { flows, ok, coverage }))
  assert.deepEqual([own.status, own.body.complete], [200, false])
})

test('the comparison over a windowed scan: our events against Ponder totals cut at the window; no echo of fromBlock is not comparable, not a mismatch', async () => {
  const { compareFlows } = await import('./shared/ponder.mjs')
  const now = Math.floor(Date.now() / 1000)
  const flows = createPoolFlows({ books: [{ market: 'ETH', address: ETH, fromBlock: 1_000n }], client: fakeChain([bookLog(ETH, 'Filled', fill(A, size(1), 2000n * WAD, size(1), 0n, usd(1)), 35_000)], 40_000n, now).client, spansPerSync: 20, span: 5_000n, window: 10_000n })
  await flows.sync()
  const own = totalsThrough(flows.market('ETH').events, 39_995n)
  const asked = []
  const ponderWith = (echo) => ({
    progress: () => ({ ready: true, block: 50_000 }),
    get: async (path) => {
      asked.push(path)
      const u = new URL(`http://x${path}`)
      return { status: 200, body: { totals: own, ...(echo ? { fromBlock: u.searchParams.get('fromBlock') } : {}) } }
    },
  })
  const r = await compareFlows(ponderWith(true), flows)
  assert.equal(r.match, true)
  assert.equal(r.markets[0].window.fromBlock, flows.coverage('ETH').scanFrom)
  assert.match(asked[0], new RegExp(`fromBlock=${flows.coverage('ETH').scanFrom}`))
  assert.equal(asked.some((a) => a.startsWith('/labs/book/pool/flows')), false, 'the served route is not compared over a window')
  const old = await compareFlows(ponderWith(false), flows)
  assert.deepEqual([old.match, old.markets[0].comparable], [null, false])
})
