import { decodeEventLog, getAddress, parseAbi } from 'viem'

/**
 * Block of the transaction that upgraded the synthetic book's proxy to the queue design (13 Nov 2026). Book events
 * before it come from the first design: only the liquidity and margin events, whose signatures did not change, are
 * decoded from that era, and they are tagged `era: 'v0'`.
 */
export const QUEUE_BOOK_START_BLOCK = 59494968n

/**
 * The synthetic books' RISEx markets on testnet: price tick and size step, 1e18-scaled, the minimum order, the digits
 * a label shows a size with (the step's), and the block a book's queue design starts. Read from the books'
 * getMarketConfig on 18 Nov 2026. The BTC book (market 1) was deployed as the queue design, so it has no first-design
 * era; its sizes step by 0.000001 BTC, so its labels show six digits where the ETH book's show four.
 */
export const BOOK_MARKETS = {
  ETH: { marketId: 2, stepPrice: 10n ** 16n, stepSize: 10n ** 15n, minOrderSize: 10n ** 17n, sizeDigits: 4, queueFrom: QUEUE_BOOK_START_BLOCK },
  BTC: { marketId: 1, stepPrice: 10n ** 17n, stepSize: 10n ** 12n, minOrderSize: 10n ** 14n, sizeDigits: 6, queueFrom: 0n },
}

/** RISEx's ETH market (id 2) on testnet: price tick and size step, 1e18-scaled, and the minimum order (0.1 ETH). */
export const BOOK_MARKET = BOOK_MARKETS.ETH

/** `Filled.source` in the queue book, in the contract's enum order. */
export const FILL_SOURCES = /** @type {const} */ (['queue', 'resting', 'market'])

const bookAbi = parseAbi([
  'event LiquidityAdded(address indexed lp, uint256 amount, uint256 shares)',
  'event LiquidityRemoved(address indexed lp, uint256 amount, uint256 shares)',
  'event MarginDeposited(address indexed trader, uint256 amount)',
  'event MarginWithdrawn(address indexed trader, uint256 amount)',
  'event Queued(address indexed trader, int256 size)',
  'event QueueCancelled(address indexed trader, int256 size)',
  'event Filled(address indexed trader, int256 sizeDelta, uint256 price, int256 newSize, int256 realizedPnl, uint256 fee, uint8 source)',
  'event RestingPlaced(bool buy, uint256 size, uint24 tick)',
  'event RestingSkipped(uint256 queueTotal)',
  'event Liquidated(address indexed trader, address indexed liquidator, int256 size, int256 equity, uint256 reward)',
  'event LiquidationQueued(address indexed trader, address indexed liquidator, int256 size)',
  'event BadDebt(address indexed trader, uint256 amount)',
  'event VenueMismatch(int256 expected, int256 actual)',
  'event Migrated(uint256 totalShares, uint256 totalCollateral)',
])
/** Book events whose signatures are the same in the first design; the only ones decoded before the upgrade. */
const BOOK_V0_EVENTS = new Set(['LiquidityAdded', 'LiquidityRemoved', 'MarginDeposited', 'MarginWithdrawn'])
export const ABIS = { book: bookAbi }

export function usdc6(v) {
  const n = BigInt(v)
  const neg = n < 0n
  const a = neg ? -n : n
  const whole = a / 1_000_000n
  const frac = (a % 1_000_000n).toString().padStart(6, '0').slice(0, 2).replace(/0+$/, '')
  return `${neg ? '-' : ''}${whole.toLocaleString('en-US')}${frac ? '.' + frac : ''}`
}
/** An 18-decimal fixed-point value (the synthetic book's sizes and prices). */
export function wad(v, digits = 4) {
  const n = Number(BigInt(v)) / 1e18
  return n.toLocaleString('en-US', { maximumFractionDigits: digits })
}
/**
 * A fixed-point integer as a plain decimal string with every digit kept ("0.442157", no grouping), for the
 * `amount` of events whose figures the app adds up (margin moves, rewards, bad debt). Labels keep rounding.
 */
export function exact(v, decimals) {
  const n = BigInt(v)
  const neg = n < 0n
  const a = neg ? -n : n
  const base = 10n ** BigInt(decimals)
  const frac = (a % base).toString().padStart(decimals, '0').replace(/0+$/, '')
  return `${neg ? '-' : ''}${(a / base).toString()}${frac ? '.' + frac : ''}`
}
const absBig = (v) => (BigInt(v) < 0n ? -BigInt(v) : BigInt(v))

/** `market` is the book's (ETH or BTC); other contracts pass ETH and never size anything */
function describe(name, a, market = 'ETH') {
  const m = BOOK_MARKETS[market]
  // A size in the book's asset: "0.1 ETH", "0.000123 BTC"
  const size = (v) => `${wad(absBig(v), m.sizeDigits)} ${market}`
  switch (name) {
    case 'Liquidated':
        return {
          kind: 'liquidation',
          label: `Liquidated ${size(a.size)}, liquidator reward ${wad(a.reward, 2)} USD`,
          account: a.trader,
          actor: a.liquidator,
          amount: exact(a.reward, 18),
        }
    case 'LiquidityAdded':
      return { kind: 'lp', label: `LP added ${usdc6(a.amount)}`, actor: a.lp, amount: usdc6(a.amount) }
    case 'LiquidityRemoved':
      return { kind: 'lp', label: `LP removed ${usdc6(a.amount)}`, actor: a.lp, amount: usdc6(a.amount) }
    case 'MarginDeposited':
      return { kind: 'fund', label: `Margin in ${usdc6(a.amount)}`, account: a.trader, amount: exact(a.amount, 6) }
    case 'MarginWithdrawn':
      return { kind: 'withdraw', label: `Margin out ${usdc6(a.amount)}`, account: a.trader, amount: exact(a.amount, 6) }
    case 'LiquidationQueued':
      return { kind: 'liquidation', label: `Liquidation queued: ${size(a.size)} to ${BigInt(a.size) > 0n ? 'buy' : 'sell'} at the front`, account: a.trader, actor: a.liquidator }
    case 'Queued':
      return { kind: 'queue', label: `Queued to ${BigInt(a.size) > 0n ? 'buy' : 'sell'} ${size(a.size)}`, account: a.trader }
    case 'QueueCancelled':
      return { kind: 'cancel', label: `Cancelled ${size(a.size)} still waiting`, account: a.trader }
    case 'Filled': {
      const source = FILL_SOURCES[Number(a.source)] ?? 'queue'
      const verb = BigInt(a.sizeDelta) > 0n ? 'bought' : 'sold'
      const how = source === 'queue' ? 'Matched in queue' : source === 'resting' ? 'Filled on RISEx' : 'Closed at market'
      return {
        kind: 'fill',
        label: `${how}: ${verb} ${size(a.sizeDelta)} at ${wad(a.price, 2)}`,
        account: a.trader,
        fill: {
          source,
          sizeDelta: BigInt(a.sizeDelta).toString(),
          price: BigInt(a.price).toString(),
          newSize: BigInt(a.newSize).toString(),
          realizedPnl: BigInt(a.realizedPnl).toString(),
          fee: BigInt(a.fee).toString(),
        },
      }
    }
    case 'RestingPlaced': {
      const price = BigInt(a.tick) * m.stepPrice
      return {
        kind: 'resting',
        label: `Order re-priced: resting ${a.buy ? 'buy' : 'sell'} ${size(a.size)} at ${wad(price, 2)}`,
        resting: { buy: a.buy, size: BigInt(a.size).toString(), price: price.toString() },
      }
    }
    case 'RestingSkipped':
      return { kind: 'resting', label: `No resting order for ${size(a.queueTotal)} waiting (under the minimum, or no usable mid)` }
    case 'BadDebt':
      return { kind: 'liquidation', label: `Bad debt ${wad(a.amount, 2)} USD`, account: a.trader, amount: exact(a.amount, 18) }
    case 'VenueMismatch':
      return { kind: 'alert', label: `RISEx position ${wad(a.actual, m.sizeDigits)} ${market}, queue explains ${wad(a.expected, m.sizeDigits)} ${market}` }
    case 'Migrated':
      return { kind: 'admin', label: `Upgraded to the queue design: ${wad(a.totalShares, 2)} LP shares, ${wad(a.totalCollateral, 2)} USD margin carried over` }
    default:
      return undefined
  }
}

/**
 * One log as an activity item, or undefined when the log is not in the catalog. A book's items carry its `market`
 * (the source's, ETH when the source names none), so an ETH row and a BTC row can never be mistaken for each other.
 */
export function decodeActivity(log, source) {
  let decoded
  try {
    decoded = decodeEventLog({ abi: source.abi, data: log.data, topics: log.topics })
  } catch {
    return undefined
  }
  const block = BigInt(log.blockNumber)
  let era
  let market
  if (source.contract === 'book') {
    market = source.market ?? 'ETH'
    if (!BOOK_MARKETS[market]) return undefined
    era = block < BOOK_MARKETS[market].queueFrom ? 'v0' : 'queue'
    if (era === 'v0' && !BOOK_V0_EVENTS.has(decoded.eventName)) return undefined
  }
  const d = describe(decoded.eventName, decoded.args, market)
  if (!d) return undefined
  return {
    id: `${log.transactionHash}:${log.logIndex}`,
    experiment: source.experiment,
    contract: source.contract,
    event: decoded.eventName,
    block: Number(log.blockNumber),
    tx: log.transactionHash,
    logIndex: Number(log.logIndex),
    ...d,
    account: d.account ? getAddress(d.account) : undefined,
    actor: d.actor ? getAddress(d.actor) : undefined,
    ...(era ? { era } : {}),
    ...(market ? { market } : {}),
  }
}
