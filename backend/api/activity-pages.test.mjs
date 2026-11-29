// Stable pages of /labs/activity (step 2): page one says the block it is cut at and gives a cursor only when
// older rows exist; later pages keep that block and those filters, so rows indexed between pages never shift a page,
// and a chain reorganised under the block fails the cursor.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { decodeCursor, emptyLabs, encodeCursor, labsConfig, labsIndexRoute } from './labs.mjs'
const NETWORKS = { testnet: { chainId: 11155931, rpc: 'https://testnet.riselabs.xyz' } }
import { createPonder as makePonder, indexSources } from './shared/ponder.mjs'

/** A Ponder client switched on for the feed, its progress read once (as the server's poll would have) */
const createPonder = async (url) => {
  const ponder = makePonder({ url, timeoutMs: 1000, sources: indexSources({ LABS_FEED_SOURCE: 'ponder' }) })
  await ponder.refresh()
  return ponder
}

const ledgerPath = new URL('../../deploy/testnet.json', import.meta.url)
const c = labsConfig({ LABS_ADDRESSES: ledgerPath.pathname }, NETWORKS.testnet)
const A = `0x${'aa'.repeat(20)}`

let n = 0
const row = (experiment, event, block, logIndex, extra = {}) => ({ id: `0x${(++n).toString(16).padStart(64, '0')}:${logIndex}`, experiment, contract: 'book', event, block, tx: `0x${n}`, logIndex, kind: 'k', label: event, ...extra })
const byPosition = (x, y) => y.block - x.block || y.logIndex - x.logIndex
// Several events in one block, so a page boundary falls inside a block
const ROWS = [
  row('syntheticBook', 'Filled', 100, 3, { account: A }),
  row('syntheticBook', 'Queued', 100, 2, { account: A }),
  row('syntheticBook', 'Filled', 100, 1),
  row('creditSessionKey', 'AccountOpened', 99, 5, { account: A }),
  row('syntheticBook', 'RestingPlaced', 99, 4),
  row('syntheticBook', 'Filled', 97, 0, { account: A }),
].sort(byPosition)

/** Ponder's activity route over `state.rows`, honouring experiment, account, limit, toBlock and before */
async function fakePonder(block = 100) {
  const state = { block, rows: [...ROWS], asked: [] }
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    state.asked.push(u)
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (u.pathname === '/labs/ponder/progress') return send(200, { ready: true, block: state.block, t: Math.floor(Date.now() / 1000) })
    if (u.pathname !== '/labs/ponder/activity') return send(404, {})
    const q = u.searchParams
    const to = q.get('toBlock') === null ? Infinity : Number(q.get('toBlock'))
    const [bb, bl] = q.get('before')?.split(':').map(Number) ?? [Infinity, Infinity]
    const who = q.get('account')
    const rows = state.rows
      .filter((r) => r.block <= to && (r.block < bb || (r.block === bb && r.logIndex < bl)))
      .filter((r) => (!q.get('experiment') || r.experiment === q.get('experiment')) && (!who || r.account === who || r.actor === who))
    send(200, { items: rows.slice(0, Number(q.get('limit'))).map((r) => ({ ...r, t: 1 })) })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: `http://127.0.0.1:${server.address().port}`, state, close: () => (server.closeAllConnections(), server.close()) }
}

const hashOf = (n, salt = 'a') => `0x${salt.repeat(2)}${n.toString(16).padStart(62, '0')}`
/** Block hashes as an RPC would give them; `chain.salt[n]` changes one (a reorganisation), `chain.down` fails reads */
function chainHashes() {
  const chain = { salt: {}, down: false, reads: [] }
  chain.blockHash = async (n, opts) => {
    chain.reads.push({ n, fresh: opts?.fresh === true })
    if (chain.down) throw Error('RPC down')
    return hashOf(n, chain.salt[n] ?? 'a')
  }
  return chain
}

const scanner = (items = ROWS, extra = {}) => ({ ...emptyLabs(c), items, scannedThrough: 100, head: 105, backfilled: true, lastScanAt: 1, lastSuccessAt: 1, ...extra })
const get = (path, s, extra) => labsIndexRoute(new URL(`http://x${path}`), c, s, 1, extra)
/** Every page of `path` from the first, following `page.next`; `between(i)` runs after page i */
async function walk(path, s, extra, between = () => {}) {
  const pages = []
  let r = await get(path, s, extra)
  for (;;) {
    assert.equal(r.status, 200, JSON.stringify(r.body))
    pages.push(r.body)
    await between(pages.length)
    if (!r.body.page.next) return pages
    r = await get(`/labs/activity?limit=${new URL(`http://x${path}`).searchParams.get('limit')}&cursor=${r.body.page.next}`, s, extra)
  }
}
const ids = (pages) => pages.flatMap((p) => p.items.map((i) => i.id))

test('Ponder pages: every row once, in order, across a block split between pages; next only while rows remain', async () => {
  const p = await fakePonder()
  try {
    const ponder = await createPonder(p.url)
    const chain = chainHashes()
    const pages = await walk('/labs/activity?limit=2', scanner(), { ponder, blockHash: chain.blockHash })
    assert.deepEqual(ids(pages), ROWS.map((r) => r.id))
    assert.deepEqual(pages.map((x) => x.items.length), [2, 2, 2])
    assert.ok(pages.every((x) => x.page.block === 100 && x.coverage.source === 'ponder'))
    // The last page holds exactly the last rows: no cursor to an empty page
    assert.equal(pages.at(-1).page.next, null)
    // The cursor carries the first page's block hash; later pages read it afresh and compare
    const cur = decodeCursor(pages[0].page.next)
    assert.deepEqual({ b: cur.b, h: cur.h, at: cur.at }, { b: 100, h: hashOf(100), at: [100, 2] })
    assert.ok(pages.slice(1).every((x) => x.page.reorgChecked === true))
    assert.ok(chain.reads.filter((r) => r.fresh).length >= 2)
    // A later page asks Ponder at the first page's block, from the last item's position
    const later = p.state.asked.filter((u) => u.searchParams.get('before'))
    assert.deepEqual(later.map((u) => [u.searchParams.get('toBlock'), u.searchParams.get('before'), u.searchParams.get('limit')]), [['100', '100:2', '3'], ['100', '99:5', '3']])
  } finally {
    p.close()
  }
})

test('rows indexed between pages neither shift nor repeat a page: the walk ends with exactly the first page’s rows', async () => {
  const p = await fakePonder()
  try {
    const ponder = await createPonder(p.url)
    const extra = { ponder, blockHash: chainHashes().blockHash }
    const arrive = async () => {
      p.state.block += 1
      p.state.rows.unshift(row('syntheticBook', 'Filled', p.state.block, 0), row('syntheticBook', 'Filled', p.state.block, 1))
      p.state.rows.sort(byPosition)
      // A client that reads Ponder's progress afresh (one reading is shared for FRESH_PROGRESS_MS): it is now ahead
      extra.ponder = await createPonder(p.url)
    }
    const pages = await walk('/labs/activity?limit=2', scanner(), extra, arrive)
    assert.deepEqual(ids(pages), ROWS.map((r) => r.id))
    assert.ok(pages.every((x) => x.page.block === 100))
    // A new first page sees them
    const fresh = await get('/labs/activity?limit=50', scanner(), { ponder: await createPonder(p.url) })
    assert.equal(fresh.body.items.length, ROWS.length + 6)
    assert.equal(fresh.body.page.block, 103)
  } finally {
    p.close()
  }
})

test('a chain reorganised at or below the first page’s block fails the cursor with 409; an unreadable hash is served unchecked', async () => {
  const p = await fakePonder()
  try {
    const ponder = await createPonder(p.url)
    const chain = chainHashes()
    const first = await get('/labs/activity?limit=2', scanner(), { ponder, blockHash: chain.blockHash })
    chain.salt[100] = 'b'
    const r = await get(`/labs/activity?limit=2&cursor=${first.body.page.next}`, scanner(), { ponder, blockHash: chain.blockHash })
    assert.equal(r.status, 409)
    assert.equal(r.body.code, 'cursor_reorged')
    assert.match(r.body.error, /start again from the first page/)
    chain.salt[100] = 'a'
    chain.down = true
    const unchecked = await get(`/labs/activity?limit=2&cursor=${first.body.page.next}`, scanner(), { ponder, blockHash: chain.blockHash })
    assert.equal(unchecked.status, 200)
    assert.equal(unchecked.body.page.reorgChecked, false)
    // A first page whose block hash could not be read still pages; its cursor says it cannot be checked
    const blind = await get('/labs/activity?limit=2', scanner(), { ponder, blockHash: chain.blockHash })
    assert.equal(decodeCursor(blind.body.page.next).h, null)
    chain.down = false
    const later = await get(`/labs/activity?limit=2&cursor=${blind.body.page.next}`, scanner(), { ponder, blockHash: chain.blockHash })
    assert.equal(later.body.page.reorgChecked, false)
  } finally {
    p.close()
  }
})

test('a cursor keeps its first page’s filters; other filters, or a cursor this server did not make, are a 400', async () => {
  const s = scanner()
  const first = await get(`/labs/activity?limit=1&account=${A}`, s, {})
  assert.equal(first.body.items[0].account, A)
  const pages = await walk(`/labs/activity?limit=1&account=${A}`, s, {})
  assert.deepEqual(ids(pages), ROWS.filter((r) => r.account === A).map((r) => r.id))
  // The same filters beside the cursor are fine; others are refused
  const same = await get(`/labs/activity?limit=1&account=${A}&cursor=${first.body.page.next}`, s, {})
  assert.equal(same.status, 200)
  for (const [path, error] of [
    [`/labs/activity?limit=1&experiment=syntheticBook&cursor=${first.body.page.next}`, /belongs to other filters/],
    ['/labs/activity?limit=1&cursor=nope', /not one this server gave/],
    [`/labs/activity?cursor=${encodeCursor({ b: 10, h: null, at: [11, 0], f: {} })}`, /not one this server gave/],
    [`/labs/activity?cursor=${Buffer.from(JSON.stringify({ v: 1, b: 10, h: null, at: [9, 0], f: { experiment: 'x' } })).toString('base64url')}`, /not one this server gave/],
  ]) {
    const r = await get(path, s, {})
    assert.equal(r.status, 400, path)
    assert.match(r.body.error, error, path)
  }
})

test('switched to own, the scanner pages the same way, cut at how far it has read', async () => {
  const pages = await walk('/labs/activity?limit=4', scanner(), {})
  assert.deepEqual(ids(pages), ROWS.map((r) => r.id))
  assert.deepEqual(pages.map((x) => x.page.block), [100, 100])
  assert.ok(pages.every((x) => x.coverage.source === 'own'))
})

test('a later page Ponder has not reached (restored older) comes from the scanner, or is a 503 when the scanner has not read to it either', async () => {
  const p = await fakePonder()
  try {
    const ponder = await createPonder(p.url)
    const first = await get('/labs/activity?limit=2', scanner(), { ponder })
    p.state.block = 90
    const ponder2 = await createPonder(p.url)
    const r = await get(`/labs/activity?limit=2&cursor=${first.body.page.next}`, scanner(), { ponder: ponder2 })
    assert.equal(r.status, 200)
    assert.equal(r.body.coverage.source, 'own')
    assert.match(r.body.coverage.sourceFallback, /indexed to block 90, before this page's block 100/)
    assert.deepEqual(r.body.items.map((i) => i.id), ROWS.slice(2, 4).map((i) => i.id))
    // A scanner that has read only to block 98 cannot answer from block 100:2 down either
    const behind = await get(`/labs/activity?limit=2&cursor=${first.body.page.next}`, scanner(ROWS.filter((i) => i.block <= 98), { scannedThrough: 98 }), { ponder: await createPonder(p.url) })
    assert.equal(behind.status, 503)
  } finally {
    p.close()
  }
})

test('a trimmed scanner that runs out of rows answers partial with no cursor: it cannot say what lies beyond', async () => {
  const s = scanner(ROWS.slice(0, 5), { trimmed: true })
  const first = await get('/labs/activity?limit=3', s, {})
  assert.equal(first.body.page.next !== null, true)
  const second = await get(`/labs/activity?limit=3&cursor=${first.body.page.next}`, s, {})
  assert.equal(second.status, 200)
  assert.equal(second.body.coverage.partial, true)
  assert.equal(second.body.page.next, null)
  assert.deepEqual(second.body.items.map((i) => i.id), ROWS.slice(3, 5).map((i) => i.id))
})
