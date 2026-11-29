// Phase 1 reliability: a failed pass keeps every cursor, scans stay behind the head, loops back off, pool history
// fills gaps after downtime, /labs/health sees every data set, the RPC switch falls back, and memory stays bounded.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeAbiParameters, encodeEventTopics, pad } from 'viem'
import { ABIS } from '@dojima/book-sdk'
import { LABS_MAX_ITEMS, emptyLabs, labsConfig, labsRoute, syncLabs } from './labs.mjs'
import { createLabsReader } from './labs-state.mjs'
import { createPoolFlows } from './book/flows.mjs'
import { GAP_MAX_POINTS, createPoolHistory, gapFill, onGrid } from './book/history.mjs'
import { backoffLoop, nextDelay } from './shared/loop.mjs'
import { createRpcSwitch, labsRpcUrls } from './shared/rpc.mjs'
const NETWORKS = { testnet: { chainId: 11155931, rpc: 'https://testnet.riselabs.xyz' } }

const WAD = 10n ** 18n
const ledgerPath = new URL('../../deploy/testnet.json', import.meta.url)
const ETH = '0xb070893EC0a416AC72ddD77D226f9513B327B1f1'
const A = '0x1111111111111111111111111111111111111111'
const quiet = { log: () => {}, error: () => {} }
const config = (env = {}) => labsConfig({ LABS_ADDRESSES: ledgerPath.pathname, LABS_CONCURRENCY: '1', ...env }, NETWORKS.testnet)

function openLog(block, logIndex = 0) {
  return {
    address: ETH,
    topics: encodeEventTopics({ abi: ABIS.book, eventName: 'MarginDeposited', args: { trader: A } }),
    data: encodeAbiParameters([{ type: 'uint256' }], [WAD]),
    blockNumber: BigInt(block),
    transactionHash: pad(`0x${block.toString(16)}`, { size: 32 }),
    logIndex,
  }
}
/** An activity chain: a head the test moves, logs by block, and getLogs that fails on chosen spans */
function activityChain(logs, head) {
  const chain = {
    head,
    failFrom: null,
    client: {
      getChainId: async () => 11155931,
      getBlockNumber: async () => chain.head,
      getLogs: async ({ fromBlock, toBlock }) => {
        if (chain.failFrom !== null && toBlock >= chain.failFrom) throw Error('HTTP request failed: 429')
        return logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
      },
    },
  }
  return chain
}

test('activity: an RPC error mid-scan keeps the cursor, and the next pass reads the same blocks again', async () => {
  const c = config()
  const start = c.sources.reduce((m, x) => (x.fromBlock < m ? x.fromBlock : m), 10n ** 12n)
  const chain = activityChain([openLog(start + 100n), openLog(start + 9_000n)], start + 12_000n)
  let s = await syncLabs(c, emptyLabs(c), chain.client)
  const cursor = s.scannedThrough
  assert.equal(cursor, Number(start + 12_000n - 5n))
  chain.head = start + 30_000n
  chain.failFrom = start + 20_000n // the second of the new spans fails
  s = await syncLabs(c, s, chain.client)
  assert.equal(s.scannedThrough, cursor, 'cursor kept')
  assert.match(s.error, /refresh failed/)
  assert.equal(s.lastSuccessAt !== null, true)
  chain.failFrom = null
  const logs = [openLog(start + 100n), openLog(start + 9_000n), openLog(start + 21_000n)]
  chain.client.getLogs = async ({ fromBlock, toBlock }) => logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
  s = await syncLabs(c, s, chain.client)
  assert.equal(s.error, null)
  assert.equal(s.scannedThrough, Number(start + 30_000n - 5n))
  assert.equal(s.items.length, 3, 'the event in the failed span is not lost')
})

test('activity: a node behind what was already scanned moves nothing; scans stop LABS_HEAD_LAG behind the head', async () => {
  const c = config({ LABS_HEAD_LAG: '10' })
  const start = c.sources.reduce((m, x) => (x.fromBlock < m ? x.fromBlock : m), 10n ** 12n)
  const chain = activityChain([], start + 6_000n)
  let s = await syncLabs(c, emptyLabs(c), chain.client)
  assert.equal(s.scannedThrough, Number(start + 6_000n - 10n))
  chain.head = start + 5_000n // a node 1,000 blocks behind
  s = await syncLabs(c, s, chain.client)
  assert.equal(s.scannedThrough, Number(start + 6_000n - 10n))
  assert.equal(s.error, null)
  // and an event in the last few blocks is read once the head has moved past the lag
  const late = openLog(start + 6_005n)
  chain.client.getLogs = async ({ fromBlock, toBlock }) => (late.blockNumber >= fromBlock && late.blockNumber <= toBlock ? [late] : [])
  chain.head = start + 6_020n
  s = await syncLabs(c, s, chain.client)
  assert.equal(s.items.length, 1)
})

test('activity: the id set is rebuilt from the kept items when the cap drops the oldest', async () => {
  const c = config()
  const start = c.sources.reduce((m, x) => (x.fromBlock < m ? x.fromBlock : m), 10n ** 12n)
  const logs = Array.from({ length: LABS_MAX_ITEMS + 50 }, (_, i) => openLog(start + 1n + BigInt(Math.floor(i / 100)), i % 100))
  const chain = activityChain(logs, start + 1_000n)
  const s = await syncLabs(c, emptyLabs(c), chain.client)
  assert.equal(s.items.length, LABS_MAX_ITEMS)
  assert.equal(s.ids.size, LABS_MAX_ITEMS)
  // Cut at its cap, the main list no longer holds its whole history, and says so; the BTC list was not cut
  assert.equal(s.trimmed, true)
  assert.equal(s.markets.BTC.trimmed, false)
  // and it stays trimmed on later scans
  assert.equal((await syncLabs(c, s, chain.client)).trimmed, true)
})

/** A flows chain whose getLogs can fail from a block on, and whose head can lag */
function flowsChain(head) {
  const chain = {
    head,
    failFrom: null,
    client: {
      getBlockNumber: async () => chain.head,
      getBlock: async ({ blockNumber }) => ({ timestamp: 1_800_000_000n + blockNumber }),
      getLogs: async ({ toBlock }) => {
        if (chain.failFrom !== null && toBlock >= chain.failFrom) throw Error('HTTP request failed')
        return []
      },
      multicall: async ({ contracts }) => contracts.map((c) => ({ status: 'success', result: c.functionName === 'tradeFeeBps' ? 5 : { winFeeBps: 1000 } })),
    },
  }
  return chain
}

test('flows: an RPC error mid-scan keeps the cursor and reports incomplete; a lagging node pulls nothing back', async () => {
  const chain = flowsChain(30_000n)
  const flows = createPoolFlows({ books: [{ market: 'ETH', address: ETH, fromBlock: 1n }], client: chain.client, spansPerSync: 2, span: 5_000n, log: quiet })
  assert.equal(await flows.sync(), true)
  assert.equal(flows.coverage('ETH').scannedThrough, '10000')
  chain.failFrom = 15_000n
  assert.equal(await flows.sync(), false)
  assert.equal(flows.coverage('ETH').scannedThrough, '10000')
  assert.equal(flows.caughtUp(), false)
  chain.failFrom = null
  while (!flows.caughtUp()) assert.equal(await flows.sync(), true)
  assert.equal(flows.coverage('ETH').scannedThrough, '29995')
  chain.head = 20_000n
  assert.equal(await flows.sync(), true)
  assert.equal(flows.coverage('ETH').scannedThrough, '29995')
  assert.equal(flows.caughtUp(), true)
})

test('back-off doubles the wait after each failure up to the cap and resets on success', async () => {
  assert.equal(nextDelay(1000, false, 1000, 8000), 2000)
  assert.equal(nextDelay(2000, false, 1000, 8000), 4000)
  assert.equal(nextDelay(8000, false, 1000, 8000), 8000)
  assert.equal(nextDelay(8000, true, 1000, 8000), 1000)
  // The loop itself, on fake timers: three failures, then success
  const waits = []
  let pending = null
  const timers = { setTimeout: (fn, ms) => ((pending = fn), waits.push(ms), 1), clearTimeout: () => {} }
  const results = [() => false, () => false, () => {
    throw Error('boom')
  }, () => true, () => true]
  let calls = 0
  const rpc = { passed: () => (rpc.p = (rpc.p ?? 0) + 1), failed: () => (rpc.f = (rpc.f ?? 0) + 1) }
  const loop = backoffLoop('test', async () => results[calls++](), { every: 1000, max: 5000, rpc, log: quiet, timers })
  const flush = () => new Promise((r) => setImmediate(r))
  await flush()
  for (let i = 0; i < 4; i++) {
    const fn = pending
    pending = null
    await fn()
    await flush()
  }
  loop.stop()
  assert.deepEqual(waits, [2000, 4000, 5000, 1000, 1000])
  assert.deepEqual([rpc.f, rpc.p], [3, 2])
})

test('the RPC switch moves to the fallback after failed passes, tries the primary again after a rest, and shows hosts only', async () => {
  let t = 0
  const hits = []
  const transports = { primary: { request: async () => hits.push('primary') }, fallback: { request: async () => hits.push('fallback') } }
  const sw = createRpcSwitch({ primary: 'https://indexing.example/key123', fallback: 'https://public.example', transports, failLimit: 3, restMs: 1000, now: () => t, log: quiet })
  sw.failed()
  sw.failed()
  sw.passed() // any success resets the count
  sw.failed()
  sw.failed()
  await sw.request({ method: 'eth_blockNumber' })
  sw.failed()
  await sw.request({ method: 'eth_blockNumber' })
  assert.deepEqual(hits, ['primary', 'fallback'])
  assert.deepEqual(sw.status(), { using: 'fallback', endpoint: 'public.example', primary: 'indexing.example', fallback: 'public.example', failedInRow: 0, since: 0, switches: 1 })
  t = 1000
  await sw.request({ method: 'eth_blockNumber' })
  assert.equal(hits.at(-1), 'primary')
  // Without a fallback it never switches
  const solo = createRpcSwitch({ primary: 'https://only.example', fallback: null, transports: { primary: transports.primary }, failLimit: 1, log: quiet })
  solo.failed()
  assert.equal(solo.status().using, 'primary')
  // Endpoints: LABS_RPC wins, then the Fly default, then RISE_RPC / the network RPC as fallback
  assert.deepEqual(labsRpcUrls({ LABS_RPC_DEFAULT: 'https://idx' }, 'https://pub'), { primary: 'https://idx', fallback: 'https://pub' })
  assert.deepEqual(labsRpcUrls({ LABS_RPC: 'https://mine', LABS_RPC_DEFAULT: 'https://idx' }, 'https://pub'), { primary: 'https://mine', fallback: 'https://pub' })
  assert.deepEqual(labsRpcUrls({}, 'https://pub'), { primary: 'https://pub', fallback: null })
})

/** A history chain: one block a second, the pool's value equal to the block, and a head the test moves */
function historyChain(head) {
  const chain = {
    head,
    reads: [],
    client: {
      getBlockNumber: async () => chain.head,
      multicall: async ({ contracts, blockNumber }) => {
        chain.reads.push(blockNumber)
        const table = { poolValue: 1000n * WAD + blockNumber, totals: [1000n * WAD, 0n, 0n, 0n, 0n], tradersPnl: 0n, venueSize: 0n, markPrice: 1800n * WAD, getCurrentBlockTimestamp: 1_800_000_000n + blockNumber }
        return contracts.map((c) => ({ status: 'success', result: table[c.functionName] }))
      },
    },
  }
  return chain
}

test('history: the gap after downtime is filled forward at sample spacing, bounded for a long outage', async () => {
  assert.equal(gapFill(1000n, 1500n), null, 'under two spacings is no gap')
  assert.deepEqual(gapFill(1000n, 4000n), { cursor: '1300', until: '4000', step: '300' })
  const long = gapFill(0n, 3_000_000n)
  const points = Math.ceil(3_000_000 / Number(long.step)) - 1
  assert.ok(points <= GAP_MAX_POINTS, `${points} points`)

  const chain = historyChain(100_000n)
  const books = [{ market: 'ETH', address: ETH, fromBlock: 99_100n }]
  const h = createPoolHistory({ books, client: chain.client, now: () => 1_800_000_000_000 + Number(chain.head) * 1000, log: quiet })
  await h.sample()
  while (!h.backfillDone()) await h.backfillStep()
  // an hour of downtime, then a restart: the next sample sees the gap
  chain.head = 103_600n
  await h.sample()
  assert.equal(h.health('ETH').gaps, 1)
  assert.equal(h.backfillDone(), false)
  chain.reads.length = 0
  while (!h.backfillDone()) assert.equal(await h.backfillStep(), true)
  assert.equal(chain.reads.length, 11) // 100,300 to 103,300 every 300 blocks
  const blocks = h.market('ETH').points.map((p) => Number(p.block)).filter((b) => b >= 100_000)
  assert.deepEqual(blocks, Array.from({ length: 13 }, (_, i) => 100_000 + i * 300))
})

test("history: samples land on the book's 300-block grid, the blocks the Ponder lane samples", async () => {
  assert.equal(onGrid(100_250n, 99_100n), 100_000n)
  assert.equal(onGrid(100_000n, 99_100n), 100_000n)
  assert.equal(onGrid(99_000n, 99_100n), 99_000n, 'before the start there is no grid')
  // A long outage widens the gap step to a whole number of spacings, so its points stay on the grid
  assert.equal(BigInt(gapFill(0n, 3_000_000n).step) % 300n, 0n)
  // A gap after a point stored off the grid (before this change) starts at the next grid block
  assert.deepEqual(gapFill(100_050n, 101_200n, 300n, 288, 99_100n), { cursor: '100300', until: '101200', step: '300' })
  assert.deepEqual(gapFill(100_000n, 101_200n, 300n, 288, 99_100n), { cursor: '100300', until: '101200', step: '300' })
  assert.equal(BigInt(gapFill(100_050n, 3_100_000n, 300n, 288, 99_100n).cursor) % 300n, 99_100n % 300n)

  const chain = historyChain(100_250n)
  const h = createPoolHistory({ books: [{ market: 'ETH', address: ETH, fromBlock: 99_100n }], client: chain.client, log: quiet })
  await h.sample()
  assert.deepEqual(h.market('ETH').points.map((p) => p.block), ['100000'])
  assert.equal(h.market('ETH').backfill.cursor, '96400')
  // The head moved but not to the next grid block: nothing is read again
  chain.head = 100_290n
  const reads = chain.reads.length
  await h.sample()
  assert.equal(chain.reads.length, reads)
  chain.head = 100_310n
  await h.sample()
  assert.deepEqual(h.market('ETH').points.map((p) => p.block), ['100000', '100300'])
})

test('history: a failed gap read is retried, not skipped', async () => {
  const chain = historyChain(10_000n)
  const h = createPoolHistory({ books: [{ market: 'ETH', address: ETH, fromBlock: 9_100n }], client: chain.client, log: quiet })
  await h.sample()
  while (!h.backfillDone()) await h.backfillStep()
  chain.head = 11_000n
  await h.sample()
  const real = chain.client.multicall
  chain.client.multicall = async () => {
    throw Error('HTTP request failed: 503')
  }
  assert.equal(await h.backfillStep(), false)
  assert.equal(h.health('ETH').gaps, 1)
  chain.client.multicall = real
  while (!h.backfillDone()) await h.backfillStep()
  assert.ok(h.market('ETH').points.some((p) => p.block === '10300'))
})

test('/labs/health reports every data set and turns unhealthy when flows stall', async () => {
  const c = config()
  const t = 1_800_000_000_000
  const s = { ...emptyLabs(c), backfilled: true, lastScanAt: t, lastSuccessAt: t }
  let flowsHealth = { lastSuccessAt: t, error: null, caughtUp: true, scannedThrough: '100' }
  const flows = { books: [{ market: 'ETH' }, { market: 'BTC' }], syncMs: 10_000, health: () => flowsHealth }
  const history = { books: [{ market: 'ETH' }], sampleMs: 300_000, health: () => ({ lastSuccessAt: t, error: null, backfillDone: true, gaps: 0 }) }
  const rpc = { status: () => ({ using: 'primary', endpoint: 'indexing.testnet.riselabs.xyz' }) }
  const get = (now) => labsRoute(new URL('http://x/labs/health'), c, { ...s, lastSuccessAt: now - 1000 }, now, { flows, history, rpc, startedAt: t })
  const ok = get(t + 5_000)
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body.datasets.map((d) => [d.name, d.stale]), [['activity', false], ['flows ETH', false], ['flows BTC', false], ['history ETH', false]])
  assert.equal(ok.body.rpc.endpoint, 'indexing.testnet.riselabs.xyz')
  // flows keep failing: after 3 syncs plus 60 s without a success the check fails
  flowsHealth = { ...flowsHealth, error: 'Pool flows refresh failed; the last scanned block is kept' }
  assert.equal(get(t + 60_000).status, 200)
  const stalled = get(t + 91_000)
  assert.equal(stalled.status, 503)
  assert.deepEqual(stalled.body.reasons, ['flows ETH: no successful scan for over 90s', 'flows BTC: no successful scan for over 90s'])
  // a history sampler that never succeeds after start fails too, once its limit passes
  const neverSampled = { ...history, health: () => ({ lastSuccessAt: null, error: 'Sample failed', backfillDone: false, gaps: 0 }) }
  flowsHealth = { ...flowsHealth, lastSuccessAt: t + 700_000, error: null }
  assert.equal(labsRoute(new URL('http://x/labs/health'), c, { ...s, lastSuccessAt: t + 700_000 }, t + 700_000, { flows, history: neverSampled, rpc, startedAt: t }).status, 503)
})

test('the reader cache drops expired entries', async () => {
  let t = 0
  // Reads that never answer stay in the cache until they expire: every distinct trader set is its own key
  const hanging = { multicall: () => new Promise(() => {}), readContract: () => new Promise(() => {}) }
  const reader = createLabsReader({ gateway: {}, sessionKey: {}, book: ETH, books: [] }, hanging, 2000, () => t)
  for (let i = 0; i < 50; i++) {
    void reader.traders([`0x${String(i).padStart(40, '0')}`])
    t += 10
  }
  assert.ok(reader.cacheSize() >= 50, `cache holds ${reader.cacheSize()}`)
  t += 120_000
  void reader.traders(['0x' + 'f'.repeat(40)])
  assert.ok(reader.cacheSize() <= 2, `cache holds ${reader.cacheSize()}`)
})
