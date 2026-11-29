// Shared chain reads for the ETH and BTC books.
import { getAddress, parseAbi, toFunctionSelector, zeroAddress } from 'viem'

export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11'
/** RISEx AccessManager role that gates order entry (router `placePerpsOrder`, PerpsManager `placeOrder`). */
export const ORDER_ROLE = 14n
export const ROUTER_PLACE_SELECTOR = '0xf22aeaaa'
export const PERPS_PLACE_SELECTOR = toFunctionSelector(
  'placeOrder((uint16,uint32,uint24,uint16,uint8,uint8,uint8,bool,bool,uint8,uint8,uint16))',
)

export const STATE_ABIS = {
  perps: parseAbi([
    'function getPosition(uint16,address) view returns ((int128 size,int128 quoteAmount,int128 lastFundingPayment,uint8 leverage,uint8 marginMode,uint112 isolatedUsdcBalance))',
    'function getLeverage(uint16,address) view returns (uint128)',
    'function getTotalOpenOrders(uint16,address) view returns (uint256)',
    'function getOpenOrders(uint16,address,uint256,uint256) view returns (uint40[])',
    'function getTotalMarkets() view returns (uint256)',
    'function getMarketConfig(uint16) view returns ((string name,address quote,bool unlocked,uint8 maxLeverage,uint80 maintenanceMarginFactor,uint32 minOrderStep,uint32 maxOrderStep,uint32 oiLimitSteps,uint64 stepSize,uint64 stepPrice,uint24 matchPriceBandBps))',
    'function getRisexAuthorization() view returns (address)',
    'function getTotalCrossMaintenanceMargin(address) view returns (uint256)',
  ]),
  collateral: parseAbi([
    'function getAccountEquity(address) view returns (int256)',
    'function getWithdrawableUSDC(address) view returns (uint256)',
    'function getRisexOracle() view returns (address)',
  ]),
  oracle: parseAbi([
    'function getPerpsMarkPrice(uint16) view returns (uint256)',
    'function getPerpsIndexPrice(uint16) view returns (uint256)',
  ]),
  book: parseAbi([
    'function params() view returns ((uint256 maxLongOI,uint256 maxShortOI,uint16 maxLeverage,uint16 maintenanceBps,uint16 winFeeBps,uint16 liquidationRewardBps,uint16 maxMidMarkBps,uint16 marketSlippageBps,uint16 poolCoverBps,bool opensPaused))',
    'function totals() view returns (uint256 totalShares,uint256 totalCollateral,int256 netSize,uint256 longOI,uint256 shortOI)',
    'function queueView() view returns (int8 side,uint256 waiting,uint256 unsettled,uint256 restingPrice)',
    'function orderOf(address) view returns (int256 waiting,int256 filled)',
    'function markPrice() view returns (uint256)',
    'function midPrice() view returns (uint256)',
    'function restingExpiresAt() view returns (uint256)',
    'function restingTtlUnits() view returns (uint16)',
    'function setRestingTtl(uint16 units)',
    'function venueSize() view returns (int256)',
    'function tradersPnl() view returns (int256)',
    'function poolValue() view returns (int256)',
    'function positionOf(address) view returns ((int256 size,uint256 entryPrice,uint256 collateral))',
    'function equityOf(address) view returns (int256)',
    'function isLiquidatable(address) view returns (bool)',
    'function sharesOf(address) view returns (uint256)',
    'function marketId() view returns (uint16)',
    'function perps() view returns (address)',
    'function collateralManager() view returns (address)',
    'function oracle() view returns (address)',
    'function usdc() view returns (address)',
    'function owner() view returns (address)',
    'function open(bool long, uint256 size)',
    'function close(uint256 size)',
    'function closeAtMarket(uint256 size, uint256 worstPrice)',
    'function cancelQueued()',
    'function tendOrder()',
    'function liquidate(address trader) returns (uint256 reward)',
    'function liquidateToQueue(address trader) returns (uint256 reward)',
    'function depositMargin(uint256 amount)',
    'function withdrawMargin(uint256 amount)',
    'function addLiquidity(uint256 amount) returns (uint256 minted)',
    'function removeLiquidity(uint256 shareAmount) returns (uint256 amount)',
    'event Queued(address indexed trader, int256 size)',
    'event QueueCancelled(address indexed trader, int256 size)',
    'event Filled(address indexed trader, int256 sizeDelta, uint256 price, int256 newSize, int256 realizedPnl, uint256 fee, uint8 source)',
    'event RestingPlaced(bool buy, uint256 size, uint24 tick)',
    'event RestingSkipped(uint256 queueTotal)',
    'event Liquidated(address indexed trader, address indexed liquidator, int256 size, int256 equity, uint256 reward)',
    'event BadDebt(address indexed trader, uint256 amount)',
    'event VenueMismatch(int256 expected, int256 actual)',
    'event MarginDeposited(address indexed trader, uint256 amount)',
    'error ZeroAmount()',
    'error BadSize()',
    'error FlipNotAllowed()',
    'error OpensPaused()',
    'error NoBook()',
    'error PriceGate(uint256 mid, uint256 mark)',
    'error Slippage(uint256 price, uint256 worstPrice)',
    'error OICap()',
    'error InsufficientMargin()',
    'error InsufficientCollateral()',
    'error PoolCover()',
    'error PoolInsolvent()',
    'error NotLiquidatable()',
    'error MustLiquidate()',
    'error SelfLiquidation()',
    'error OrderPending()',
    'error NothingQueued()',
    'error NothingFilled()',
    'error CloseExceedsEquity(uint256 shortfall)',
    'error BadParams()',
    'error AccessManagedUnauthorized(address caller)',
  ]),
  /** RISEx's OrdersManager, found through `perps.getOrdersManager()`: the book's mid comes from its best prices. */
  orders: parseAbi([
    'function getBestPrice(address protocol,uint16 marketId,uint8 side,uint64 stepPrice) view returns (uint256)',
  ]),
  perpsRegistry: parseAbi(['function getOrdersManager() view returns (address)']),
  bookRouted: parseAbi(['function orderRouter() view returns (address)']),
  bookRouter: parseAbi(['function router() view returns (address)', 'function isChildBook(address book) view returns (bool)']),
  accessManaged: parseAbi(['function authority() view returns (address)']),
  accessManager: parseAbi([
    'function canCall(address caller,address target,bytes4 selector) view returns (bool allowed,uint32 delay)',
    'function hasRole(uint64 roleId,address account) view returns (bool isMember,uint32 executionDelay)',
    'function getTargetFunctionRole(address target,bytes4 selector) view returns (uint64)',
  ]),
  erc20: parseAbi(['function balanceOf(address) view returns (uint256)']),
}

/** `queueView().side`: which traders are waiting. */
export const QUEUE_SIDE = { long: 1, short: -1, empty: 0 }

const WAD = 10n ** 18n
const abs = (x) => (x < 0n ? -x : x)

/** Runs the calls in one multicall; a call that reverts yields `undefined` at its position. */
export async function readMany(client, contracts, blockNumber) {
  if (contracts.length === 0) return []
  // viem splits a multicall into HTTP requests of `batchSize` bytes of calldata (1,024 by default), which turned one
  // account read into eight requests. One request per read keeps a keeper inside a public RPC's per-IP limit.
  const results = await client.multicall({ contracts, allowFailure: true, multicallAddress: MULTICALL3, blockNumber, batchSize: 65_536 })
  return results.map((r) => (r.status === 'success' ? r.result : undefined))
}

/**
 * Whether `caller` may call `selector` on `target` under RISEx's AccessManager. `ready` needs the role with no
 * execution delay: a delayed grant cannot serve calldata that carries its own nonce and deadline.
 */
export async function readOrderRole(client, { caller, target, selector, authority }, blockNumber) {
  const manager =
    authority ?? (await client.readContract({ address: target, abi: STATE_ABIS.accessManaged, functionName: 'authority', blockNumber }))
  const am = { address: manager, abi: STATE_ABIS.accessManager }
  const [can, member, role] = await readMany(
    client,
    [
      { ...am, functionName: 'canCall', args: [caller, target, selector] },
      { ...am, functionName: 'hasRole', args: [ORDER_ROLE, caller] },
      { ...am, functionName: 'getTargetFunctionRole', args: [target, selector] },
    ],
    blockNumber,
  )
  if (!can) throw new Error('AccessManager canCall is unreadable')
  return orderRoleFrom({ caller, target, selector, authority: manager }, can, member, role)
}

function orderRoleFrom({ caller, target, selector, authority }, can, member, role) {
  const [allowed, delay] = can
  const status = allowed && delay === 0 ? 'ready' : delay !== 0 ? 'delayed' : 'missing'
  return {
    caller: getAddress(caller),
    target: getAddress(target),
    selector,
    authority: getAddress(authority),
    requiredRole: role === undefined ? null : role,
    allowed,
    delay,
    isMember: member ? member[0] : null,
    status,
    ready: status === 'ready',
    reason:
      status === 'ready'
        ? 'holds RISEx order role 14 with no delay'
        : status === 'delayed'
          ? `order role 14 carries an execution delay of ${delay}s`
          : 'waiting on RISEx order role 14',
  }
}

/** A routed book can place orders only while its order router holds the role and still lists the book. */
function routedRole(role, suite, registered) {
  if (!suite.orderRouter) return role
  if (role.ready && registered === true) return { ...role, reason: `its order router ${suite.orderRouter} holds RISEx order role 14 and lists this book` }
  if (role.ready) return { ...role, status: 'missing', ready: false, reason: `order router ${suite.orderRouter} does not list this book` }
  return { ...role, reason: `order router ${suite.orderRouter}: ${role.reason}` }
}

export async function readBookSuite(client, book, blockNumber) {
  const b = { address: book, abi: STATE_ABIS.book }
  const [marketId, perps, collateral, oracle, owner, usdc] = await readMany(
    client,
    ['marketId', 'perps', 'collateralManager', 'oracle', 'owner', 'usdc'].map((functionName) => ({ ...b, functionName })),
    blockNumber,
  )
  if (marketId === undefined || !perps || !collateral || !oracle) throw new Error('synthetic book is unreadable')
  // A routed book (one per further market) holds no RISEx role: it places orders through another book, its order
  // router. `orderRouter()` reverts on a book that places its own orders.
  const [orderRouter] = await readMany(client, [{ address: book, abi: STATE_ABIS.bookRouted, functionName: 'orderRouter' }], blockNumber)
  const [venueRouter] = orderRouter
    ? await readMany(client, [{ address: orderRouter, abi: STATE_ABIS.bookRouter, functionName: 'router' }], blockNumber)
    : [undefined]
  if (orderRouter && !venueRouter) throw new Error("the book's order router is unreadable")
  const [config, orders, authority] = await readMany(
    client,
    [
      { address: perps, abi: STATE_ABIS.perps, functionName: 'getMarketConfig', args: [marketId] },
      { address: perps, abi: STATE_ABIS.perpsRegistry, functionName: 'getOrdersManager' },
      { address: perps, abi: STATE_ABIS.accessManaged, functionName: 'authority' },
    ],
    blockNumber,
  )
  if (!config) throw new Error('RISEx market config is unreadable')
  const stepSize = BigInt(config.stepSize)
  return {
    book: getAddress(book),
    marketId: Number(marketId),
    perps: getAddress(perps),
    collateral: getAddress(collateral),
    oracle: getAddress(oracle),
    owner: owner ? getAddress(owner) : null,
    usdc: usdc ? getAddress(usdc) : null,
    orders: orders ? getAddress(orders) : null,
    authority: authority ? getAddress(authority) : null,
    orderRouter: orderRouter ? getAddress(orderRouter) : null,
    venueRouter: venueRouter ? getAddress(venueRouter) : null,
    stepSize,
    stepPrice: BigInt(config.stepPrice),
    minOrderStep: BigInt(config.minOrderStep),
    minOrderSize: BigInt(config.minOrderStep) * stepSize,
    venueMaxLeverage: Number(config.maxLeverage),
  }
}

/**
 * The book now, in one multicall: pool and trader totals, the queue against the resting order, RISEx's best bid, ask
 * and mid, the book's open orders there, and whether it still holds RISEx's order role.
 *
 * `mirrorGap` is the RISEx position minus what the book can explain (traders' net plus fills RISEx has made on the
 * resting order that nobody has settled yet). It is zero unless RISEx moved the account itself (a liquidation or
 * deleverage); the contract then emits `VenueMismatch` at the next settlement. Views that revert (the pool views
 * before the first deposit, `midPrice` with an empty side of the book) come back null.
 */
export async function readBook(client, suite, blockNumber) {
  const b = { address: suite.book, abi: STATE_ABIS.book }
  const o = suite.orders ? { address: suite.orders, abi: STATE_ABIS.orders } : null
  const am = suite.authority ? { address: suite.authority, abi: STATE_ABIS.accessManager } : null
  // Who must hold RISEx's order role: the book itself, or for a routed book its order router calling RISEx's router
  const roleOf = suite.orderRouter
    ? { caller: suite.orderRouter, target: suite.venueRouter, selector: ROUTER_PLACE_SELECTOR, authority: suite.authority }
    : { caller: suite.book, target: suite.perps, selector: PERPS_PLACE_SELECTOR, authority: suite.authority }
  const calls = [
    ...['params', 'totals', 'queueView', 'markPrice', 'midPrice', 'venueSize', 'tradersPnl', 'poolValue', 'restingExpiresAt', 'restingTtlUnits'].map((functionName) => ({ ...b, functionName })),
    { address: suite.oracle, abi: STATE_ABIS.oracle, functionName: 'getPerpsIndexPrice', args: [suite.marketId] },
    { address: suite.collateral, abi: STATE_ABIS.collateral, functionName: 'getAccountEquity', args: [suite.book] },
    { address: suite.perps, abi: STATE_ABIS.perps, functionName: 'getTotalCrossMaintenanceMargin', args: [suite.book] },
    { address: suite.perps, abi: STATE_ABIS.perps, functionName: 'getTotalOpenOrders', args: [suite.marketId, suite.book] },
    ...(o
      ? [
          { ...o, functionName: 'getBestPrice', args: [suite.perps, suite.marketId, 0, 1n] },
          { ...o, functionName: 'getBestPrice', args: [suite.perps, suite.marketId, 1, 1n] },
        ]
      : []),
    ...(am
      ? [
          { ...am, functionName: 'canCall', args: [roleOf.caller, roleOf.target, roleOf.selector] },
          { ...am, functionName: 'hasRole', args: [ORDER_ROLE, roleOf.caller] },
          { ...am, functionName: 'getTargetFunctionRole', args: [roleOf.target, roleOf.selector] },
          ...(suite.orderRouter ? [{ address: suite.orderRouter, abi: STATE_ABIS.bookRouter, functionName: 'isChildBook', args: [suite.book] }] : []),
        ]
      : []),
  ]
  const out = await readMany(client, calls, blockNumber)
  const [params, totals, queue, mark, mid, venueSize, tradersPnl, poolValue, restingExpiry, restingTtl, index, equity, maintenance, openOrders] = out
  if (!params || !totals || !queue) throw new Error('synthetic book state is unreadable')
  let at = 14
  const [bidTicks, askTicks] = o ? [out[at++], out[at++]] : [undefined, undefined]
  const [can, member, role, registered] = am ? [out[at], out[at + 1], out[at + 2], out[at + 3]] : [undefined, undefined, undefined, undefined]
  const [totalShares, totalCollateral, netSize, longOI, shortOI] = totals
  const [side, waiting, unsettled, restingPrice] = queue
  const venue = venueSize ?? null
  const signedUnsettled = BigInt(side) * unsettled
  // RISEx reports an empty side of the book as 0
  const bid = bidTicks ? bidTicks * suite.stepPrice : null
  const ask = askTicks ? askTicks * suite.stepPrice : null
  return {
    params,
    totalShares,
    totalCollateral,
    netSize,
    longOI,
    shortOI,
    queue: { side: Number(side), waiting, unsettled, total: waiting + unsettled, restingPrice },
    openOrders: openOrders ?? null,
    // an implementation without order expiry has neither view: null
    restingExpiry: restingExpiry ?? null,
    restingTtlUnits: restingTtl === undefined || restingTtl === null ? null : Number(restingTtl),
    mark: mark ?? null,
    index: index ?? null,
    mid: mid ?? null,
    bid,
    ask,
    venueSize: venue,
    mirrorGap: venue === null ? null : venue - netSize - signedUnsettled,
    tradersPnl: tradersPnl ?? null,
    poolValue: poolValue ?? null,
    venueEquity: equity ?? null,
    venueMaintenance: maintenance ?? null,
    orderRole: can ? routedRole(orderRoleFrom(roleOf, can, member, role), suite, registered) : null,
  }
}

/**
 * Per trader: the settled position, equity at mark, the liquidation flag and the order in the queue. `waiting` and
 * `filled` are signed ETH (long > 0); `filled` is what RISEx has filled that the next transaction turns into a position.
 */
export async function readBookTraders(client, suite, traders, blockNumber) {
  const b = { address: suite.book, abi: STATE_ABIS.book }
  const out = await readMany(
    client,
    traders.flatMap((t) => [
      { ...b, functionName: 'positionOf', args: [t] },
      { ...b, functionName: 'equityOf', args: [t] },
      { ...b, functionName: 'isLiquidatable', args: [t] },
      { ...b, functionName: 'orderOf', args: [t] },
    ]),
    blockNumber,
  )
  return traders.map((t, i) => {
    const position = out[4 * i]
    const order = out[4 * i + 3]
    return {
      trader: getAddress(t),
      size: position?.size ?? 0n,
      entryPrice: position?.entryPrice ?? 0n,
      collateral: position?.collateral ?? 0n,
      equity: out[4 * i + 1] ?? null,
      liquidatable: out[4 * i + 2] ?? null,
      waiting: order ? order[0] : null,
      filled: order ? order[1] : null,
    }
  })
}

/** bigint → decimal string for JSON, recursively; everything else passes through. */
export function jsonSafe(value) {
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(jsonSafe)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]))
  return value
}
