import { describe, expect, it } from 'vitest'
import { lowestFreeSlot, middleFreeSlot } from './nonces'

const state = (anchor: number, bits: bigint) => ({
  nonce_anchor: String(anchor),
  current_bitmap_index: 0,
  bitmap: `0x${bits.toString(16)}`,
})

describe('lowestFreeSlot', () => {
  it('skips used low bits', () => {
    expect(lowestFreeSlot(state(3, 0b111n))).toEqual({ anchor: 3, bitmap: 3 })
  })

  it('moves to the next anchor when all 208 slots are used', () => {
    expect(lowestFreeSlot(state(3, (1n << 208n) - 1n))).toEqual({ anchor: 4, bitmap: 0 })
  })

  it('skips slots reserved by signatures still in flight, into the next anchor', () => {
    const reserved = new Set(['3:3', '3:4', '4:0'])
    const taken = (s: { anchor: number; bitmap: number }) => reserved.has(`${s.anchor}:${s.bitmap}`)
    expect(lowestFreeSlot(state(3, 0b111n), taken)).toEqual({ anchor: 3, bitmap: 5 })
    expect(lowestFreeSlot(state(3, (1n << 208n) - 1n), taken)).toEqual({ anchor: 4, bitmap: 1 })
    expect(() => lowestFreeSlot(state(3, (1n << 208n) - 1n), () => true)).toThrow('No free nonce slot')
  })
})

describe('middleFreeSlot', () => {
  it('starts at the middle of the bitmap', () => {
    expect(middleFreeSlot(state(0, 0n))).toEqual({ anchor: 0, bitmap: 104 })
  })

  it('walks outward from the middle', () => {
    expect(middleFreeSlot(state(0, 1n << 104n))).toEqual({ anchor: 0, bitmap: 105 })
  })

  it('stays in the current anchor', () => {
    expect(() => middleFreeSlot(state(0, (1n << 208n) - 1n))).toThrow()
  })
})
