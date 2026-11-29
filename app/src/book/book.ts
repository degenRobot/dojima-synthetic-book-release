import { useQuery } from '@tanstack/react-query'
import { encodeAbiParameters, formatUnits, getAddress, hexToBigInt, keccak256, numberToHex, type Address, type Hex } from 'viem'
import { riseTestnet } from '../config/chain'
import { env } from '../config/env'
import type { Activity } from '@dojima/book-sdk'
import { bookMarketOf, indexerJson, recentBookActivity, recentChainActivity } from './activity'
import { markBehind, withMemory } from '../kit/backendCache'
import { activityCoverage } from '../kit/coverage'
import { labsAddresses } from './addresses'
import { syntheticInterface } from './interfaces'
import { testnetClient } from '../kit/onchain'
import type { LabsCall } from '../kit/wallet'

/**
 * Experiment 2, the synthetic queue book (`SyntheticQueueBook.sol`, design in docs/design/synthetic-book-queue.md).
 * Reads, the review maths the ticket shows before signing, and the queue read from storage.
 */
export const BOOK = labsAddresses.proxies.syntheticBook
export const bookAbi = syntheticInterface.abi

const read = <T,>(functionName: string, args: readonly unknown[] = [], address: Address = BOOK) => testnetClient.readContract({ address, abi: bookAbi, functionName, args } as never) as Promise<T>
export const bookCall = (label: string, functionName: string, args: readonly unknown[], address: Address = BOOK): LabsCall => ({ label, address, abi: bookAbi, functionName, args })

/** 18-decimal fixed point as a JS number. */
export const num = (v: bigint) => Number(formatUnits(v, 18))

/** RISEx's ETH market on testnet: sizes in 0.001 ETH steps, at least 0.1 ETH per order (read from the venue on 13 Nov). */
export const STEP = 0.001
export const MIN_ORDER = 0.1
export const STEP_WEI = 10n ** 15n
export const MIN_ORDER_WEI = 10n ** 17n

/** A book's size rules: RISEx's step and minimum order for its market, and the asset sizes are in. */
export type SizeRules = { step: number; minOrder: number; base: string }
export const ETH_RULES: SizeRules = { step: STEP, minOrder: MIN_ORDER, base: 'ETH' }
const decimalsOf = (step: number) => Math.max(0, Math.round(-Math.log10(step)))

export type RawParams = {
  maxLongOI: bigint
  maxShortOI: bigint
  maxLeverage: number
  maintenanceBps: number
  winFeeBps: number
  liquidationRewardBps: number
  maxMidMarkBps: number
  marketSlippageBps: number
  poolCoverBps: number
  opensPaused: boolean
}
type RawPosition = { size: bigint; entryPrice: bigint; collateral: bigint }

export type Side = -1 | 0 | 1

/** The book as plain numbers (ETH and USD), what the maths below works on. */
export type BookState = {
  mark: number
  /** RISEx mid read on chain; undefined when one side of RISEx's book is empty. Includes the book's own order. */
  mid?: number
  queueSide: Side
  /** ETH still waiting, after fills RISEx made that nobody has settled yet. */
  waiting: number
  /** ETH RISEx has filled on the resting order since the last settlement. */
  unsettled: number
  /** Price of the resting order; 0 when there is none. */
  restingPrice: number
  /** About when RISEx stops filling the resting order, unix seconds; 0 = never or none */
  restingExpiry: number
  longOI: number
  shortOI: number
  netSize: number
  venueSize: number
  poolValue: number
  totalShares: number
  totalCollateral: number
  maxLongOI: number
  maxShortOI: number
  maxLeverage: number
  maintenance: number
  winFee: number
  /** Liquidator's reward, a share of the value closed; absent on states built without it. */
  liquidationReward?: number
  maxMidMark: number
  marketSlippage: number
  poolCover: number
  opensPaused: boolean
  /** Fee on order size, a share of each fill's value (0.0005 = 0.05%); 0 on a book without it. */
  tradeFee: number
}

export function toBookState(r: {
  mark: bigint
  mid?: bigint
  queue: readonly [number, bigint, bigint, bigint]
  totals: readonly [bigint, bigint, bigint, bigint, bigint]
  venueSize: bigint
  poolValue: bigint
  params: RawParams
  restingExpiry?: bigint
  tradeFeeBps?: number
}): BookState {
  const [side, waiting, unsettled, resting] = r.queue
  const [totalShares, totalCollateral, netSize, longOI, shortOI] = r.totals
  const p = r.params
  return {
    mark: num(r.mark),
    mid: r.mid === undefined ? undefined : num(r.mid),
    queueSide: (Math.sign(Number(side)) as Side) || 0,
    waiting: num(waiting),
    unsettled: num(unsettled),
    restingPrice: num(resting),
    restingExpiry: Number(r.restingExpiry ?? 0n),
    longOI: num(longOI),
    shortOI: num(shortOI),
    netSize: num(netSize),
    venueSize: num(r.venueSize),
    poolValue: num(r.poolValue),
    totalShares: num(totalShares),
    totalCollateral: num(totalCollateral),
    maxLongOI: num(p.maxLongOI),
    maxShortOI: num(p.maxShortOI),
    maxLeverage: p.maxLeverage,
    maintenance: p.maintenanceBps / 10_000,
    winFee: p.winFeeBps / 10_000,
    liquidationReward: p.liquidationRewardBps / 10_000,
    maxMidMark: p.maxMidMarkBps / 10_000,
    marketSlippage: p.marketSlippageBps / 10_000,
    poolCover: p.poolCoverBps / 10_000,
    opensPaused: p.opensPaused,
    tradeFee: (r.tradeFeeBps ?? 0) / 10_000,
  }
}

/** Every view the page needs, in one multicall. `midPrice` reverts while RISEx has no bid or no ask. */
export function useBook(address: Address = BOOK, enabled = true) {
  return useQuery({
    enabled,
    queryKey: ['labs', 'book', address],
    queryFn: async () => {
      const [mark, mid, queue, totals, venueSize, poolValue, params, restingExpiry, tradeFeeBps] = await Promise.all([
        read<bigint>('markPrice', [], address),
        read<bigint>('midPrice', [], address).catch(() => undefined),
        read<readonly [number, bigint, bigint, bigint]>('queueView', [], address),
        read<readonly [bigint, bigint, bigint, bigint, bigint]>('totals', [], address),
        read<bigint>('venueSize', [], address),
        read<bigint>('poolValue', [], address),
        read<RawParams>('params', [], address),
        // absent on an implementation without order expiry
        read<bigint>('restingExpiresAt', [], address).catch(() => 0n),
        // absent (reverts) on a book not yet upgraded to the fee on order size: no fee
        read<number>('tradeFeeBps', [], address).then(Number).catch(() => 0),
      ])
      return toBookState({ mark, mid, queue, totals, venueSize, poolValue, params, restingExpiry, tradeFeeBps })
    },
    refetchInterval: 20_000,
  })
}

/** One trader as plain numbers. `size` and `entry` already include a RISEx fill nobody has settled yet. */
export type TraderState = {
  /** Signed ETH, settled position plus any unsettled fill. */
  size: number
  entry: number
  collateral: number
  /** Collateral plus unrealised P&L at mark, the unsettled fill included. */
  equity: number
  /** Signed ETH still waiting in the queue. */
  waiting: number
  /** Signed ETH RISEx filled that the next transaction turns into a position. */
  filled: number
  shares: number
  settledSize: number
}

/**
 * Merge an unsettled fill (at the resting price) into the settled position, as the contract's `_applyFill` will
 * on the next transaction. A queued open adds at the resting price. A queued close sits on the other side: it
 * reduces the size, keeps the entry, and moves the realised P&L (less the win fee on a gain) into collateral.
 * Orders never flip a position, so a reducing fill is never larger than the position.
 */
export function withUnsettledFill(
  p: { size: number; entry: number; collateral: number; equity: number },
  filled: number,
  restingPrice: number,
  mark: number,
  winFee = 0,
) {
  if (filled === 0) return { size: p.size, entry: p.entry, collateral: p.collateral, equity: p.equity }
  const size = round(p.size + filled)
  if (p.size === 0 || Math.sign(p.size) === Math.sign(filled)) {
    const entry = size === 0 ? 0 : (Math.abs(p.size) * p.entry + Math.abs(filled) * restingPrice) / Math.abs(size)
    return { size, entry, collateral: p.collateral, equity: p.equity + filled * (mark - restingPrice) }
  }
  const realised = -filled * (restingPrice - p.entry)
  const fee = realised > 0 ? realised * winFee : 0
  // Past zero the contract records bad debt and leaves collateral at zero.
  const collateral = Math.max(0, p.collateral + realised - fee)
  const entry = size === 0 ? 0 : p.entry
  return { size, entry, collateral, equity: collateral + size * (mark - entry) }
}

export type RawTrader = { shares: bigint; collateral: bigint; size: number; entry: number; equity: number; waiting: number; filled: number }

export function useTrader(address: Address | undefined, book: Address = BOOK, enabled = true) {
  return useQuery({
    enabled: !!address && enabled,
    queryKey: ['labs', 'book', book, 'mine', address],
    queryFn: async (): Promise<RawTrader> => {
      const [shares, position, equity, order] = await Promise.all([
        read<bigint>('sharesOf', [address], book),
        read<RawPosition>('positionOf', [address], book),
        read<bigint>('equityOf', [address], book),
        read<readonly [bigint, bigint]>('orderOf', [address], book),
      ])
      return { shares, collateral: position.collateral, size: num(position.size), entry: num(position.entryPrice), equity: num(equity), waiting: num(order[0]), filled: num(order[1]) }
    },
    refetchInterval: 20_000,
  })
}

/** The trader as the page shows them: an unsettled RISEx fill already counts as position. */
export function traderView(r: RawTrader, b: BookState): TraderState {
  const merged = withUnsettledFill({ size: r.size, entry: r.entry, collateral: num(r.collateral), equity: r.equity }, r.filled, b.restingPrice, b.mark, b.winFee)
  return { ...merged, waiting: r.waiting, filled: r.filled, shares: num(r.shares), settledSize: r.size }
}

/** Mark at which equity meets maintenance: long (s·e − c) / (s(1 − k)), short (c + s·e) / (s(1 + k)). */
export function liquidationPrice(size: number, entry: number, collateral: number, maintenance: number) {
  if (size === 0) return undefined
  const s = Math.abs(size)
  const p = size > 0 ? (s * entry - collateral) / (s * (1 - maintenance)) : (collateral + s * entry) / (s * (1 + maintenance))
  return p > 0 ? p : undefined
}

/** The size as whole steps of the market (0.001 ETH by default), in 18-decimal units, or a reason it is not one. */
export function parseSize(raw: string, rules: SizeRules = ETH_RULES): bigint | string {
  const v = raw.trim()
  if (!/^\d*\.?\d+$/.test(v)) return `Enter a size in ${rules.base}`
  const [w, f = ''] = v.split('.')
  if (f.length > 18) return 'Size: too many decimals'
  const wei = BigInt(w || '0') * 10n ** 18n + BigInt((f + '0'.repeat(18)).slice(0, 18))
  if (wei === 0n) return `Enter a size in ${rules.base}`
  const stepWei = 10n ** BigInt(18 - decimalsOf(rules.step))
  if (wei % stepWei !== 0n) return stepMessage(rules)
  return wei
}

const stepMessage = (rules: SizeRules) => `Size: steps of ${rules.step.toFixed(decimalsOf(rules.step))} ${rules.base}`
const offStep = (size: number, rules: SizeRules) => Math.abs(size / rules.step - Math.round(size / rules.step)) > 1e-6

export type OpenPlan = {
  /** Why the contract would refuse it, as the button should say it. */
  refusal?: string
  /** ETH that matches traders waiting on the other side now, at the mid. */
  match: number
  /** ETH that joins the queue. */
  wait: number
  /** Whether what waits gets a resting order on RISEx (under 0.1 ETH it waits for a trader instead). */
  rests: boolean
  price?: number
  notional: number
  /** Equity the contract requires: (position + this order) × mark ÷ max leverage. */
  requiredMargin: number
  /** Fee on order size for the whole order, in USDC (included in requiredMargin). */
  fee: number
  sizeAfter: number
  liquidation?: number
}

const gap = (a: number, b: number) => Math.abs(a - b) / b

/**
 * Whether the queue gets a resting order after an order on `side` leaves `wait` ETH waiting. The contract places
 * one order for the whole queue, so it is the queue's total that must reach RISEx's minimum, not this order alone.
 */
export function queueRestsAfter(b: BookState, side: 1 | -1, wait: number, rules: SizeRules = ETH_RULES): boolean {
  if (wait <= 0) return false
  const total = b.queueSide === side ? b.waiting + wait : wait
  return total >= rules.minOrder - 1e-9
}

/**
 * What `open(long, size)` would do, in the contract's order of checks, so the ticket can say it before signing
 * and disable itself with the contract's own reason.
 */
export function planOpen(b: BookState, t: TraderState | undefined, long: boolean, size: number, rules: SizeRules = ETH_RULES): OpenPlan {
  const sign = long ? 1 : -1
  const opposite = b.queueSide === -sign
  const match = opposite ? Math.min(size, b.waiting) : 0
  const wait = round(size - match)
  const pos = t?.size ?? 0
  const notional = size * b.mark
  const price = b.mid
  // Fee on order size: the matched part pays it at mid as it fills, the waiting part is held for it at mark.
  const fee = (match * (price ?? b.mark) + (size - match) * b.mark) * b.tradeFee
  const requiredMargin = ((Math.abs(pos) + size) * b.mark) / b.maxLeverage + fee
  const sizeAfter = round(pos + sign * size)
  const entryAfter = price === undefined ? undefined : (Math.abs(pos) * (t?.entry ?? 0) + size * price) / Math.abs(sizeAfter || 1)
  const plan: OpenPlan = {
    match,
    wait,
    rests: queueRestsAfter(b, sign, wait, rules),
    price,
    notional,
    requiredMargin,
    fee,
    sizeAfter,
    liquidation: entryAfter === undefined || !t ? undefined : liquidationPrice(sizeAfter, entryAfter, Math.max(0, t.collateral - fee), b.maintenance),
  }
  const refuse = (refusal: string) => ({ ...plan, refusal })
  if (t && t.waiting !== 0) return refuse('You already have an order waiting')
  if (offStep(size, rules)) return refuse(stepMessage(rules))
  if (b.mid === undefined) return refuse('RISEx has no bid or no ask right now')
  if (gap(b.mid, b.mark) > b.maxMidMark) return refuse('RISEx price is too far from mark right now')
  if (b.opensPaused) return refuse('New positions are paused')
  if (pos !== 0 && Math.sign(pos) !== sign) return refuse(`Close your ${pos > 0 ? 'long' : 'short'} first`)
  if (size < rules.minOrder - 1e-9) return refuse(`Minimum order is ${rules.minOrder} ${rules.base}`)
  const room = openRoom(b, long, rules)
  if (size > room.sideRoom + 1e-9) return refuse(sideCapMessage(room, rules))
  // The contract checks margin after the match, at mark: a long matched at a mid above mark (a short below) starts that much down.
  const matchLoss = price === undefined ? 0 : match * Math.max(0, long ? price - b.mark : b.mark - price)
  if ((t?.equity ?? 0) - matchLoss < requiredMargin) return refuse('Not enough margin: deposit first')
  if (size > room.coverRoom + 1e-9) return refuse(coverMessage(b, room, rules))
  return plan
}

/** How much more one side can open now, and which of the book's two limits sets it. */
export type OpenRoom = {
  long: boolean
  /** The side's cap (`maxLongOI` / `maxShortOI`), a limit set on the book. */
  sideCap: number
  /** Open plus waiting on that side. */
  sideUsed: number
  /** Cap less used, floored to whole steps, at least 0. */
  sideRoom: number
  /** The largest side the pool can back: pool value ÷ (mark × poolCover). */
  coverMax: number
  /** The larger side now, fills RISEx made counted in. */
  largerSide: number
  /** Largest order the pool cover allows now: 0 when the pool is already short of cover; Infinity when it does not bind (only the matched part adds to it). */
  coverRoom: number
}

/**
 * The two limits an open meets, as the contract checks them (`_order` in SyntheticQueueBookCore.sol):
 * the side cap counts open plus waiting on the order's side; the pool cover counts open interest after the order
 * matches, and only the matched part adds to it (what waits adds nothing until RISEx fills it).
 */
export function openRoom(b: BookState, long: boolean, rules: SizeRules = ETH_RULES): OpenRoom {
  const sign = long ? 1 : -1
  const sideCap = long ? b.maxLongOI : b.maxShortOI
  const sideUsed = round((long ? b.longOI : b.shortOI) + (b.queueSide === sign ? b.waiting + b.unsettled : 0))
  const sideRoom = floorStep(Math.max(0, sideCap - sideUsed), rules)
  // The contract settles RISEx's fills first, so they count as open interest by the time it checks cover.
  const longOI = b.longOI + (b.queueSide > 0 ? b.unsettled : 0)
  const shortOI = b.shortOI + (b.queueSide < 0 ? b.unsettled : 0)
  const largerSide = round(Math.max(longOI, shortOI))
  const coverMax = b.mark > 0 && b.poolCover > 0 ? b.poolValue / (b.mark * b.poolCover) : Infinity
  // Matching m adds m to both sides, so the larger side grows by m.
  const matchRoom = Math.max(0, coverMax - largerSide)
  const opposite = b.queueSide === -sign ? b.waiting : 0
  // Already past cover (the pool lost value or fills landed): the contract refuses every open, matched or not.
  const coverRoom = largerSide > coverMax + 1e-12 ? 0 : matchRoom >= opposite ? Infinity : floorStep(matchRoom, rules)
  return { long, sideCap, sideUsed, sideRoom, coverMax, largerSide, coverRoom }
}

const fmtSize = (n: number, rules: SizeRules) => `${Number(n.toFixed(decimalsOf(rules.step))).toLocaleString('en-US', { maximumFractionDigits: decimalsOf(rules.step) })} ${rules.base}`

export function sideCapMessage(r: OpenRoom, rules: SizeRules = ETH_RULES) {
  const who = r.long ? 'Longs' : 'Shorts'
  const left = r.sideRoom >= rules.minOrder - 1e-9 ? `up to ${fmtSize(r.sideRoom, rules)} can still open` : 'nothing more can open on that side now'
  return `${who} on this book are capped at ${fmtSize(r.sideCap, rules)} (a limit set on the book) and ${fmtSize(r.sideUsed, rules)} is taken: ${left}`
}

export function coverMessage(b: BookState, r: OpenRoom, rules: SizeRules = ETH_RULES) {
  const pool = b.poolValue.toLocaleString('en-US', { maximumFractionDigits: 0 })
  const left =
    r.largerSide > r.coverMax + 1e-12
      ? 'no new position can open until liquidity is added or positions close'
      : r.coverRoom >= rules.minOrder - 1e-9 && Number.isFinite(r.coverRoom)
        ? `up to ${fmtSize(r.coverRoom, rules)} can match now`
        : 'nothing more can match now'
  return `The pool (${pool} USDC) can back up to ${fmtSize(r.coverMax, rules)} on either side and ${fmtSize(r.largerSide, rules)} is open: ${left}. Adding liquidity raises this`
}

function floorStep(x: number, rules: SizeRules) {
  return Math.floor(x / rules.step + 1e-9) * rules.step
}

export type ClosePlan = {
  refusal?: string
  /** At market: ETH that would close now (matched plus filled on RISEx within the limit). */
  closes?: number
  /** ETH matched with waiting traders now. */
  match: number
  /** Through the queue: ETH that waits. At market: ETH sold or bought on RISEx now. */
  rest: number
  rests: boolean
  price?: number
  /** At market: what the trader gives up against the mark, before RISEx's taker fee. */
  cost?: number
  pnl?: number
}

/** Book levels as [price, size] numbers, best first. */
export type Level = [number, number]

/** Average fill price for `size` against levels, best first; undefined when the book is too thin. */
export function walk(levels: Level[], size: number): number | undefined {
  let left = size
  let value = 0
  for (const [p, q] of levels) {
    const take = Math.min(left, q)
    value += take * p
    left = round(left - take)
    if (left <= 0) return value / size
  }
  return undefined
}

/**
 * What an immediate-or-cancel order limited at `limit` would fill against `levels`: a sell takes bids at or
 * above the limit, a buy takes asks at or below it. Returns the size filled and its average price.
 */
export function walkCapped(levels: Level[], size: number, limit: number, sell: boolean): { filled: number; price?: number } {
  let left = size
  let value = 0
  for (const [p, q] of levels) {
    if (sell ? p < limit - 1e-9 : p > limit + 1e-9) break
    const take = Math.min(left, q)
    value += take * p
    left = round(left - take)
    if (left <= 0) break
  }
  const filled = round(size - left)
  return { filled, price: filled > 0 ? value / filled : undefined }
}

/** Takes the book's own resting order out of RISEx's levels: it is cancelled before any close runs. */
export function withoutOwnOrder(levels: Level[], price: number, size: number): Level[] {
  if (!price || !size) return levels
  return levels.map(([p, q]): Level => (Math.abs(p - price) < 1e-6 ? [p, round(Math.max(0, q - size))] : [p, q])).filter(([, q]) => q > 0)
}

function closeChecks(t: TraderState | undefined, size: number, rules: SizeRules): string | undefined {
  const held = Math.abs(t?.size ?? 0)
  if (!held) return 'No position to close'
  if (offStep(size, rules)) return stepMessage(rules)
  if (size > held + 1e-9) return 'More than your position'
  return undefined
}

/** `close(size)`: an order on the other side through the queue. No slippage; what is not matched waits. */
export function planClose(b: BookState, t: TraderState | undefined, size: number, rules: SizeRules = ETH_RULES): ClosePlan {
  const long = (t?.size ?? 0) > 0
  // Closing a long is a sell: it matches longs waiting in the queue.
  const match = b.queueSide === (long ? 1 : -1) ? Math.min(size, b.waiting) : 0
  const rest = round(size - match)
  const price = b.mid
  const plan: ClosePlan = { match, rest, rests: queueRestsAfter(b, long ? -1 : 1, rest, rules), price, pnl: t && price !== undefined ? (long ? 1 : -1) * size * (price - t.entry) : undefined }
  const why = closeChecks(t, size, rules)
  if (why) return { ...plan, refusal: why }
  if (t && t.waiting !== 0) return { ...plan, refusal: 'Cancel your waiting order first' }
  if (b.mid === undefined) return { ...plan, refusal: 'RISEx has no bid or no ask right now' }
  if (gap(b.mid, b.mark) > b.maxMidMark) return { ...plan, refusal: 'RISEx price is too far from mark right now' }
  if (t && t.equity < Math.abs(t.size) * b.mark * b.maintenance) return { ...plan, refusal: 'Below maintenance: this position can only be liquidated' }
  return plan
}

/**
 * `closeAtMarket(size, worstPrice)`: matches waiting traders at mid, then trades the rest on RISEx at once.
 * `bids`/`asks` are RISEx's levels from the hosted API, with the book's own resting order taken out.
 */
export function planCloseAtMarket(b: BookState, t: TraderState | undefined, size: number, bids: Level[], asks: Level[], rules: SizeRules = ETH_RULES): ClosePlan {
  const long = (t?.size ?? 0) > 0
  const sign = long ? 1 : -1
  // The contract drops the caller's own waiting order before matching, so it is not liquidity for this close.
  const own = t && Math.sign(t.waiting) === b.queueSide ? Math.abs(t.waiting) : 0
  const available = b.queueSide === sign ? Math.max(0, round(b.waiting - own)) : 0
  const match = Math.min(size, available)
  const rest = round(size - match)
  const midOk = b.mid !== undefined && gap(b.mid, b.mark) <= b.maxMidMark
  const matchPrice = midOk ? b.mid! : b.mark
  // RISEx's leg is immediate-or-cancel, limited at mark ∓ marketSlippage: what lies past it does not fill.
  const limit = long ? b.mark * (1 - b.marketSlippage) : b.mark * (1 + b.marketSlippage)
  let market = rest > 0 ? walkCapped(long ? bids : asks, rest, limit, long) : { filled: 0, price: undefined as number | undefined }
  // Under 0.1 ETH RISEx only takes the order when it reduces the book's own RISEx position.
  const reducesVenue = (n: number) => (long ? b.venueSize >= n - 1e-9 : -b.venueSize >= n - 1e-9)
  const tooSmall = market.filled > 0 && market.filled < rules.minOrder - 1e-9 && !reducesVenue(market.filled)
  if (tooSmall) market = { filled: 0, price: undefined }
  const closes = round(match + market.filled)
  const price = closes > 0 ? (match * matchPrice + market.filled * (market.price ?? 0)) / closes : undefined
  const plan: ClosePlan = {
    match,
    rest,
    rests: false,
    closes,
    price,
    cost: price === undefined ? undefined : sign * closes * (b.mark - price),
    pnl: t && price !== undefined ? sign * closes * (price - t.entry) : undefined,
  }
  const why = closeChecks(t, size, rules)
  if (why) return { ...plan, refusal: why }
  if (closes <= 0)
    return { ...plan, refusal: tooSmall || (rest > 0 && rest < rules.minOrder - 1e-9 && !reducesVenue(rest)) ? 'Too small for RISEx right now: close through the queue' : 'Not enough depth on RISEx near the mark right now' }
  if (t && plan.pnl !== undefined && t.collateral + plan.pnl < 0) return { ...plan, refusal: 'The fill would cost more than your margin' }
  return plan
}

/** The limit for `closeAtMarket`: the lowest average accepted when selling (closing a long), the highest when buying. */
export function worstPrice(estimate: number, long: boolean, slippage: number): bigint {
  const p = long ? estimate * (1 - slippage) : estimate * (1 + slippage)
  return BigInt(Math.round(p * 100)) * 10n ** 16n
}

/**
 * Whether the resting order needs `tendOrder()`: a fill to settle, an order RISEx has expired (it stays listed but
 * cannot fill), or a price that has drifted from the venue's mid.
 */
export function needsTend(b: BookState, venueMid: number | undefined, tolerance = 0.0005, nowSec = Date.now() / 1000, rules: SizeRules = ETH_RULES): 'fill' | 'expired' | 'stale' | undefined {
  if (b.unsettled > 0) return 'fill'
  // RISEx's own boundary ran 3 seconds after the round time on testnet
  if (b.queueSide !== 0 && b.restingPrice && b.restingExpiry && nowSec >= b.restingExpiry + 3) return 'expired'
  if (b.queueSide === 0 || !venueMid) return undefined
  if (!b.restingPrice) return b.waiting >= rules.minOrder - 1e-9 ? 'stale' : undefined
  return gap(b.restingPrice, venueMid) > tolerance ? 'stale' : undefined
}

function round(x: number) {
  return Math.round(x * 1e9) / 1e9
}

// ============ The queue, read from storage ============

/** ERC-7201 base of `SyntheticQueueBook`'s storage, and the slots of the fields the page reads (checked live on 13 Nov). */
export const STORAGE_BASE = 0x56bdd3f76db7008748b079d35cc5de3dfaef75720f5a8bcac183fe47280b8b00n
const QUEUE = STORAGE_BASE + 12n
const HEAD = STORAGE_BASE + 13n
const PENDING = STORAGE_BASE + 14n

const slotHex = (n: bigint) => numberToHex(n, { size: 32 })
/** Slot of `pending[trader]` (queue index + 1). */
export const pendingSlot = (trader: Address) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [trader, PENDING]))
/** Slot of `queue[i].trader`; `.size` is the next slot. */
export const entrySlot = (i: bigint) => hexToBigInt(keccak256(slotHex(QUEUE))) + 2n * i

export type QueueEntry = { index: number; trader: Address; size: number }
export type QueueRead = { head: number; length: number; entries: QueueEntry[]; /** Live entries exist past the ones listed. */ more: boolean }

type RpcItem = { id: number; result?: Hex; error?: { code: number; message: string } }
type Post = (body: unknown) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms))

/**
 * `eth_getStorageAt` for each slot in one JSON-RPC batch. A missing or failed item throws rather than read as zero
 * (an empty queue on a rate limit would be wrong); 429s and item errors retry with the viem client's backoff
 * (5 retries, 700 ms doubling).
 */
export async function readSlots(slots: Hex[], post: Post, retries = 5, delay = 700, address: Address = BOOK): Promise<bigint[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await post(slots.map((s, id) => ({ jsonrpc: '2.0', id, method: 'eth_getStorageAt', params: [address, s, 'latest'] })))
      if (!r.ok) throw new Error(`RPC ${r.status}`)
      const out = (await r.json()) as RpcItem[]
      if (!Array.isArray(out)) throw new Error('RPC: not a batch response')
      return slots.map((_, i) => {
        const item = out.find((o) => o.id === i)
        if (!item || item.error || item.result === undefined) throw new Error(`RPC: ${item?.error?.message ?? 'missing item'}`)
        return hexToBigInt(item.result)
      })
    } catch (e) {
      if (attempt >= retries) throw e
      await sleep((1 << attempt) * delay)
    }
  }
}

const postTo =
  (rpc: string): Post =>
  (body) =>
    fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

/**
 * Entries still waiting from the head, in order, up to `max` live ones. Cancelled entries in the middle keep a
 * zero-size slot, so the read pages past them (at most `scan` slots in all) instead of counting them.
 */
export async function readQueue(max = 12, post: Post = postTo(riseTestnet.rpcUrls.default.http[0]), page = 16, scan = 128, address: Address = BOOK): Promise<QueueRead> {
  const [length, head] = await readSlots([slotHex(QUEUE), slotHex(HEAD)], post, 5, 700, address)
  const end = length > head ? length : head
  const entries: QueueEntry[] = []
  let i = head
  while (i < end && entries.length < max && i - head < BigInt(scan)) {
    const n = Number(end - i < BigInt(page) ? end - i : BigInt(page))
    const slots: Hex[] = []
    for (let k = 0; k < n; k++) {
      const s = entrySlot(i + BigInt(k))
      slots.push(slotHex(s), slotHex(s + 1n))
    }
    const words = await readSlots(slots, post, 5, 700, address)
    for (let k = 0; k < n && entries.length < max; k++) {
      const size = num(words[2 * k + 1])
      if (size > 0) entries.push({ index: Number(i) + k, trader: getAddress(numberToHex(words[2 * k], { size: 20 })), size })
    }
    i += BigInt(n)
  }
  const last = entries.length ? BigInt(entries[entries.length - 1].index) + 1n : i
  return { head: Number(head), length: Number(length), entries, more: entries.length >= max && last < end }
}

/**
 * The trader's place: how many orders and how much ETH wait ahead of them. RISEx's unsettled fills are handed out
 * from the head, so they are taken off the front first, as the contract's `orderOf` does.
 */
export function placeInQueue(entries: QueueEntry[], trader: Address | undefined, unsettled: number) {
  if (!trader) return undefined
  let left = unsettled
  let ahead = 0
  let orders = 0
  for (const e of entries) {
    const remaining = Math.max(0, e.size - left)
    left = Math.max(0, left - e.size)
    if (e.trader.toLowerCase() === trader.toLowerCase()) return { position: orders + 1, ahead: round(ahead) }
    if (remaining > 0) {
      ahead += remaining
      orders++
    }
  }
  return undefined
}

export function useQueue(enabled: boolean, address: Address = BOOK) {
  return useQuery({
    enabled,
    queryKey: ['labs', 'book', address, 'queue'],
    queryFn: () => readQueue(12, undefined, 16, 128, address),
    refetchInterval: 20_000,
  })
}

// ============ Fills: from the indexer when one is configured, otherwise from recent chain logs ============

export type BookFill = Activity & { fill: NonNullable<Activity['fill']> }
/**
 * `asOf`: the indexer is not answering and this is its last good answer, read then. `behindSince`: it answered, but
 * says its scan stopped then. `reason`: why the chain was read instead.
 */
export type FillsResult = { items: BookFill[]; source: 'indexer' | 'chain'; asOf?: number; behindSince?: number; reason?: string; partialFrom?: number }

const isFill = (a: Activity): a is BookFill => a.kind === 'fill' && !!a.fill

/**
 * Recent `Filled` items, newest first, for any market's book: `/book/fills?market=` when `VITE_BOOK_API`
 * answers. When it does not (a timeout, a 5xx, a 503 with no complete data), its last good answer for the same read
 * shows "as of" the time it was read; with none remembered, the book's last 5,000 blocks of logs, decoded in its own
 * market, and the page says so.
 */
export async function loadFills(trader?: Address, limit = 10, book: Address = BOOK): Promise<FillsResult> {
  const market = bookMarketOf(book)
  let reason = 'no indexer is configured'
  if (env.bookApi) {
    const q = new URLSearchParams({ market, limit: String(limit) })
    if (trader) q.set('trader', trader)
    try {
      return await withMemory(`fills:${market}:${trader?.toLowerCase() ?? ''}:${limit}`, `book-fills:${market}`, async () => {
        const body = await indexerJson<{ fills: Activity[]; coverage?: { backfilled?: boolean } }>(`/book/fills?${q}`)
        if (body.coverage?.backfilled === false) throw new Error('the indexer is still backfilling')
        const c = activityCoverage(body)
        const r: FillsResult = { items: body.fills.filter(isFill), source: 'indexer', behindSince: c.stale ? (c.at ?? Date.now()) : undefined, partialFrom: c.partialFrom }
        markBehind(`book-fills:${market}`, r.behindSince)
        return r
      })
    } catch {
      reason = 'the stats service is not answering'
    }
  }
  const scan = book.toLowerCase() === BOOK.toLowerCase() ? await recentChainActivity('syntheticBook') : await recentBookActivity(book)
  const items = scan.items.filter((i) => isFill(i) && (!trader || i.account?.toLowerCase() === trader.toLowerCase())) as BookFill[]
  return { items: items.slice(0, limit), source: 'chain', reason }
}

export function useFills(trader?: Address, book: Address = BOOK, limit = 10) {
  return useQuery({ queryKey: ['labs', 'book', book, 'fills', trader ?? '', limit], queryFn: () => loadFills(trader, limit, book), refetchInterval: 20_000 })
}

export const FILL_SOURCE: Record<string, string> = { queue: 'Matched', resting: 'RISEx fill', market: 'At market' }
