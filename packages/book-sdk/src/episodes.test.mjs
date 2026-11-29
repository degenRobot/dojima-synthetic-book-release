import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deriveEpisodes, episodeRow, episodeTotals, plainEpisode } from './episodes.mjs'

const W = 10n ** 18n
const T = '0x00000000000000000000000000000000000000aa'
const U = '0x00000000000000000000000000000000000000bb'
const K = '0x00000000000000000000000000000000000000cc'
const META = { chainId: 11155931, book: '0xB070893EC0a416AC72ddD77D226f9513B327B1f1', market: 'ETH' }
const SRC = { queue: 0, resting: 1, market: 2 }

// Each helper returns one activity row as Ponder stores it: raw args, numbers as decimal strings
const row = (event, block, logIndex, tx, args) => episodeRow({ event, block, logIndex, tx, args })
const fill = (block, logIndex, tx, delta, newSize, source, trader = T, price = 1800n * W) =>
  row('Filled', block, logIndex, tx, { trader, sizeDelta: String(delta), price: String(price), newSize: String(newSize), realizedPnl: '0', fee: String(W / 100n), source: String(SRC[source]) })
const liquidated = (block, logIndex, tx, size, equity, trader = T) =>
  row('Liquidated', block, logIndex, tx, { trader, liquidator: K, size: String(size), equity: String(equity), reward: String(W / 10n) })
const liqQueued = (block, logIndex, tx, size, trader = T) => row('LiquidationQueued', block, logIndex, tx, { trader, liquidator: K, size: String(size) })
const queued = (block, logIndex, tx, size, trader = T) => row('Queued', block, logIndex, tx, { trader, size: String(size) })
const cancelled = (block, logIndex, tx, size, trader = T) => row('QueueCancelled', block, logIndex, tx, { trader, size: String(size) })
const badDebt = (block, logIndex, tx, amount, trader = T) => row('BadDebt', block, logIndex, tx, { trader, amount: String(amount) })
const deposit = (block, logIndex, tx, amount, trader = T) => row('MarginDeposited', block, logIndex, tx, { trader, amount: String(amount) })

test('immediate completion: one liquidation closes the whole position in one transaction', () => {
  const rows = [fill(100, 0, '0xopen', W, W, 'resting'), badDebt(200, 3, '0xliq', W / 2n), fill(200, 4, '0xliq', -W, 0n, 'market'), liquidated(200, 5, '0xliq', W, -W / 10n)]
  const [e, ...rest] = deriveEpisodes(rows, META)
  assert.equal(rest.length, 0)
  assert.equal(e.key, `11155931:${META.book.toLowerCase()}:${T}:0xopen:0:1`)
  assert.equal(e.status, 'completed')
  assert.equal(e.lifecycle.openKnown, true)
  assert.equal(e.sizeAtStart, W)
  assert.equal(e.long, true)
  assert.equal(e.attempts.length, 1)
  assert.equal(e.attempts[0].kind, 'market')
  assert.equal(e.attempts[0].equity, -W / 10n)
  assert.equal(e.fills.length, 1)
  assert.equal(e.badDebt, W / 2n)
  assert.equal(e.endBlock, 200n)
  const t = episodeTotals(e)
  assert.equal(t.closed, W)
  assert.equal(t.reward, W / 10n)
})

test('partial completion: two liquidation transactions on one lifecycle are one episode with two attempts', () => {
  const rows = [
    fill(100, 0, '0xopen', 2n * W, 2n * W, 'resting'),
    fill(200, 1, '0xliq1', -W, W, 'market'),
    liquidated(200, 2, '0xliq1', W, W / 100n),
    fill(205, 1, '0xliq2', -W, 0n, 'market'),
    liquidated(205, 2, '0xliq2', W, W / 200n),
  ]
  const eps = deriveEpisodes(rows, META)
  assert.equal(eps.length, 1)
  assert.equal(eps[0].status, 'completed')
  assert.deepEqual(eps[0].attempts.map((a) => a.tx), ['0xliq1', '0xliq2'])
  assert.equal(eps[0].sizeAtStart, 2n * W)
})

test('a partial liquidation that is not finished stays partial, with the size left', () => {
  const rows = [fill(100, 0, '0xopen', 2n * W, 2n * W, 'resting'), fill(200, 1, '0xliq1', -W, W, 'market'), liquidated(200, 2, '0xliq1', W, 0n)]
  const [e] = deriveEpisodes(rows, META)
  assert.equal(e.status, 'partial')
  assert.equal(e.sizeLeft, W)
  assert.equal(e.endBlock, null)
})

test('the trader stepping in closes the episode; the next liquidation is episode 2 of the same lifecycle', () => {
  const rows = [
    fill(100, 0, '0xopen', 3n * W, 3n * W, 'resting'),
    fill(200, 1, '0xliq1', -W, 2n * W, 'market'),
    liquidated(200, 2, '0xliq1', W, 0n),
    fill(300, 0, '0xown', -W, W, 'market'), // the trader's own closeAtMarket
    fill(400, 1, '0xliq2', -W, 0n, 'market'),
    liquidated(400, 2, '0xliq2', W, 0n),
  ]
  const [a, b] = deriveEpisodes(rows, META)
  assert.equal(a.status, 'intervened')
  assert.equal(a.endBlock, 300n)
  assert.equal(b.n, 2)
  assert.equal(b.status, 'completed')
  assert.equal(b.key.split(':').at(-1), '2')
  assert.equal(a.lifecycle.open, b.lifecycle.open)
})

test('a margin top-up ends the episode', () => {
  const rows = [fill(100, 0, '0xopen', 2n * W, 2n * W, 'resting'), fill(200, 1, '0xliq1', -W, W, 'market'), liquidated(200, 2, '0xliq1', W, 0n), deposit(210, 0, '0xdep', 10n * W)]
  const [e] = deriveEpisodes(rows, META)
  assert.equal(e.status, 'topped-up')
  assert.equal(e.endBlock, 210n)
})

test('the trader’s own queued order settling inside the liquidation transaction is not the liquidation’s', () => {
  // _liquidate calls _sync first: the trader's own queued close settles as a Resting fill, then the liquidation sells
  const rows = [
    fill(100, 0, '0xopen', 2n * W, 2n * W, 'resting'),
    queued(150, 0, '0xq', -W / 2n),
    fill(200, 0, '0xliq', -W / 2n, (3n * W) / 2n, 'resting'),
    fill(200, 2, '0xliq', (-3n * W) / 2n, 0n, 'market'),
    liquidated(200, 3, '0xliq', (3n * W) / 2n, 0n),
  ]
  const [e] = deriveEpisodes(rows, META)
  assert.equal(e.fills.length, 1)
  assert.equal(e.fills[0].source, 'market')
  assert.equal(e.sizeAtStart, (3n * W) / 2n)
  assert.equal(e.unattributed, 0n)
})

test('queued close completed later at market: the queue fills it partly, then liquidate finishes it', () => {
  const rows = [
    fill(100, 0, '0xopen', 2n * W, 2n * W, 'resting'),
    // liquidateToQueue: nobody waiting, the whole close goes to the front of the queue
    queued(200, 0, '0xlq', -2n * W),
    liqQueued(200, 1, '0xlq', -2n * W),
    // RISEx fills half of the resting order; the next state-changing call settles it
    fill(230, 0, '0xtend', -W, W, 'resting'),
    // timeout: liquidate drops the queued rest and sells it on RISEx
    cancelled(260, 0, '0xliq', -W),
    fill(260, 1, '0xliq', -W, 0n, 'market'),
    liquidated(260, 2, '0xliq', W, 0n),
  ]
  const eps = deriveEpisodes(rows, META)
  assert.equal(eps.length, 1)
  const [e] = eps
  assert.equal(e.status, 'completed')
  assert.deepEqual(e.attempts.map((a) => a.kind), ['queue-wait', 'market'])
  assert.deepEqual(e.fills.map((f) => `${f.source}:${f.via}`), ['resting:queue', 'market:liquidate'])
  assert.equal(e.sizeAtStart, 2n * W)
  assert.equal(e.startBlock, 200n)
})

test('a queued liquidation that still waits is reported as queued', () => {
  const rows = [fill(100, 0, '0xopen', 2n * W, 2n * W, 'resting'), queued(200, 0, '0xlq', -2n * W), liqQueued(200, 1, '0xlq', -2n * W), fill(230, 0, '0xm', -W, W, 'queue')]
  const [e] = deriveEpisodes(rows, META)
  assert.equal(e.status, 'queued')
  assert.equal(e.fills.length, 1)
})

test('closeAtMarket while a liquidation waits drops the entry; its fills are the trader’s, not the liquidation’s', () => {
  const rows = [
    fill(100, 0, '0xopen', 2n * W, 2n * W, 'resting'),
    queued(200, 0, '0xlq', -2n * W),
    liqQueued(200, 1, '0xlq', -2n * W),
    cancelled(250, 0, '0xcam', -2n * W),
    fill(250, 1, '0xcam', -2n * W, 0n, 'queue'),
  ]
  const [e] = deriveEpisodes(rows, META)
  assert.equal(e.status, 'intervened')
  assert.equal(e.fills.length, 0)
})

test('missing historical state: a position opened before the indexed history gets an unknown open, never another fill', () => {
  const rows = [fill(500, 3, '0xclose1', -W, W, 'market'), liquidated(500, 4, '0xclose1', W, 0n), fill(510, 1, '0xliq2', -W, 0n, 'market'), liquidated(510, 2, '0xliq2', W, 0n)]
  const [e] = deriveEpisodes(rows, META)
  assert.equal(e.lifecycle.openKnown, false)
  assert.equal(e.lifecycle.open, 'u500:3')
  assert.equal(e.status, 'completed')
})

test('a liquidation with no fills in view records the missing size as unattributed', () => {
  const [e] = deriveEpisodes([liquidated(500, 4, '0xliq', W, 0n)], META)
  assert.equal(e.unattributed, W)
  assert.equal(e.lifecycle.openKnown, false)
})

test('two lifecycles of one trader, and two traders in one transaction, never share a key', () => {
  const rows = [
    fill(100, 0, '0xo1', W, W, 'resting'),
    fill(110, 0, '0xl1', -W, 0n, 'market'),
    liquidated(110, 1, '0xl1', W, 0n),
    fill(120, 0, '0xo2', W, W, 'resting'),
    fill(120, 1, '0xo2', W, W, 'resting', U),
    fill(130, 0, '0xl2', -W, 0n, 'market'),
    liquidated(130, 1, '0xl2', W, 0n),
    fill(130, 2, '0xl2', -W, 0n, 'market', U),
    liquidated(130, 3, '0xl2', W, 0n, U),
  ]
  const eps = deriveEpisodes(rows, META)
  assert.equal(eps.length, 3)
  assert.equal(new Set(eps.map((e) => e.key)).size, 3)
  assert.ok(eps.every((e) => e.status === 'completed'))
})

test('rebuilding from shuffled rows gives the same episodes (nothing depends on arrival order or a restart)', () => {
  const rows = [
    fill(100, 0, '0xopen', 2n * W, 2n * W, 'resting'),
    fill(200, 1, '0xliq1', -W, W, 'market'),
    liquidated(200, 2, '0xliq1', W, 0n),
    fill(205, 1, '0xliq2', -W, 0n, 'market'),
    liquidated(205, 2, '0xliq2', W, 0n),
  ]
  const a = JSON.stringify(deriveEpisodes(rows, META).map(plainEpisode))
  const b = JSON.stringify(deriveEpisodes([...rows].reverse(), META).map(plainEpisode))
  assert.equal(a, b)
})

test('a real ETH episode on RISE testnet: trader 0x17bA…e0D6, opened at block 60,099,660, liquidated in block 60,100,314', () => {
  // The book's own logs (tx hashes and log indexes as on chain); from the testnet record
  const trader = '0x17bA6aF47eE929c18cde3eF704A24462841Ce0D6'
  const open = '0x46f53fc73ffc30036648b4193b39d9509c1ea3385fb30ca7d1bf8aa251eb3dd6'
  const liq = '0xeef2f43c66f8b52fac89c091612e37476a1c569a66e3799ac92cf058af2679f8'
  const rows = [
    row('Filled', 60_099_660, 327, open, { trader, sizeDelta: '300000000000000000', price: '1667390000000000000000', newSize: '300000000000000000', realizedPnl: '0', fee: '250108500000000000', source: '1' }),
    row('BadDebt', 60_100_314, 324, liq, { trader, amount: '696227934660999928' }),
    row('Filled', 60_100_314, 325, liq, { trader, sizeDelta: '-300000000000000000', price: '1658788176000000000000', newSize: '0', realizedPnl: '-2580547200000000000', fee: '0', source: '2' }),
    row('Liquidated', 60_100_314, 326, liq, { trader, liquidator: '0x21Dca5A06cd7efc8ea3a113FaB02310d6a10f501', size: '300000000000000000', equity: '-25615290462676886', reward: '0' }),
  ]
  const [e, ...rest] = deriveEpisodes(rows, META)
  assert.equal(rest.length, 0)
  assert.equal(e.key, `11155931:${META.book.toLowerCase()}:${trader.toLowerCase()}:${open}:327:1`)
  assert.equal(e.status, 'completed')
  assert.equal(e.startBlock, 60_100_314n)
  assert.equal(e.badDebt, 696_227_934_660_999_928n)
  assert.equal(e.attempts[0].equity, -25_615_290_462_676_886n)
  assert.equal(episodeTotals(e).price, 1_658_788_176_000_000_000_000n)
})
