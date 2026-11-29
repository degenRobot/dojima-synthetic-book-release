import { describe, expect, it } from 'vitest'
import type { Address } from 'viem'
import type { BookState, BookSuite, BookTrader } from '@dojima/book-sdk/state'
import { DEFAULT_LIQUIDATION, DEFAULT_TEND, bookAlerts, inGate, nextMemo, planLiquidation, planTend, restingTick, traderHealth, type LiquidationConfig, type TendConfig, type TraderHealth } from './core'

const WAD = 10n ** 18n
const CENT = 10n ** 16n
const keeper = '0x1111111111111111111111111111111111111111' as Address
const trader = '0x2222222222222222222222222222222222222222' as Address
const suite: BookSuite = {
  book: '0xb070893EC0a416AC72ddD77D226f9513B327B1f1',
  marketId: 2,
  perps: '0x6B3cb699940a1A1814c71b8260a01eaC86f26572',
  collateral: '0x12a62F302E2083bB75D28a4087367580741ad000',
  oracle: '0xb588f71d964a8cDBFA0B4c2A918ccb659a6EF2eA',
  owner: null,
  usdc: null,
  orders: null,
  authority: null,
  orderRouter: null,
  venueRouter: null,
  stepSize: 10n ** 15n,
  stepPrice: CENT,
  minOrderStep: 100n,
  minOrderSize: WAD / 10n,
  venueMaxLeverage: 50,
}
const ready = { ready: true, reason: 'holds RISEx order role 14 with no delay' }
const missing = { ready: false, reason: 'waiting on RISEx order role 14' }
const MARK = 2000n * WAD
const cfg: TendConfig = { repriceBps: 5, repriceTicks: 0n, minIntervalMs: 3000 }
// 5 bps of 2,000 is 1.00
const TOL = WAD

function book(o: Partial<BookState> = {}, queue: Partial<BookState['queue']> = {}, params: Partial<BookState['params']> = {}): BookState {
  const q = { side: 0, waiting: 0n, unsettled: 0n, restingPrice: 0n, ...queue }
  return {
    params: { maxLongOI: 2n * WAD, maxShortOI: 2n * WAD, maxLeverage: 20, maintenanceBps: 250, winFeeBps: 200, liquidationRewardBps: 50, maxMidMarkBps: 100, marketSlippageBps: 100, poolCoverBps: 1000, opensPaused: false, ...params },
    totalShares: 600n * WAD,
    totalCollateral: 200n * WAD,
    netSize: 0n,
    longOI: 0n,
    shortOI: 0n,
    queue: { ...q, total: q.waiting + q.unsettled },
    openOrders: q.restingPrice > 0n ? 1n : 0n,
    mark: MARK,
    index: MARK,
    mid: MARK,
    bid: MARK - 50n * CENT,
    ask: MARK + 50n * CENT,
    restingExpiry: null,
    restingTtlUnits: null,
    venueSize: 0n,
    mirrorGap: 0n,
    tradersPnl: 0n,
    poolValue: 600n * WAD,
    venueEquity: 800n * WAD,
    venueMaintenance: 0n,
    orderRole: null,
    ...o,
  }
}
const longQueue = (o: Partial<BookState> = {}, restingPrice = MARK) => book(o, { side: 1, waiting: WAD / 5n, restingPrice })
const plan = (b: BookState, memo = nextMemo(null, b), last: number | null = null, role: typeof ready | null = ready, now = 10_000) => planTend(b, suite, role, cfg, memo, now, last)

describe('tendOrder plan', () => {
  it('does nothing for an empty queue or a current order', () => {
    expect(plan(book())).toMatchObject({ kind: 'none', reason: 'queue is empty' })
    expect(plan(longQueue())).toMatchObject({ kind: 'none', reason: 'the resting order is current' })
    // moves inside the tolerance change nothing
    expect(plan(longQueue({ mark: MARK + TOL / 2n, mid: MARK - TOL / 2n }), { price: MARK, markAtPlacement: MARK })).toMatchObject({ kind: 'none' })
  })

  it('settles an unsettled fill first, partial or full', () => {
    const partial = book({}, { side: 1, waiting: WAD / 10n, unsettled: WAD / 10n, restingPrice: MARK })
    expect(plan(partial)).toMatchObject({ kind: 'tend', why: 'settle' })
    const full = book({ openOrders: 0n }, { side: -1, waiting: 0n, unsettled: WAD / 5n, restingPrice: MARK })
    expect(plan(full)).toMatchObject({ kind: 'tend', why: 'settle' })
  })

  it('re-prices a resting buy when the mark falls, and a sell when it rises (stale), the other way as mark-moved', () => {
    const placed = { price: MARK, markAtPlacement: MARK }
    expect(plan(longQueue({ mark: MARK - 2n * TOL, mid: MARK }), placed)).toMatchObject({ kind: 'tend', why: 'stale' })
    const shortQueue = book({ mark: MARK + 2n * TOL, mid: MARK }, { side: -1, waiting: WAD / 5n, restingPrice: MARK })
    expect(plan(shortQueue, placed)).toMatchObject({ kind: 'tend', why: 'stale' })
    expect(plan(longQueue({ mark: MARK + 2n * TOL, mid: MARK }), placed)).toMatchObject({ kind: 'tend', why: 'mark-moved' })
  })

  it('a steady gap between mid and mark is not a move: no re-price on every pass', () => {
    // RISEx's mid sits 5 bps over the mark for minutes; the order rests at the mid
    const b = longQueue({ mark: MARK - 5n * TOL, mid: MARK })
    const memo = nextMemo(null, b)
    expect(plan(b, memo)).toMatchObject({ kind: 'none', reason: 'the resting order is current' })
    // a different order price than the memo's: the mark rule waits for the next memo
    expect(plan(b, { price: MARK + 1n, markAtPlacement: MARK })).toMatchObject({ kind: 'none' })
  })

  it('re-prices when the mark has moved since the order was placed, either way', () => {
    // mid and mark sit apart by a steady offset; the move since placement is what counts
    const memo = { price: MARK, markAtPlacement: MARK + 3n * WAD }
    expect(plan(longQueue({ mark: MARK + 3n * WAD + 2n * TOL, mid: MARK }), memo)).toMatchObject({ kind: 'tend', why: 'mark-moved' })
    expect(plan(longQueue({ mark: MARK + 3n * WAD - 2n * TOL, mid: MARK }), memo)).toMatchObject({ kind: 'tend', why: 'stale' })
    expect(plan(longQueue({ mark: MARK + 3n * WAD, mid: MARK }), memo)).toMatchObject({ kind: 'none' })
  })

  it('re-prices when the mid has moved away from the order', () => {
    expect(plan(longQueue({ mid: MARK + 2n * TOL, mark: MARK + 2n * TOL }), { price: MARK, markAtPlacement: MARK + 2n * TOL })).toMatchObject({ kind: 'tend', why: 'mid-moved' })
  })

  it('on a wide book, our own order at the top of its side does not make the mid look moved', () => {
    // Outside bid and ask 2% apart; our buy rests at their mid and is now the best bid, so RISEx's mid sits a quarter
    // of the spread above it for good. Found by review on 14 Nov 2026: the keeper re-placed the same price every pass.
    const ask = MARK + 20n * WAD
    const wide = longQueue({ bid: MARK, ask, mid: MARK + 10n * WAD })
    const memo = nextMemo(null, wide)
    expect(plan(wide, memo)).toMatchObject({ kind: 'none', reason: 'the resting order is current' })
    expect(plan(wide, memo)).toMatchObject({ kind: 'none' })
    // the far side moving is a real move of the mid: half of it reaches the order's price
    expect(plan(longQueue({ bid: MARK, ask: ask + 3n * TOL, mid: MARK + 10n * WAD }), memo)).toMatchObject({ kind: 'tend', why: 'mid-moved' })
    expect(plan(longQueue({ bid: MARK, ask: ask + TOL, mid: MARK + 10n * WAD }), memo)).toMatchObject({ kind: 'none' })
    // someone bids above us: the bid is an outside price again and the plain rule applies
    expect(plan(longQueue({ bid: MARK + 4n * WAD, ask, mid: MARK + 12n * WAD }), memo)).toMatchObject({ kind: 'tend', why: 'mid-moved' })
    // the mark rules are untouched
    expect(plan(longQueue({ bid: MARK, ask, mid: MARK + 10n * WAD, mark: MARK - 2n * TOL }), memo)).toMatchObject({ kind: 'tend', why: 'stale' })
  })

  it('a tick floor widens the tolerance', () => {
    const wide = { ...cfg, repriceTicks: 500n }
    const placed = { price: MARK, markAtPlacement: MARK }
    expect(planTend(longQueue({ mark: MARK - 2n * TOL }), suite, ready, wide, placed, 0, null)).toMatchObject({ kind: 'none' })
    expect(planTend(longQueue({ mark: MARK - 6n * WAD }), suite, ready, wide, placed, 0, null)).toMatchObject({ kind: 'tend', why: 'stale' })
  })

  it('places an order for a queue at or above the minimum with none resting, inside the gate only', () => {
    const waiting = book({}, { side: 1, waiting: WAD / 10n })
    expect(plan(waiting)).toMatchObject({ kind: 'tend', why: 'place' })
    expect(plan(book({}, { side: 1, waiting: WAD / 20n }))).toMatchObject({ kind: 'none', reason: expect.stringMatching(/under RISEx minimum/) })
    // mid 2% from mark: the contract would skip the order, so tendOrder changes nothing
    const pushed = book({ bid: MARK + 40n * WAD, ask: MARK + 41n * WAD }, { side: 1, waiting: WAD / 5n })
    expect(plan(pushed)).toMatchObject({ kind: 'none', reason: expect.stringMatching(/inside the gate/) })
    expect(plan(book({ bid: null }, { side: 1, waiting: WAD / 5n })).kind).toBe('none')
  })

  it('respects the minimum interval and reports a missing order role', () => {
    const due = longQueue({ mark: MARK - 2n * TOL, mid: MARK })
    const placed = { price: MARK, markAtPlacement: MARK }
    expect(plan(due, placed, 9_000)).toMatchObject({ kind: 'wait', why: 'stale', waitMs: 2_000 })
    expect(plan(due, placed, 6_000).kind).toBe('tend')
    const blocked = plan(due, placed, null, missing)
    expect(blocked).toMatchObject({ kind: 'report', blockedBy: [expect.stringMatching(/AccessManagedUnauthorized/)] })
    // an unreadable role does not block
    expect(plan(due, placed, null, null).kind).toBe('tend')
  })

  it('needs a mark', () => {
    expect(plan(longQueue({ mark: null }))).toMatchObject({ kind: 'none', reason: 'no mark price' })
  })
})

describe('resting order helpers', () => {
  it('remembers the mark from when a price first appeared, and forgets it when the order goes', () => {
    const first = nextMemo(null, longQueue())
    expect(first).toEqual({ price: MARK, markAtPlacement: MARK, farSide: MARK + 50n * CENT })
    expect(nextMemo(first, longQueue({ mark: MARK + WAD }))).toBe(first)
    expect(nextMemo(first, longQueue({ mark: MARK + WAD }, MARK + WAD))).toEqual({ price: MARK + WAD, markAtPlacement: MARK + WAD, farSide: MARK + 50n * CENT })
    expect(nextMemo(first, book())).toBeNull()
  })
  it('rounds the tick the way the contract does and checks the gate', () => {
    expect(restingTick(true, 100n * CENT, 103n * CENT, CENT)).toBe(101n)
    expect(restingTick(false, 100n * CENT, 103n * CENT, CENT)).toBe(102n)
    expect(restingTick(true, 100n * CENT, 101n * CENT, CENT)).toBe(100n)
    expect(restingTick(false, 100n * CENT, 101n * CENT, CENT)).toBe(101n)
    expect(inGate(MARK + 20n * WAD, MARK, 100)).toBe(true)
    expect(inGate(MARK + 21n * WAD, MARK, 100)).toBe(false)
    expect(inGate(MARK, 0n, 100)).toBe(false)
  })
})

describe('trader health and alerts', () => {
  const row = (o: Partial<BookTrader>): BookTrader => ({ trader, size: WAD, entryPrice: 2000n * WAD, collateral: 100n * WAD, equity: 100n * WAD, liquidatable: false, waiting: 0n, filled: 0n, ...o })
  it('computes margin over notional and never liquidates the caller', () => {
    const [healthy] = traderHealth([row({})], book(), suite, keeper)
    expect(healthy).toMatchObject({ notional: 2000n * WAD, marginBps: 500n, action: 'none' })
    expect(traderHealth([row({ equity: 40n * WAD, liquidatable: true })], book(), suite, keeper)[0]).toMatchObject({ marginBps: 200n, action: 'liquidate' })
    expect(traderHealth([row({ trader: keeper, liquidatable: true })], book(), suite, keeper)[0].action).toBe('self')
    expect(traderHealth([row({ size: 0n })], book(), suite, keeper)).toEqual([])
  })
  it('refreshes a resting order that carries a RISEx expiry before it lapses, and replaces one that has', () => {
    const at = (sec: number) => sec * 1000
    // life of two units, expiring at t=1200: refresh once its last unit starts (t=900), not before
    const two = longQueue({ restingExpiry: 1200n, restingTtlUnits: 2 })
    expect(plan(two, nextMemo(null, two), null, ready, at(899))).toMatchObject({ kind: 'none' })
    expect(plan(two, nextMemo(null, two), null, ready, at(900))).toMatchObject({ kind: 'tend', why: 'expiring' })
    expect(plan(two, nextMemo(null, two), null, ready, at(5000))).toMatchObject({ kind: 'tend', why: 'expiring' })
    // longer lives also refresh only in the last unit, not one unit after placement
    for (const units of [3, 6]) {
      const long = longQueue({ restingExpiry: 3000n, restingTtlUnits: units })
      expect(plan(long, nextMemo(null, long), null, ready, at(3000 - units * 300 + 300))).toMatchObject({ kind: 'none' })
      expect(plan(long, nextMemo(null, long), null, ready, at(2699))).toMatchObject({ kind: 'none' })
      expect(plan(long, nextMemo(null, long), null, ready, at(2700))).toMatchObject({ kind: 'tend', why: 'expiring' })
    }
    // life of one unit: nothing to gain by refreshing early, so only once it has expired
    const one = longQueue({ restingExpiry: 1200n, restingTtlUnits: 1 })
    expect(plan(one, nextMemo(null, one), null, ready, at(1199))).toMatchObject({ kind: 'none' })
    expect(plan(one, nextMemo(null, one), null, ready, at(1200))).toMatchObject({ kind: 'tend', why: 'expiring' })
    // no expiry on the order, or a contract without the feature: never
    expect(plan(longQueue({ restingExpiry: 0n, restingTtlUnits: 0 }), undefined, null, ready, at(9e9))).toMatchObject({ kind: 'none' })
    expect(plan(longQueue(), undefined, null, ready, at(9e9))).toMatchObject({ kind: 'none' })
    // a settle still comes first
    expect(plan(book({ restingExpiry: 1200n, restingTtlUnits: 2 }, { side: 1, waiting: WAD / 10n, unsettled: WAD / 10n, restingPrice: MARK }), undefined, null, ready, at(5000))).toMatchObject({ why: 'settle' })
  })
  it('uses chain time for venue expiry while keeping the wall clock for cooldowns', () => {
    const resting = longQueue({ restingExpiry: 1200n, restingTtlUnits: 2 })
    const memo = nextMemo(null, resting)
    expect(planTend(resting, suite, ready, DEFAULT_TEND, memo, 5000_000, null, 899n).kind).toBe('none')
    expect(planTend(resting, suite, ready, DEFAULT_TEND, memo, 5000_000, null, 900n)).toMatchObject({ kind: 'tend', why: 'expiring' })
  })

  it('a liquidatable position under the minimum is unfillable only if nobody waits and the sale would not just reduce RISEx', () => {
    const small = row({ size: WAD / 20n, liquidatable: true })
    // the book's RISEx position is flat or short: selling 0.05 would open a new order under the minimum
    expect(traderHealth([small], book({ venueSize: 0n }), suite, keeper)[0].action).toBe('unfillable')
    expect(traderHealth([small], book({ venueSize: -WAD }), suite, keeper)[0].action).toBe('unfillable')
    // long on RISEx but smaller than the sale: it would flip
    expect(traderHealth([small], book({ venueSize: WAD / 50n }), suite, keeper)[0].action).toBe('unfillable')
    // long on RISEx at least as large: the sale only reduces, which RISEx accepts under the minimum
    expect(traderHealth([small], book({ venueSize: WAD / 20n }), suite, keeper)[0].action).toBe('liquidate')
    const smallShort = row({ size: -WAD / 20n, liquidatable: true })
    expect(traderHealth([smallShort], book({ venueSize: -WAD / 10n }), suite, keeper)[0].action).toBe('liquidate')
    expect(traderHealth([smallShort], book({ venueSize: WAD / 10n }), suite, keeper)[0].action).toBe('unfillable')
    // closing a long sells: waiting longs (buyers) can take it, waiting shorts cannot
    expect(traderHealth([small], book({ venueSize: 0n }, { side: 1, waiting: WAD / 10n }), suite, keeper)[0].action).toBe('liquidate')
    expect(traderHealth([small], book({ venueSize: 0n }, { side: -1, waiting: WAD / 10n }), suite, keeper)[0].action).toBe('unfillable')
    expect(traderHealth([smallShort], book({ venueSize: 0n }, { side: -1, waiting: WAD / 10n }), suite, keeper)[0].action).toBe('liquidate')
  })
  it('a small position can be sold at market when that only reduces the RISEx position', () => {
    const small = row({ size: WAD / 20n, liquidatable: true })
    // the book is long at least as much on RISEx: the sale is a reduction, which RISEx takes under its minimum
    expect(traderHealth([small], book({ venueSize: WAD / 2n }), suite, keeper)[0].action).toBe('liquidate')
    expect(traderHealth([small], book({ venueSize: WAD / 20n }), suite, keeper)[0].action).toBe('liquidate')
    // flat, smaller or on the other side: the sale would open a new RISEx position, which RISEx refuses
    expect(traderHealth([small], book({ venueSize: WAD / 50n }), suite, keeper)[0].action).toBe('unfillable')
    expect(traderHealth([small], book({ venueSize: -WAD }), suite, keeper)[0].action).toBe('unfillable')
    expect(traderHealth([row({ size: -WAD / 20n, liquidatable: true })], book({ venueSize: -WAD }), suite, keeper)[0].action).toBe('liquidate')
  })
  it('raises pool, mirror, gate, role, venue-margin and bad-debt alerts', () => {
    expect(bookAlerts(book(), [], suite)).toEqual([])
    const stressed = book({
      longOI: 2n * WAD,
      netSize: 2n * WAD,
      poolValue: 300n * WAD,
      mid: MARK + 30n * WAD,
      mirrorGap: -WAD / 10n,
      venueEquity: 140n * WAD,
      venueMaintenance: 100n * WAD,
      orderRole: { ...missing, status: 'missing' } as any,
    })
    const alerts = bookAlerts(stressed, traderHealth([row({ equity: -5n * WAD, liquidatable: true }), row({ trader: keeper, size: WAD / 20n, liquidatable: true })], stressed, suite, '0x3333333333333333333333333333333333333333'), suite)
    for (const pattern of [/below the cover/, /outside the 100 bps gate/, /1\.5x of its maintenance/, /past bankruptcy/, /differs from traders' net/, /order role 14/, /under RISEx minimum order with nobody/])
      expect(alerts.some((a) => pattern.test(a))).toBe(true)
    expect(bookAlerts(book({ poolValue: -1n }), [], suite)[0]).toMatch(/negative/)
    expect(bookAlerts(book({}, { side: 1, waiting: WAD / 20n }), [], suite)[0]).toMatch(/only a trader on the other side/)
  })
})

it('the default tolerance is a few bps with a short minimum interval', () => {
  expect(DEFAULT_TEND.repriceBps).toBeGreaterThan(0)
  expect(DEFAULT_TEND.minIntervalMs).toBeLessThanOrEqual(5_000)
})

describe('planLiquidation', () => {
  const trader = '0x00000000000000000000000000000000000000a1' as const
  // 1 ETH long, maintenance 250 bps: liquidatable at 200 bps of margin
  const row = (o: Partial<TraderHealth> = {}): TraderHealth => ({ trader, size: WAD, entryPrice: 2000n * WAD, collateral: 100n * WAD, equity: 40n * WAD, liquidatable: true, waiting: 0n, filled: 0n, notional: 2000n * WAD, marginBps: 200n, action: 'liquidate', ...o })
  const queue: LiquidationConfig = { route: 'queue', queueTimeoutMs: 60_000, queueFloorBps: 5_000 }
  const t0 = 1_000_000

  it('sells on RISEx at once on the market route, which is the default', () => {
    expect(DEFAULT_LIQUIDATION.route).toBe('market')
    expect(planLiquidation(row(), 250, DEFAULT_LIQUIDATION, undefined, t0)).toMatchObject({ kind: 'send', fn: 'liquidate' })
  })

  it('queues first on the queue route, then waits while the close is at the front', () => {
    expect(planLiquidation(row(), 250, queue, undefined, t0)).toMatchObject({ kind: 'send', fn: 'liquidateToQueue' })
    expect(planLiquidation(row({ waiting: -WAD }), 250, queue, t0, t0 + 59_999)).toMatchObject({ kind: 'wait', fn: 'liquidateToQueue', queuedAt: t0 })
  })

  it('goes to RISEx when the queued liquidation has waited too long', () => {
    expect(planLiquidation(row({ waiting: -WAD }), 250, queue, t0, t0 + 60_000)).toMatchObject({ kind: 'send', fn: 'liquidate' })
  })

  it('goes to RISEx when margin is under the floor, queued or not', () => {
    // floor is half of 250 bps
    expect(planLiquidation(row({ marginBps: 124n }), 250, queue, undefined, t0)).toMatchObject({ kind: 'send', fn: 'liquidate' })
    expect(planLiquidation(row({ marginBps: 124n, waiting: -WAD }), 250, queue, t0, t0 + 1)).toMatchObject({ kind: 'send', fn: 'liquidate' })
    expect(planLiquidation(row({ marginBps: 125n, waiting: -WAD }), 250, queue, t0, t0 + 1).kind).toBe('wait')
    expect(planLiquidation(row({ marginBps: null, equity: null }), 250, queue, undefined, t0)).toMatchObject({ kind: 'send', fn: 'liquidate' })
  })

  it('queues again when the waiting close is not one it remembers queueing', () => {
    // after a restart, or a close the trader queued themselves: moving it to the front is the liquidation
    expect(planLiquidation(row({ waiting: -WAD }), 250, queue, undefined, t0)).toMatchObject({ kind: 'send', fn: 'liquidateToQueue' })
    // a partial close the trader queued is not the whole position
    expect(planLiquidation(row({ waiting: -WAD / 2n }), 250, queue, t0, t0 + 1)).toMatchObject({ kind: 'send', fn: 'liquidateToQueue' })
  })

  it('a position RISEx would refuse only ever leaves through the queue', () => {
    const dust = row({ size: WAD / 20n, action: 'unfillable', marginBps: 10n })
    expect(planLiquidation(dust, 250, queue, undefined, t0)).toMatchObject({ kind: 'send', fn: 'liquidateToQueue' })
    expect(planLiquidation({ ...dust, waiting: -WAD / 20n }, 250, queue, t0, t0 + 10 * 60_000).kind).toBe('wait')
  })

  it('keeps the clock running while RISEx fills the queued close a part at a time', () => {
    // 0.3 filled on RISEx and not settled: the position is still 1 ETH, 0.7 waits
    const partly = row({ waiting: (-WAD * 7n) / 10n, filled: (-WAD * 3n) / 10n })
    expect(planLiquidation(partly, 250, queue, t0, t0 + 1).kind).toBe('wait')
    expect(planLiquidation(partly, 250, queue, t0, t0 + 60_000)).toMatchObject({ kind: 'send', fn: 'liquidate' })
  })

  it('a short waits to buy', () => {
    expect(planLiquidation(row({ size: -WAD, waiting: WAD }), 250, queue, t0, t0 + 1).kind).toBe('wait')
  })
})
