import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deriveEpisodes, episodeRow, plainEpisode } from '@dojima/book-sdk/episodes'
import { crossingBound, delayRange, episodeCosts, episodeFiles, episodesRoute, joinLegs, presentEpisode, readLegs, routeOf, settingsAt } from './book/episodes.mjs'
import { distributions } from './scripts/episodes-export.mjs'
import { labsStateRoute } from './labs-state.mjs'

const W = 10n ** 18n
const T = '0x00000000000000000000000000000000000000Aa'
const K = '0x00000000000000000000000000000000000000cc'
const BOOK = '0xb070893EC0a416AC72ddD77D226f9513B327B1f1'
const META = { chainId: 11155931, book: BOOK, market: 'ETH' }
const SRC = { queue: 0, resting: 1, market: 2 }
const row = (event, block, logIndex, tx, args) => episodeRow({ event, block, logIndex, tx, args })
const fill = (block, logIndex, tx, delta, newSize, source, price = 1800n * W) =>
  row('Filled', block, logIndex, tx, { trader: T, sizeDelta: String(delta), price: String(price), newSize: String(newSize), realizedPnl: '0', fee: '0', source: String(SRC[source]) })
const liquidated = (block, logIndex, tx, size, equity) => row('Liquidated', block, logIndex, tx, { trader: T, liquidator: K, size: String(size), equity: String(equity), reward: '0' })
const badDebt = (block, logIndex, tx, amount) => row('BadDebt', block, logIndex, tx, { trader: T, amount: String(amount) })
const chain = (rows) => deriveEpisodes(rows, META).map(plainEpisode)
const SETTINGS = [{ event: 'ParamsSet', block: '50', logIndex: 0, args: { params: { maintenanceBps: '10', liquidationRewardBps: '50', maxLeverage: '500' } } }, { event: 'TradeFeeSet', block: '60', logIndex: 0, args: { bps: '5' } }]

const leg = (first, opts = {}) => ({
  id: `11155931:${BOOK.toLowerCase()}:${T.toLowerCase()}:${first}`,
  trader: T,
  first: { block: String(first), blockExact: opts.exact ?? true, blockAtMost: opts.atMost ?? null, t: 0, at: opts.at ?? 1_000, mark: opts.mark ?? null, size: String(opts.size ?? W), equity: '0', marginBps: '0', maintenanceBps: 10 },
  lastHealthyBlock: opts.lastHealthy === undefined ? String(first - 1) : opts.lastHealthy,
  readGapBlocks: opts.lastHealthy === null ? null : 1,
  attempts: opts.attempts ?? [],
  closed: opts.closed ?? null,
  lane: 'book',
  route: 'market',
  settings: { route: 'market' },
  implementation: '0x00000000000000000000000000000000000000c0',
})

test('a keeper leg joins the episode it observed: the bound, the delays and the attempt matched by hash', () => {
  const eps = chain([fill(100, 0, '0xopen', W, W, 'resting'), fill(201, 1, '0xliq', -W, 0n, 'market'), liquidated(201, 2, '0xliq', W, W / 10n)])
  const l = leg(200, { at: 1_000, attempts: [{ fn: 'liquidate', block: '200', at: 1_450, outcome: 'confirmed', hash: '0xliq', receiptBlock: '201' }] })
  const { legsOf, observedOnly } = joinLegs(eps, [l])
  assert.equal(observedOnly.length, 0)
  assert.equal(legsOf.get(eps[0].key).length, 1)
  const bound = crossingBound(eps[0], [l])
  assert.deepEqual(bound, { source: 'keeper', lower: '199', upper: '200', widthBlocks: 1 })
  assert.deepEqual(delayRange(bound, '201'), { minBlocks: 1, maxBlocks: 1 })
})

test('partial, healthy, below again: both legs belong to the one episode, none is observed-only', () => {
  const eps = chain([
    fill(100, 0, '0xopen', 2n * W, 2n * W, 'resting'),
    fill(201, 1, '0xl1', -W, W, 'market'),
    liquidated(201, 2, '0xl1', W, 0n),
    fill(301, 1, '0xl2', -W, 0n, 'market'),
    liquidated(301, 2, '0xl2', W, 0n),
  ])
  const { legsOf, observedOnly } = joinLegs(eps, [leg(200, { closed: { block: '210', reason: 'healthy' } }), leg(300)])
  assert.equal(eps.length, 1)
  assert.equal(observedOnly.length, 0)
  assert.equal(legsOf.get(eps[0].key).length, 2)
})

test('a liquidation by someone else one block before the keeper’s first read still joins its episode', () => {
  const eps = chain([fill(100, 0, '0xopen', W, W, 'resting'), fill(200, 1, '0xother', -W, 0n, 'market'), liquidated(200, 2, '0xother', W, 0n)])
  const { legsOf, observedOnly } = joinLegs(eps, [leg(200, { lastHealthy: '199' })])
  assert.equal(observedOnly.length, 0)
  assert.equal(legsOf.get(eps[0].key).length, 1)
})

test('a page boundary inside a lifecycle: a leg of episode 1 never joins episode 2', () => {
  const eps = chain([
    fill(100, 0, '0xopen', 3n * W, 3n * W, 'resting'),
    fill(201, 1, '0xl1', -W, 2n * W, 'market'),
    liquidated(201, 2, '0xl1', W, 0n),
    fill(250, 0, '0xown', -W, W, 'market'),
    fill(301, 1, '0xl2', -W, 0n, 'market'),
    liquidated(301, 2, '0xl2', W, 0n),
  ])
  assert.deepEqual(eps.map((e) => e.stretchFrom), ['100', '250'])
  // the newest page holds only episode 2; the keeper's legs are one per episode
  const { legsOf, observedOnly } = joinLegs([eps[1]], [leg(200), leg(290)])
  assert.deepEqual(legsOf.get(eps[1].key).map((l) => l.first.block), ['290'])
  assert.deepEqual(observedOnly.map((l) => l.first.block), ['200'], 'its episode is on another page')
  assert.equal(crossingBound(eps[1], legsOf.get(eps[1].key)).upper, '290')
})

test('refused with nothing on chain: the leg is reported observed-only under its own id', () => {
  const eps = chain([fill(100, 0, '0xopen', W, W, 'resting')])
  const l = leg(150, { attempts: [{ fn: 'liquidate', block: '150', at: 1, outcome: 'refused', revert: 'NothingFilled', count: 12, lastBlock: '170' }] })
  const { observedOnly } = joinLegs(eps, [l])
  assert.equal(eps.length, 0)
  assert.deepEqual(observedOnly.map((x) => x.id), [l.id])
})

test('a leg after the earlier episode ended belongs to the next episode of the lifecycle', () => {
  const eps = chain([
    fill(100, 0, '0xopen', 3n * W, 3n * W, 'resting'),
    fill(201, 1, '0xl1', -W, 2n * W, 'market'),
    liquidated(201, 2, '0xl1', W, 0n),
    fill(250, 0, '0xown', -W, W, 'market'),
    fill(301, 1, '0xl2', -W, 0n, 'market'),
    liquidated(301, 2, '0xl2', W, 0n),
  ])
  const { legsOf } = joinLegs(eps, [leg(290)])
  assert.equal(legsOf.get(eps[0].key).length, 0)
  assert.equal(legsOf.get(eps[1].key).length, 1)
})

test('the bound comes from the earliest leg: restart, partial liquidation, recovery, then a second leg', () => {
  const eps = chain([
    fill(100, 0, '0xopen', 2n * W, 2n * W, 'resting'),
    fill(201, 1, '0xl1', -W, W, 'market'),
    liquidated(201, 2, '0xl1', W, 0n),
    fill(301, 1, '0xl2', -W, 0n, 'market'),
    liquidated(301, 2, '0xl2', W, 0n),
  ])
  // the keeper restarted while the trader was below: its first leg has no healthy read; after the partial liquidation
  // the trader recovered, and the second leg has one. The earlier leg decides the bound
  const first = leg(200, { lastHealthy: null, closed: { block: '210', reason: 'healthy' } })
  const second = leg(300, { lastHealthy: '290' })
  const bound = crossingBound(eps[0], [second, first])
  assert.deepEqual(bound, { source: 'keeper-open-below', lower: '100', upper: '200', widthBlocks: 100 })
  // an inexact first read takes the next pass's head as its upper end, and none at all leaves it unknown
  assert.equal(crossingBound(eps[0], [leg(200, { exact: false, atMost: '202' })]).upper, '202')
  const open = crossingBound(eps[0], [leg(200, { exact: false })])
  assert.equal(open.upper, null)
  assert.equal(delayRange(open, '301'), null)
})

test('missing historical state: no leg and an unknown open give a bound with no lower end, never a guess', () => {
  const eps = chain([fill(500, 3, '0xl', -W, 0n, 'market'), liquidated(500, 4, '0xl', W, 0n)])
  const bound = crossingBound(eps[0], [])
  assert.deepEqual(bound, { source: 'none', lower: null, upper: '500', widthBlocks: null })
  assert.deepEqual(delayRange(bound, '500'), { minBlocks: 0, maxBlocks: null })
})

test('costs: execution against the mark is signed, Resting fills are left out, bad debt is beside the terms', () => {
  // A 1-unit long: half matched at mid above mark (favourable), half sold on RISEx 2 under mark, with 0.3 bad debt
  const eps = chain([
    fill(100, 0, '0xopen', W, W, 'resting'),
    fill(200, 1, '0xliq', -W / 2n, W / 2n, 'queue', 1801n * W),
    badDebt(200, 2, '0xliq', (3n * W) / 10n),
    fill(200, 3, '0xliq', -W / 2n, 0n, 'market', 1798n * W),
    liquidated(200, 4, '0xliq', W, W / 10n),
  ])
  const c = episodeCosts(eps[0], { marks: new Map([['200', String(1800n * W)]]), maintenanceBps: 10 })
  assert.equal(c.notionalAtFirst, String(1800n * W))
  assert.equal(c.executionCost, String(W / 2n)) // -0.5 for the match above mark, +1 for the sale under it
  assert.equal(c.observed.badDebt, String((3n * W) / 10n))
  // the line was 1.8 (10 bp of 1,800 on the whole unit, measured before the log's own fills); equity there was 0.1
  assert.equal(c.lineOvershoot, String((17n * W) / 10n))
  assert.equal(c.lineOvershootBps, 9.44)
  assert.equal(c.sizeAtFirstLiquidation, String(W))
  assert.equal(c.waitDrift, '0')
  // without a mark the terms that need one are null, never zero
  const blind = episodeCosts(eps[0], { maintenanceBps: 10 })
  assert.equal(blind.executionCost, null)
  assert.equal(blind.lineOvershoot, null)
  // a Resting fill alone gives no execution term
  const resting = chain([fill(100, 0, '0xopen', W, W, 'resting'), row('Queued', 200, 0, '0xlq', { trader: T, size: String(-W) }), row('LiquidationQueued', 200, 1, '0xlq', { trader: T, liquidator: K, size: String(-W) }), fill(230, 0, '0xt', -W, 0n, 'resting', 1790n * W)])
  const rc = episodeCosts(resting[0], { marks: new Map([['200', String(1800n * W)], ['230', String(1795n * W)]]), maintenanceBps: 10 })
  assert.equal(rc.executionCost, '0')
  assert.equal(rc.waitDrift, String(5n * W)) // the mark fell 5 while the close waited
})

test('queue route: overshoot is taken at the first Liquidated, on the size left after the queue fills, at that block’s mark', () => {
  const eps = chain([
    fill(100, 0, '0xopen', 2n * W, 2n * W, 'resting'),
    row('Queued', 200, 0, '0xlq', { trader: T, size: String(-2n * W) }),
    row('LiquidationQueued', 200, 1, '0xlq', { trader: T, liquidator: K, size: String(-2n * W) }),
    fill(230, 0, '0xt', -W, W, 'resting', 1790n * W),
    row('QueueCancelled', 260, 0, '0xliq', { trader: T, size: String(-W) }),
    fill(260, 1, '0xliq', -W, 0n, 'market', 1770n * W),
    liquidated(260, 2, '0xliq', W, -W),
  ])
  const c = episodeCosts(eps[0], { marks: new Map([['200', String(1800n * W)], ['230', String(1790n * W)], ['260', String(1780n * W)]]), maintenanceBps: 10 })
  // one unit left at 1,780: the line is 1.78 and the equity −1, so 2.78 under the line
  assert.equal(c.sizeAtFirstLiquidation, String(W))
  assert.equal(c.notionalAtFirstLiquidation, String(1780n * W))
  assert.equal(c.notionalAtFirst, String(3600n * W), 'the episode base is the whole position at its first event')
  assert.equal(c.lineOvershoot, String((278n * W) / 100n))
  // a queued close not yet finished has no Liquidated: no overshoot, never one mixed from two moments
  const waiting = chain([fill(100, 0, '0xopen', W, W, 'resting'), row('Queued', 200, 0, '0xlq', { trader: T, size: String(-W) }), row('LiquidationQueued', 200, 1, '0xlq', { trader: T, liquidator: K, size: String(-W) })])
  assert.equal(episodeCosts(waiting[0], { marks: new Map([['200', String(1800n * W)]]), maintenanceBps: 10 }).lineOvershoot, null)
})

test('queue route, 9 through the queue then 1 liquidated: every bp but the overshoot is on the 10, not the 1', () => {
  const eps = chain([
    fill(100, 0, '0xopen', 10n * W, 10n * W, 'resting'),
    row('Queued', 200, 0, '0xlq', { trader: T, size: String(-10n * W) }),
    row('LiquidationQueued', 200, 1, '0xlq', { trader: T, liquidator: K, size: String(-10n * W) }),
    fill(230, 0, '0xt', -9n * W, W, 'resting', 1790n * W),
    row('QueueCancelled', 260, 0, '0xliq', { trader: T, size: String(-W) }),
    badDebt(260, 1, '0xliq', 18n * W),
    fill(260, 2, '0xliq', -W, 0n, 'market', 1770n * W),
    liquidated(260, 3, '0xliq', W, -W),
  ])
  const marks = new Map([['200', String(1800n * W)], ['230', String(1790n * W)], ['260', String(1780n * W)]])
  const c = episodeCosts(eps[0], { marks, maintenanceBps: 10 })
  assert.equal(c.notionalAtFirst, String(18_000n * W))
  // 18 of bad debt on 18,000 is 10 bp; on the 1,780 remainder it would read about 101 bp
  assert.equal(c.observed.badDebtBps, 10)
  // the mark fell 10 over 9 units while they waited: 90 on 18,000 is 50 bp
  assert.equal(c.waitDrift, String(90n * W))
  assert.equal(c.waitDriftBps, 50)
  // the overshoot keeps its own base: 2.78 on 1,780
  assert.equal(c.lineOvershootBps, 15.61)
  const [e] = eps.map((x) => presentEpisode(x, [], SETTINGS))
  const d = distributions([{ ...e, costs: c, costsAtBlockEnd: c }])
  assert.ok(d['queue | $10k and over'], 'bucketed by the whole position')
})

test('route: LiquidationQueued or the keeper’s liquidateToQueue says queue; chain alone cannot tell a full match from market', () => {
  const market = chain([fill(100, 0, '0xopen', W, W, 'resting'), fill(201, 1, '0xliq', -W, 0n, 'queue'), liquidated(201, 2, '0xliq', W, 0n)])[0]
  assert.equal(routeOf(market, market.attempts).evidence, 'chain')
  assert.match(routeOf(market, market.attempts).note, /matched in full/)
  const viaKeeper = presentEpisode(market, [leg(200, { attempts: [{ fn: 'liquidateToQueue', block: '200', at: 1, outcome: 'confirmed', hash: '0xliq' }] })], SETTINGS)
  assert.deepEqual([viaKeeper.route, viaKeeper.evidence], ['queue', 'keeper'])
  assert.equal(viaKeeper.parameters.maintenanceBps, 10, 'settings in force at the first Liquidated')
})

test('export flags how often the boundary rules bite: several attempts or legs, and a deposit under 1 USDC splitting a position', () => {
  const eps = chain([
    fill(100, 0, '0xopen', 3n * W, 3n * W, 'resting'),
    fill(201, 1, '0xl1', -W, 2n * W, 'market'),
    liquidated(201, 2, '0xl1', W, 0n),
    fill(205, 1, '0xl2', -W, W, 'market'),
    liquidated(205, 2, '0xl2', W, 0n),
    row('MarginDeposited', 210, 0, '0xdust', { trader: T, amount: '1' }),
    fill(301, 1, '0xl3', -W, 0n, 'market'),
    liquidated(301, 2, '0xl3', W, 0n),
  ]).map((e) => presentEpisode(e, [], SETTINGS))
  assert.equal(eps.length, 2)
  assert.equal(eps[0].closedBy.amount, '1')
  const d = distributions(eps.map((e) => ({ ...e, costsAtBlockEnd: e.costs })))
  assert.equal(d['market | all sizes'].multiAttemptOrLeg, 1)
  assert.equal(d['market | all sizes'].possibleDustSplit, 1)
})

test('settings in force come from the latest ParamsSet and TradeFeeSet at or before the block', () => {
  assert.deepEqual(settingsAt(SETTINGS, 55), { maintenanceBps: 10, liquidationRewardBps: 50, maxLeverage: 500, tradeFeeBps: null })
  assert.equal(settingsAt(SETTINGS, 60).tradeFeeBps, 5)
  assert.equal(settingsAt(SETTINGS, 40).maintenanceBps, null)
})

test('legs files: parsed from BOOK_EPISODES_FILES and read from the keeper journal shape', () => {
  assert.deepEqual(episodeFiles({ BOOK_EPISODES_FILES: 'ETH=/data/a.json, btc=/data/b.json' }), { ETH: '/data/a.json', BTC: '/data/b.json' })
  const r = readLegs('/x', () => JSON.stringify({ scope: 'book-episodes:1:0xb', pending: {}, state: { open: [leg(5)], closed: [leg(3)] } }))
  assert.equal(r.legs.length, 2)
  assert.equal(r.file.status, 'read')
  const missing = readLegs('/nope', () => {
    throw Object.assign(Error('x'), { code: 'ENOENT' })
  })
  assert.deepEqual(missing, { legs: [], file: { status: 'missing' } })
  assert.equal(readLegs(undefined).file.status, 'not configured')
})

test('GET /labs/book/pool/episodes joins Ponder’s chain episodes with the legs file, and answers 503 without Ponder', async () => {
  const eps = chain([fill(100, 0, '0xopen', W, W, 'resting'), fill(201, 1, '0xliq', -W, 0n, 'market'), liquidated(201, 2, '0xliq', W, W / 10n)])
  const ponder = {
    sources: {},
    get: async (path) => {
      assert.equal(path, '/labs/ponder/book/episodes?market=ETH&limit=200&toBlock=300')
      return { status: 200, body: { market: 'ETH', book: BOOK, coverage: { source: 'ponder', fromBlock: 1, reachedBlock: '300', ready: true }, settings: SETTINGS, episodes: eps, page: { limit: 200, before: null, next: null, total: 1 } } }
    },
  }
  const file = JSON.stringify({ scope: 's', pending: {}, state: { open: [], closed: [leg(200, { mark: String(1800n * W), closed: { block: '201', reason: 'flat' } }), leg(400)] } })
  const ok = (body) => ({ status: 200, body })
  const r = await episodesRoute(new URL('http://x/labs/book/pool/episodes?market=eth&toBlock=300'), { ponder, ok, files: { ETH: '/f' }, read: () => file })
  assert.equal(r.status, 200)
  assert.equal(r.body.counts.episodes, 1)
  assert.equal(r.body.counts.keeperBound, 1)
  assert.equal(r.body.counts.observedOnly, 0, 'the leg past toBlock is out of view')
  const [e] = r.body.episodes
  assert.equal(e.parameters.maintenanceBps, 10)
  assert.equal(e.timing.firstObservedBlock, '200')
  assert.equal(e.timing.firstObservedToFirstLiquidationBlocks, 1)
  assert.equal(r.body.parameters.tradeFeeBps, 5)
  assert.deepEqual(r.body.keeper.routes, ['market'])
  assert.equal((await episodesRoute(new URL('http://x/?market=SOL'), { ponder, ok })).status, 400)
  assert.equal((await episodesRoute(new URL('http://x/?toBlock=x'), { ponder, ok })).status, 400)
  assert.equal((await episodesRoute(new URL('http://x/?limit=0'), { ponder, ok })).status, 400)
  // a partial page cannot say which legs have no episode
  const paged = { get: async () => ({ status: 200, body: { market: 'ETH', book: BOOK, coverage: {}, settings: [], episodes: eps, page: { next: '150' } } }) }
  const p2 = await episodesRoute(new URL('http://x/?market=ETH'), { ponder: paged, ok, files: { ETH: '/f' }, read: () => file })
  assert.equal(p2.body.observedOnly, null)
  assert.equal(p2.body.counts.observedOnly, null)
  assert.equal((await episodesRoute(new URL('http://x/'), { ponder: null, ok })).status, 503)
  const down = { get: async () => ({ status: 503, body: null }) }
  assert.equal((await episodesRoute(new URL('http://x/'), { ponder: down, ok })).status, 503)
})

test('the episodes route is reachable through the labs state router', async () => {
  const s = { scannedThrough: 1, head: 1, backfilled: true, lastScanAt: 1, error: null, items: [] }
  const ponder = { sources: {}, get: async () => ({ status: 200, body: { market: 'BTC', book: BOOK, coverage: {}, settings: [], episodes: [] } }) }
  const r = await labsStateRoute(new URL('http://x/labs/book/pool/episodes?market=BTC'), {}, s, {}, null, null, 2000, ponder)
  assert.equal(r.status, 200)
  assert.equal(r.body.market, 'BTC')
  assert.deepEqual(r.body.episodes, [])
  assert.ok(r.body.coverage, 'the labs coverage block rides along like every /labs route')
})

test('the export reads every page and fails if the pages do not add up to the total', async () => {
  const { allPages } = await import('./scripts/episodes-export.mjs')
  const ep = (n) => ({ key: `k${n}`, startBlock: String(n) })
  const pages = {
    '': { episodes: [ep(5), ep(4)], page: { next: '4', total: 4 }, sources: { chain: { reachedBlock: '900' } } },
    4: { episodes: [ep(3), ep(2)], page: { next: null, total: 4 } },
  }
  const asked = []
  const get = async (url) => {
    const u = new URL(url)
    asked.push(u.search)
    return { ok: true, status: 200, body: pages[u.searchParams.get('before') ?? ''] }
  }
  const r = await allPages('http://api', 'ETH', get)
  assert.deepEqual(r.episodes.map((e) => e.key), ['k2', 'k3', 'k4', 'k5'])
  assert.equal(r.pages, 2)
  assert.match(asked[1], /toBlock=900/, 'later pages are pinned to the block the first page reached')
  pages[4].page.total = 5
  pages[''].page.total = 5
  await assert.rejects(allPages('http://api', 'ETH', get), /pages hold 4 episodes but the route reports 5/)
})
