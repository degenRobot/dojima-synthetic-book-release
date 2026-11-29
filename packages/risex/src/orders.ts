import { encodeAbiParameters, keccak256, toBytes, type Hex } from 'viem'
import type { Builder } from './builder'
import { type OrderType, Side, type StpMode, type TimeInForce, type MarketConfig } from './types'

export const PLACE_ORDER_ACTION = keccak256(toBytes('RISE_PERPS_PLACE_ORDER_V1'))
export const CANCEL_ORDER_ACTION = keccak256(toBytes('RISE_PERPS_CANCEL_ORDER_V1'))

/** Header flag bits for the place-order action hash. 0x01 (permit) is always set. */
export const HEADER_PERMIT = 0x01
export const HEADER_BUILDER = 0x02
export const HEADER_CONTRACT_SIGNER = 0x08
export const HEADER_CLIENT_ORDER_ID = 0x04
export const HEADER_TTL = 0x10

const ORDER_VERSION = 1n
const MAX_PRICE_TICKS = 2 ** 24 - 1
const MAX_SIZE_STEPS = 2 ** 32 - 1

export type OrderParams = {
  marketId: number
  sizeSteps: number
  priceTicks: number
  side: Side
  postOnly: boolean
  reduceOnly: boolean
  stpMode: StpMode
  orderType: OrderType
  timeInForce: TimeInForce
}

/**
 * Packs an order into the router's uint88:
 * [87:70] marketId · [69:38] sizeSteps · [37:14] priceTicks · [13:6] flags · [5:1] version · [0] reserved
 */
export function packOrder(o: OrderParams): bigint {
  if (o.priceTicks < 0 || o.priceTicks > MAX_PRICE_TICKS) throw new Error('priceTicks out of uint24 range')
  if (o.sizeSteps <= 0 || o.sizeSteps > MAX_SIZE_STEPS) throw new Error('sizeSteps out of uint32 range')
  const flags =
    (o.side & 1) |
    (Number(o.postOnly) << 1) |
    (Number(o.reduceOnly) << 2) |
    ((o.stpMode & 3) << 3) |
    ((o.orderType & 1) << 5) |
    ((o.timeInForce & 3) << 6)
  return (
    (BigInt(o.marketId) << 70n) |
    (BigInt(o.sizeSteps) << 38n) |
    (BigInt(o.priceTicks) << 14n) |
    (BigInt(flags) << 6n) |
    (ORDER_VERSION << 1n)
  )
}

/**
 * Action hash the permit commits to, matching the RISEx router codec. Tagged V3 orders include a fee word (parts per million).
 */
export function placeOrderActionHash(
  orderData: bigint,
  opts: { builder?: Builder; contractPermit?: boolean; clientOrderId?: bigint; ttlUnits?: number } = {},
): Hex {
  const builder = opts.builder
  const clientOrderId = opts.clientOrderId ?? 0n
  const ttlUnits = opts.ttlUnits ?? 0
  const headerFlags =
    HEADER_PERMIT |
    (builder ? HEADER_BUILDER : 0) |
    (opts.contractPermit ? HEADER_CONTRACT_SIGNER : 0) |
    (clientOrderId !== 0n ? HEADER_CLIENT_ORDER_ID : 0) |
    (ttlUnits !== 0 ? HEADER_TTL : 0)
  if (builder) {
    if (!builder.id || !builder.feePpm) throw new Error('Tagged orders require a positive builder ID and fee')
    return keccak256(
      encodeAbiParameters(
        [
          { type: 'bytes32' },
          { type: 'uint8' },
          { type: 'uint88' },
          { type: 'uint16' },
          { type: 'uint16' },
          { type: 'uint64' },
          { type: 'uint16' },
        ],
        [PLACE_ORDER_ACTION, headerFlags, orderData, builder.id, builder.feePpm, clientOrderId, ttlUnits],
      ),
    )
  }
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'uint8' },
        { type: 'uint88' },
        { type: 'uint16' },
        { type: 'uint64' },
        { type: 'uint16' },
      ],
      [PLACE_ORDER_ACTION, headerFlags, orderData, 0, clientOrderId, ttlUnits],
    ),
  )
}

/** The cancel hash commits to the resting order ID (`wide_order_id >> 1`), not the API's `order_id` string. */
export function cancelOrderActionHash(marketId: number, restingOrderId: bigint): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }],
      [CANCEL_ORDER_ACTION, BigInt(marketId), restingOrderId],
    ),
  )
}

export const UPDATE_LEVERAGE_ACTION = keccak256(toBytes('RISE_PERPS_UPDATE_LEVERAGE_V1'))
/** The leverage hash: keccak256(abi.encode(action, uint16 marketId, uint8 leverage)), as LibRouterCodecV1.hashLeverage. */
export function leverageActionHash(marketId: number, leverage: number): Hex {
  if (!Number.isInteger(marketId) || marketId < 0 || marketId > 0xffff) throw new Error('Market ID out of range')
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > 255)
    throw new Error('Leverage must be a whole number from 1 to 255')
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint16' }, { type: 'uint8' }],
      [UPDATE_LEVERAGE_ACTION, marketId, leverage],
    ),
  )
}

/** Decimal string → integer count of `step`, rounding down. Avoids float error on small steps. */
export function toSteps(value: string, step: string, roundUp = false): number {
  const scale = Math.max(decimals(value), decimals(step))
  const v = toScaled(value, scale)
  const s = toScaled(step, scale)
  if (s === 0n) throw new Error('step is zero')
  return Number(roundUp ? (v + s - 1n) / s : v / s)
}

export function sizeToSteps(size: string, market: MarketConfig): number {
  return toSteps(size, market.step_size)
}

export function priceToTicks(price: string, market: MarketConfig, roundUp = false): number {
  return toSteps(price, market.step_price, roundUp)
}

/**
 * Slippage-bounded limit for a market order: buys cap above mark, sells floor below it.
 * RISEx rejects prices outside `match_price_band` of mark, so callers should keep slippage inside it.
 */
export function marketOrderPrice(markPrice: number, side: Side, slippage: number): string {
  // The on-chain deviation band would reject the result anyway; failing here names the cause
  if (!Number.isFinite(markPrice) || markPrice <= 0) throw new Error(`Mark price is not positive: ${markPrice}`)
  const p = side === Side.Buy ? markPrice * (1 + slippage) : markPrice * (1 - slippage)
  return p.toFixed(8)
}

function decimals(x: string): number {
  const i = x.indexOf('.')
  return i === -1 ? 0 : x.length - i - 1
}

function toScaled(x: string, scale: number): bigint {
  const [whole, frac = ''] = x.trim().split('.')
  return BigInt((whole || '0') + frac.padEnd(scale, '0').slice(0, scale))
}
