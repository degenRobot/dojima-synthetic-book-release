// The BTC book next to the ETH book: the scanner keeps it in its own capped list, the book routes take `market`, and
// the activity comparison checks each list against Ponder on its own. A real HTTP server stands in for Ponder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { encodeAbiParameters, encodeEventTopics, getAddress, pad } from 'viem'
import { ABIS } from '@dojima/book-sdk'
import { jsonSafe } from '@dojima/book-sdk/state'
import { bookStateRoute } from './book/state.mjs'
import { LABS_MARKET_MAX_ITEMS, LABS_MAX_ITEMS, emptyLabs, labsConfig, labsRoute, syncLabs } from './labs.mjs'
const NETWORKS = { testnet: { chainId: 11155931, rpc: 'https://testnet.riselabs.xyz' } }
import { compareActivityIndex, createPonder, indexSources } from './shared/ponder.mjs'

const ledgerPath = new URL('../../deploy/testnet.json', import.meta.url)
const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
const ETH_BOOK = ledger.proxies.syntheticBook
const BTC_BOOK = ledger.syntheticBookBtc.proxy
const c = labsConfig({ LABS_ADDRESSES: ledgerPath.pathname, LABS_CONCURRENCY: '2' }, NETWORKS.testnet)
const A = '0x00000000000000000000000000000000000000Aa'
const B = '0x00000000000000000000000000000000000000bB'
const C = '0x00000000000000000000000000000000000000Cc'
/** Valid checksummed addresses, for logs */
const T1 = getAddress(`0x${'11'.repeat(20)}`)
const T2 = getAddress(`0x${'22'.repeat(20)}`)
const T3 = getAddress(`0x${'33'.repeat(20)}`)

let tx = 0
/** A book log, as the RPC returns it */
function bookLog(address, eventName, args, values, blockNumber) {
  const ev = ABIS.book.find((x) => x.type === 'event' && x.name === eventName)
  return {
    address,
    topics: encodeEventTopics({ abi: ABIS.book, eventName, args }),
    data: encodeAbiParameters(ev.inputs.filter((i) => !i.indexed), values),
    blockNumber: BigInt(blockNumber),
    transactionHash: pad(`0x${(++tx).toString(16)}`, { size: 32 }),
    logIndex: 1,
  }
}
const filled = (address, trader, size, price, block) => bookLog(address, 'Filled', { trader }, [size, price, size, 0n, 0n, 1], block)
const queued = (address, trader, size, block) => bookLog(address, 'Queued', { trader }, [size], block)
const chain = (logs, head) => ({
  getChainId: async () => 11155931,
  getBlockNumber: async () => BigInt(head),
  getLogs: async ({ address, fromBlock, toBlock }) => logs.filter((l) => address.some((a) => a.toLowerCase() === l.address.toLowerCase()) && l.blockNumber >= fromBlock && l.blockNumber <= toBlock),
})

test('the ledger gives the scanner a BTC list beside the main one', () => {
  assert.deepEqual(Object.keys(c.markets), ['BTC'])
  assert.equal(c.markets.BTC[0].address.toLowerCase(), BTC_BOOK.toLowerCase())
  assert.equal(c.markets.BTC[0].fromBlock, BigInt(ledger.syntheticBookBtc.proxyDeployBlock))
  assert.ok(!c.sources.some((x) => x.address.toLowerCase() === BTC_BOOK.toLowerCase()), 'the BTC book is not a main-list source')
  assert.equal(c.sources.find((x) => x.address.toLowerCase() === ETH_BOOK.toLowerCase()).market, 'ETH')
})

test('one scan fills both lists: BTC items in their own list, labelled in BTC; the feed and summary see none of them', async () => {
  const logs = [
    filled(ETH_BOOK, T1, 10n ** 17n, 3000n * 10n ** 18n, 59_600_000),
    filled(BTC_BOOK, T2, 1234n * 10n ** 12n, 66_790_900n * 10n ** 15n, 59_600_001),
    queued(BTC_BOOK, T3, -(5n * 10n ** 14n), 59_600_002),
  ]
  const s = await syncLabs(c, emptyLabs(c), chain(logs, 59_600_010))
  assert.equal(s.error, null)
  assert.deepEqual(s.items.map((i) => [i.event, i.market, i.label]), [['Filled', 'ETH', 'Filled on RISEx: bought 0.1 ETH at 3,000']])
  assert.deepEqual(s.markets.BTC.items.map((i) => [i.event, i.market, i.account, i.label]), [
    ['Queued', 'BTC', T3, 'Queued to sell 0.0005 BTC'],
    ['Filled', 'BTC', T2, 'Filled on RISEx: bought 0.001234 BTC at 66,790.9'],
  ])
  const feed = labsRoute(new URL('http://x/labs/activity?experiment=syntheticBook'), c, s)
  assert.deepEqual(feed.body.items.map((i) => i.market), ['ETH'])
  assert.equal(labsRoute(new URL('http://x/labs/summary'), c, s).body.summary.events, 1)
  assert.ok(!feed.body.coverage.sources.some((x) => x.market === 'BTC'), "the feed's coverage lists the sources it shows")
  assert.deepEqual(s.markets.BTC.sources.map((x) => x.market), ['BTC'])
})

test('the BTC list has its own cap: a busy BTC book trims neither the main list nor is trimmed by it', async () => {
  const logs = [filled(ETH_BOOK, T1, 10n ** 17n, 10n ** 21n, 59_600_000), filled(ETH_BOOK, T2, 10n ** 17n, 10n ** 21n, 59_600_001)]
  for (let k = 0; k < LABS_MARKET_MAX_ITEMS + 10; k++) logs.push(queued(BTC_BOOK, T1, 10n ** 14n, 59_600_002 + Math.floor(k / 10)))
  const s = await syncLabs(c, emptyLabs(c), chain(logs, 59_610_000))
  assert.equal(s.items.length, 2, 'the main list keeps its two ETH items')
  assert.equal(s.markets.BTC.items.length, LABS_MARKET_MAX_ITEMS)
  assert.equal(s.markets.BTC.ids.size, LABS_MARKET_MAX_ITEMS, 'ids of dropped items go too')
  assert.deepEqual([s.markets.BTC.trimmed, s.trimmed], [true, false], 'the BTC list is trimmed, the main list is not')
  assert.ok(LABS_MAX_ITEMS >= 2)
})

// The routes, with deterministic chain reads per book
const item = (id, event, block, extra = {}) => ({ id, experiment: 'syntheticBook', contract: 'book', event, block, tx: '0x', logIndex: block, kind: 'k', label: event, era: 'queue', ...extra })
const ETH_ITEMS = [item('e3', 'Filled', 30, { account: A, market: 'ETH' }), item('e2', 'RestingPlaced', 29, { market: 'ETH' }), item('e1', 'Queued', 28, { account: A, market: 'ETH' })]
const BTC_ITEMS = [item('b4', 'Filled', 31, { account: B, market: 'BTC' }), item('b3', 'RestingSkipped', 27, { market: 'BTC' }), item('b2', 'Queued', 26, { account: C, market: 'BTC' }), item('b1', 'MarginDeposited', 25, { account: B, market: 'BTC' })]
const state = () => ({ ...emptyLabs(c), items: ETH_ITEMS, markets: { BTC: { items: BTC_ITEMS, ids: new Set(), sources: [] } }, scannedThrough: 40, head: 45, backfilled: true, lastScanAt: 1, lastSuccessAt: 1 })
const bookReads = (tag) => ({
  head: async () => 40,
  book: async () => ({ params: { maintenanceBps: 500n }, mark: tag === 'ETH' ? 3000n : 66000n, orderRole: tag, queue: { side: 1 }, openOrders: 1n, mid: 1n, bid: 1n, ask: 2n }),
  bookSuite: async () => ({ book: tag, minOrderSize: tag === 'ETH' ? 10n ** 17n : 10n ** 14n }),
  traders: async (xs) => xs.map((t) => ({ trader: t, book: tag, waiting: 1n, filled: 0n })),
})
const reader = { ...bookReads('ETH'), books: { ETH: bookReads('ETH'), BTC: bookReads('BTC') } }
const coverage = { now: 1, scannedThrough: 40, head: 45, backfilled: true, lastScanAt: 1, error: null }
const ok = (body) => ({ status: 200, body: jsonSafe({ coverage, ...body }) })
const route = (path, ctx) => {
  const u = new URL(`http://x${path}`)
  return bookStateRoute(u, u.pathname.split('/').filter(Boolean), { reader, ok, coverage, history: null, flows: null, ponder: null, ...ctx })
}

test('market=BTC: every book route answers from the BTC list and the BTC book, and says so', async () => {
  const s = state()
  const book = await route('/labs/book?market=BTC', { s })
  assert.equal(book.body.market, 'BTC')
  assert.equal(book.body.suite.book, 'BTC')
  assert.deepEqual(book.body.recentFills.map((i) => i.id), ['b4'])
  assert.equal(book.body.lastResting.id, 'b3')
  const queue = await route('/labs/book/queue?market=btc', { s })
  assert.deepEqual(queue.body.orders.map((o) => o.trader), [C])
  assert.equal(queue.body.minOrderSize, '100000000000000')
  const fills = await route(`/labs/book/fills?market=BTC&trader=${B}`, { s })
  assert.deepEqual(fills.body.fills.map((i) => i.id), ['b4'])
  const traders = await route('/labs/book/traders?market=BTC', { s })
  assert.deepEqual(traders.body.traders.map((t) => [t.trader, t.book]), [[B, 'BTC'], [C, 'BTC']], 'margin deposits, queue and fills of the BTC book')
  const one = await route(`/labs/book/traders/${B}?market=BTC`, { s })
  assert.deepEqual(one.body.activity.map((i) => i.id), ['b4', 'b1'])
  assert.equal(one.body.mark, '66000')
  // The same routes without market are the ETH book's, untouched by BTC
  const eth = await route('/labs/book', { s })
  assert.equal(eth.body.market, 'ETH')
  assert.deepEqual(eth.body.recentFills.map((i) => i.id), ['e3'])
  assert.deepEqual((await route('/labs/book/traders', { s })).body.traders.map((t) => t.book), ['ETH'])
})

test('a market the server has no list for is refused, though the reader has its book', async () => {
  const s = { ...state(), markets: {} }
  const r = await route('/labs/book/fills?market=BTC', { s })
  assert.deepEqual(r, { status: 400, body: { error: 'market must be one of ETH' } })
  assert.equal((await route('/labs/book/fills?market=SOL', { s: state() })).body.error, 'market must be one of ETH, BTC')
})

async function fakePonder(routes) {
  const seen = []
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    seen.push(u)
    const [status, body] = routes[u.pathname]?.(u) ?? [404, { error: 'not found' }]
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => (server.closeAllConnections(), server.close()) }
}
const progress = () => [200, { ready: true, block: 40, t: Math.floor(Date.now() / 1000) }]
/** Ponder's activity routes over rows of both markets, honouring `market` as backend/ponder does */
const ponderRows = (rows) => ({
  '/labs/ponder/progress': progress,
  '/labs/ponder/activity': (u) => {
    const m = u.searchParams.get('market') ?? 'ETH'
    const ev = u.searchParams.get('event')?.split(',')
    const acct = u.searchParams.get('account')?.toLowerCase()
    return [200, { items: rows.filter((i) => (i.market ?? 'ETH') === m && (!ev || ev.includes(i.event)) && (!acct || i.account?.toLowerCase() === acct)).slice(0, Number(u.searchParams.get('limit') ?? 50)).map((i) => ({ ...i, t: 1 })) }]
  },
  '/labs/ponder/activity/accounts': (u) => {
    const m = u.searchParams.get('market') ?? 'ETH'
    const ev = u.searchParams.get('event').split(',')
    return [200, { market: m, accounts: [...new Set(rows.filter((i) => (i.market ?? 'ETH') === m && ev.includes(i.event) && i.account).map((i) => i.account))], truncated: false }]
  },
})

test('switched to Ponder, a BTC route asks for market=BTC and gets the same body as from the BTC list', async () => {
  const p = await fakePonder(ponderRows([...ETH_ITEMS, ...BTC_ITEMS].sort((x, y) => y.block - x.block)))
  try {
    const ponder = createPonder({ url: p.url, timeoutMs: 500, sources: indexSources({ LABS_BOOK_RECENT_SOURCE: 'ponder', LABS_TRADERS_SOURCE: 'ponder', LABS_FILLS_SOURCE: 'ponder', LABS_QUEUE_SOURCE: 'ponder' }) })
    await ponder.refresh()
    const s = state()
    for (const path of ['/labs/book?market=BTC', '/labs/book/queue?market=BTC', '/labs/book/fills?market=BTC', '/labs/book/traders?market=BTC', `/labs/book/traders/${B}?market=BTC`, '/labs/book', '/labs/book/traders']) {
      const fromPonder = await route(path, { s, ponder })
      const fromOwn = await route(path, { s, ponder: null })
      assert.equal(fromPonder.body.coverage.source, 'ponder', path)
      const strip = (b) => ({ ...b, coverage: undefined })
      assert.deepEqual(strip(fromPonder.body), strip(fromOwn.body), path)
    }
    const asked = p.seen.filter((u) => u.pathname.startsWith('/labs/ponder/activity'))
    assert.ok(asked.some((u) => u.searchParams.get('market') === 'BTC'))
    assert.ok(asked.every((u) => [null, 'BTC'].includes(u.searchParams.get('market'))), 'ETH requests carry no market, as before')
  } finally {
    p.close()
  }
})

test('a Ponder that ignores market (a build from before it) is never served as BTC: the BTC list answers', async () => {
  // Answers with the ETH book whatever it is asked, and its account lists without a market
  const p = await fakePonder({
    ...ponderRows(ETH_ITEMS),
    '/labs/ponder/activity': () => [200, { items: ETH_ITEMS.map((i) => ({ ...i, t: 1 })) }],
    '/labs/ponder/activity/accounts': () => [200, { accounts: [A], truncated: false }],
  })
  try {
    const ponder = createPonder({ url: p.url, timeoutMs: 500, sources: indexSources({ LABS_FILLS_SOURCE: 'ponder' }) })
    await ponder.refresh()
    const r = await route('/labs/book/fills?market=BTC', { s: state(), ponder })
    assert.equal(r.body.coverage.source, 'own')
    assert.equal(r.body.coverage.sourceFallback, 'Ponder answered rows of another market than BTC')
    assert.deepEqual(r.body.fills.map((i) => i.id), ['b4'])
    // Its account lists name no market, so they are not taken as BTC's either
    const old = createPonder({ url: p.url, timeoutMs: 500, sources: indexSources({ LABS_TRADERS_SOURCE: 'ponder' }) })
    await old.refresh()
    const t = await route('/labs/book/traders?market=BTC', { s: state(), ponder: old })
    assert.equal(t.body.coverage.source, 'own')
    assert.deepEqual(t.body.traders.map((x) => x.trader), [B, C])
  } finally {
    p.close()
  }
})

test('the comparison checks the BTC list against market=BTC rows, in its own window', async () => {
  let k = 0
  const row = (market, block) => ({ id: `${market}${++k}`, experiment: 'syntheticBook', contract: 'book', market, event: 'Queued', block, logIndex: k })
  const eth = Array.from({ length: 20 }, (_, i) => row('ETH', 100 + i))
  const btc = Array.from({ length: 60 }, (_, i) => row('BTC', 100 + i))
  const all = [...eth, ...btc].sort((x, y) => y.block - x.block || y.logIndex - x.logIndex)
  const p = await fakePonder({
    '/labs/ponder/progress': () => [200, { ready: true, block: 200, t: Math.floor(Date.now() / 1000) }],
    '/labs/ponder/activity': (u) => {
      const m = u.searchParams.get('market') ?? 'ETH'
      return [200, { items: all.filter((i) => i.market === m && i.experiment === u.searchParams.get('experiment') && i.block <= Number(u.searchParams.get('toBlock'))).slice(0, Number(u.searchParams.get('limit'))) }]
    },
    '/labs/ponder/activity/sources': (u) => {
      const from = Number(u.searchParams.get('fromBlock') ?? 0)
      const upTo = all.filter((i) => i.block <= Number(u.searchParams.get('toBlock')) && i.block >= from)
      const n = (m) => upTo.filter((i) => i.market === m).length
      return [200, { sources: [{ experiment: 'syntheticBook', contract: 'book', market: 'ETH', rows: n('ETH') }, { experiment: 'syntheticBook', contract: 'book', market: 'BTC', rows: n('BTC') }, { experiment: 'hooks', contract: 'gateway', rows: 0 }] }]
    },
  })
  try {
    const ponder = createPonder({ url: p.url, timeoutMs: 500 })
    await ponder.refresh()
    const ordered = (xs) => [...xs].sort((x, y) => y.block - x.block || y.logIndex - x.logIndex)
    // The BTC list is capped at 40: it holds blocks 120 to 159, the main list holds all of ETH
    const s = { items: ordered(eth), markets: { BTC: { items: ordered(btc).slice(0, 40) } }, backfilled: true, scannedThrough: 200 }
    const r = await compareActivityIndex(ponder, s, 1000, 40)
    assert.equal(r.match, true, JSON.stringify(r.experiments.filter((x) => x.match !== true)))
    assert.equal(r.limited, undefined, 'the main list is not full')
    const b = r.experiments.find((x) => x.market === 'BTC')
    assert.deepEqual(b.counts, { own: 39, ponder: 39, match: true }, 'compared above the oldest kept block')
    assert.equal(b.limited.fromBlock, 121)
    assert.deepEqual(r.experiments.find((x) => x.experiment === 'syntheticBook' && !x.market).counts, { own: 20, ponder: 20, match: true }, 'BTC rows never count toward the ETH book')
    // A BTC item the scanner lacks is a mismatch of the BTC entry only
    const missing = await compareActivityIndex(ponder, { ...s, markets: { BTC: { items: ordered(btc).slice(1, 40) } } }, 1000, 40)
    assert.equal(missing.match, false)
    assert.deepEqual(missing.experiments.filter((x) => x.match === false).map((x) => x.market), ['BTC'])
  } finally {
    p.close()
  }
})
