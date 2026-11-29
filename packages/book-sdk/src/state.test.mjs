import { test } from 'node:test'
import assert from 'node:assert/strict'
import { zeroAddress } from 'viem'
import {
  ORDER_ROLE,
  PERPS_PLACE_SELECTOR,
  ROUTER_PLACE_SELECTOR,
  jsonSafe,
  readBook,
  readBookSuite,
  readBookTraders,
  readOrderRole,
} from './state.mjs'

const A = (n) => `0x${String(n).repeat(40)}`
const [MANAGER, RISK, POOL, CONTROLLER, PERPS, COLLATERAL, ORACLE, USDC, ROUTER, ACCOUNT, KEEPER, AUTHORITY, BOOK] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 'a', 'b', 'c', 'd'].map(A)
const WAD = 10n ** 18n

/** A client whose multicall answers from a table keyed by function name; a handler that throws is a reverted call. */
function client(table) {
  const answer = (c) => {
    const handler = table[c.functionName]
    if (handler === undefined) throw new Error(`unexpected call ${c.functionName}`)
    return typeof handler === 'function' ? handler(...(c.args ?? []), c.address) : handler
  }
  return {
    calls: [],
    async multicall({ contracts }) {
      this.calls.push(contracts.length)
      return contracts.map((c) => {
        try {
          return { status: 'success', result: answer(c) }
        } catch (error) {
          return { status: 'failure', error }
        }
      })
    },
    readContract: async (c) => answer(c),
  }
}

const suiteTable = {
  venueRisk: RISK,
  pool: POOL,
  keyHook: CONTROLLER,
  perpsManager: PERPS,
  collateralManager: COLLATERAL,
  usdc: USDC,
  router: ROUTER,
  getParams: { openHealthBps: 11000, venueOpenBps: 15000, venueLiquidationBps: 12500, liquidationPremiumBps: 0, liquidationWindow: 900, minDebt: 20n, maxDebt: 100n },
  getMarkets: [1, 2],
  getRisexOracle: ORACLE,
  getTotalMarkets: 4n,
  equityRatioBps: 9000,
  creditMultiplierBps: 20000,
  positionMultiplierBps: 1_000_000,
  tradingCreditBps: 30000,
  keeper: KEEPER,
  breachPenalty: 500_000n,
}

test('the function selectors match the RISEx contracts role 14 gates', () => {
  assert.equal(ROUTER_PLACE_SELECTOR, '0xf22aeaaa')
  // PerpsManager.placeOrder(PlaceOrderParams); `getTargetFunctionRole` returns 14 for it on live testnet
  assert.equal(PERPS_PLACE_SELECTOR, '0xe3ce724f')
  assert.equal(ORDER_ROLE, 14n)
})

test('order role: ready only when canCall is immediate', async () => {
  const role = (allowed, delay, member = allowed) =>
    readOrderRole(client({ canCall: [allowed, delay], hasRole: [member, delay], getTargetFunctionRole: 14n }), { caller: BOOK, target: PERPS, selector: PERPS_PLACE_SELECTOR, authority: AUTHORITY })
  assert.deepEqual(
    (({ status, ready, reason }) => ({ status, ready, reason }))(await role(false, 0)),
    { status: 'missing', ready: false, reason: 'waiting on RISEx order role 14' },
  )
  assert.equal((await role(true, 0)).status, 'ready')
  // OpenZeppelin reports a delayed grant as canCall false with the delay
  const delayed = await role(false, 3600, true)
  assert.equal(delayed.status, 'delayed')
  assert.equal(delayed.isMember, true)
  assert.match(delayed.reason, /3600s/)
  assert.equal((await role(true, 0)).requiredRole, 14n)
})

const BOOK_SUITE = {
  book: BOOK,
  marketId: 2,
  perps: PERPS,
  collateral: COLLATERAL,
  oracle: ORACLE,
  owner: null,
  usdc: USDC,
  orders: ROUTER,
  authority: AUTHORITY,
  orderRouter: null,
  venueRouter: null,
  stepSize: 10n ** 15n,
  stepPrice: 10n ** 16n,
  minOrderStep: 100n,
  minOrderSize: 10n ** 17n,
  venueMaxLeverage: 50,
}

test('book suite: finds the orders manager and the authority, and the minimum order', async () => {
  const s = await readBookSuite(
    client({
      marketId: 2,
      perps: PERPS,
      collateralManager: COLLATERAL,
      oracle: ORACLE,
      owner: KEEPER,
      usdc: USDC,
      getMarketConfig: { stepSize: 10n ** 15n, stepPrice: 10n ** 16n, minOrderStep: 100, maxLeverage: 50 },
      getOrdersManager: ROUTER,
      authority: AUTHORITY,
    }),
    BOOK,
  )
  assert.equal(s.minOrderSize, 10n ** 17n)
  assert.equal(s.orders.toLowerCase(), ROUTER)
  assert.equal(s.authority.toLowerCase(), AUTHORITY)
})

test('book state: one multicall with the queue, best bid and ask, open orders and the order role', async () => {
  const table = {
    params: { maxLeverage: 20, maxMidMarkBps: 100 },
    totals: [600n * WAD, 40n * WAD, WAD / 10n, WAD / 10n, 0n],
    // longs waiting: 0.2 ETH, of which RISEx has filled 0.05
    queueView: [1, (WAD * 15n) / 100n, WAD / 20n, 1934n * WAD],
    markPrice: 1935n * WAD,
    midPrice: 19345n * 10n ** 17n,
    venueSize: WAD / 10n + WAD / 20n,
    tradersPnl: 1n * WAD,
    poolValue: 601n * WAD,
    getPerpsIndexPrice: 1934n * WAD,
    getAccountEquity: 640n * WAD,
    getTotalCrossMaintenanceMargin: 0n,
    getTotalOpenOrders: 1n,
    getBestPrice: (_p, _m, side) => (side === 0 ? 193440n : 193450n),
    canCall: [true, 0],
    hasRole: [true, 0],
    getTargetFunctionRole: 14n,
  }
  const c = client(table)
  const b = await readBook(c, BOOK_SUITE)
  assert.equal(c.calls.length, 1)
  assert.deepEqual(b.queue, { side: 1, waiting: (WAD * 15n) / 100n, unsettled: WAD / 20n, total: WAD / 5n, restingPrice: 1934n * WAD })
  assert.equal(b.bid, 19344n * 10n ** 17n)
  assert.equal(b.ask, 19345n * 10n ** 17n)
  assert.equal(b.mirrorGap, 0n)
  assert.equal(b.openOrders, 1n)
  assert.equal(b.orderRole.ready, true)

  // RISEx sold the book's position itself: the queue cannot explain it
  const moved = await readBook(client({ ...table, venueSize: 0n }), BOOK_SUITE)
  assert.equal(moved.mirrorGap, -(WAD / 10n + WAD / 20n))

  const fail = () => {
    throw new Error('revert')
  }
  const fresh = await readBook(client({ ...table, venueSize: fail, poolValue: fail, midPrice: fail, getBestPrice: 0n }), BOOK_SUITE)
  assert.equal(fresh.mirrorGap, null)
  assert.equal(fresh.poolValue, null)
  assert.equal(fresh.mid, null)
  assert.equal(fresh.bid, null)
})

test('book traders: position, equity, liquidation flag and queued order', async () => {
  const rows = await readBookTraders(
    client({ positionOf: { size: WAD, entryPrice: 2000n * WAD, collateral: 100n * WAD }, equityOf: 99n * WAD, isLiquidatable: false, orderOf: [-WAD / 10n, -WAD / 20n] }),
    BOOK_SUITE,
    [ACCOUNT],
  )
  assert.equal(rows[0].size, WAD)
  assert.equal(rows[0].liquidatable, false)
  assert.equal(rows[0].waiting, -WAD / 10n)
  assert.equal(rows[0].filled, -WAD / 20n)
})

test('jsonSafe turns every bigint into a decimal string', () => {
  assert.deepEqual(jsonSafe({ a: 1n, b: [2n, { c: -3n }], d: 'x', e: null }), { a: '1', b: ['2', { c: '-3' }], d: 'x', e: null })
})

test('a routed book: the order role is its router\'s, and the router must still list the book', async () => {
  const ORDER_ROUTER = '0x00000000000000000000000000000000000000b1'
  const VENUE_ROUTER = '0x00000000000000000000000000000000000000b2'
  const suite = { ...BOOK_SUITE, marketId: 1, orderRouter: ORDER_ROUTER, venueRouter: VENUE_ROUTER }
  const asked = []
  const table = {
    params: { maxLeverage: 10, maxMidMarkBps: 150 },
    totals: [100n * WAD, 0n, 0n, 0n, 0n],
    queueView: [0, 0n, 0n, 0n],
    markPrice: 66000n * WAD,
    midPrice: 66000n * WAD,
    venueSize: 0n,
    tradersPnl: 0n,
    poolValue: 100n * WAD,
    getPerpsIndexPrice: 66000n * WAD,
    getAccountEquity: 100n * WAD,
    getTotalCrossMaintenanceMargin: 0n,
    getTotalOpenOrders: 0n,
    getBestPrice: 0n,
    canCall: (caller, target, selector) => {
      asked.push([caller, target, selector])
      return [true, 0]
    },
    hasRole: [true, 0],
    getTargetFunctionRole: 14n,
    isChildBook: true,
  }
  const listed = await readBook(client(table), suite)
  assert.deepEqual(asked[0], [ORDER_ROUTER, VENUE_ROUTER, ROUTER_PLACE_SELECTOR])
  assert.equal(listed.orderRole.ready, true)
  assert.equal(listed.orderRole.caller.toLowerCase(), ORDER_ROUTER)

  const removed = await readBook(client({ ...table, isChildBook: false }), suite)
  assert.equal(removed.orderRole.ready, false)
  assert.match(removed.orderRole.reason, /does not list this book/)

  const noRole = await readBook(client({ ...table, canCall: [false, 0] }), suite)
  assert.equal(noRole.orderRole.ready, false)
})
