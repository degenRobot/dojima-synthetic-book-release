import { describe, expect, it } from 'vitest'
import { encodeAbiParameters, keccak256 } from 'viem'
import {
  cancelOrderActionHash,
  marketOrderPrice,
  packOrder,
  PLACE_ORDER_ACTION,
  placeOrderActionHash,
  toSteps,
} from './orders'
import { OrderType, Side, StpMode, TimeInForce } from './types'

const base = {
  marketId: 1,
  sizeSteps: 200,
  priceTicks: 550248,
  side: Side.Buy,
  postOnly: true,
  reduceOnly: false,
  stpMode: StpMode.ExpireMaker,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.GTC,
}

describe('packOrder', () => {
  it('places each field at its documented bit offset', () => {
    const packed = packOrder(base)
    expect(packed >> 70n).toBe(1n)
    expect((packed >> 38n) & 0xffffffffn).toBe(200n)
    expect((packed >> 14n) & 0xffffffn).toBe(550248n)
    // postOnly (bit 1) and Limit (bit 5)
    expect((packed >> 6n) & 0xffn).toBe(0b0010_0010n)
    expect((packed >> 1n) & 0x1fn).toBe(1n)
    expect(packed & 1n).toBe(0n)
  })

  it('encodes a reduce-only IOC market sell', () => {
    const flags =
      (packOrder({
        ...base,
        side: Side.Sell,
        postOnly: false,
        reduceOnly: true,
        orderType: OrderType.Market,
        timeInForce: TimeInForce.IOC,
      }) >>
        6n) &
      0xffn
    expect(flags).toBe(BigInt(1 | (1 << 2) | (3 << 6)))
  })

  it('fits in 88 bits', () => {
    const packed = packOrder({ ...base, marketId: 0xffff, sizeSteps: 2 ** 32 - 1, priceTicks: 2 ** 24 - 1 })
    expect(packed < 1n << 88n).toBe(true)
  })

  it('rejects out-of-range ticks', () => {
    expect(() => packOrder({ ...base, priceTicks: 2 ** 24 })).toThrow()
  })
})

describe('placeOrderActionHash', () => {
  it('matches RouterCodec.placeHash with only the permit flag', () => {
    const orderData = packOrder(base)
    const expected = keccak256(
      encodeAbiParameters(
        [
          { type: 'bytes32' },
          { type: 'uint8' },
          { type: 'uint88' },
          { type: 'uint16' },
          { type: 'uint64' },
          { type: 'uint16' },
        ],
        [PLACE_ORDER_ACTION, 1, orderData, 0, 0n, 0],
      ),
    )
    expect(placeOrderActionHash(orderData)).toBe(expected)
  })
})

describe('toSteps', () => {
  it('converts the documented example', () => {
    expect(toSteps('0.0002', '0.000001')).toBe(200)
    expect(toSteps('55024.8', '0.1')).toBe(550248)
  })

  it('rounds down rather than up', () => {
    expect(toSteps('0.0002009', '0.000001')).toBe(200)
  })
})

describe('marketOrderPrice', () => {
  it('bounds buys above and sells below mark', () => {
    expect(Number(marketOrderPrice(2000, Side.Buy, 0.01))).toBeCloseTo(2020)
    expect(Number(marketOrderPrice(2000, Side.Sell, 0.01))).toBeCloseTo(1980)
  })

  it('refuses a mark that is not a positive finite number', () => {
    for (const mark of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
      expect(() => marketOrderPrice(mark, Side.Buy, 0.01)).toThrow('not positive')
  })
})

describe('cancelOrderActionHash', () => {
  it('matches the selector, market and resting ID encoding computed by cast', () => {
    // cast keccak $(cast abi-encode 'f(bytes32,uint256,uint256)' $(cast keccak RISE_PERPS_CANCEL_ORDER_V1) 1 15)
    expect(cancelOrderActionHash(1, 15n)).toBe('0xe65b50251994856c77d07a9cc456bc0e0a237ac72aae30292a2025e1a0d25f48')
  })
})
