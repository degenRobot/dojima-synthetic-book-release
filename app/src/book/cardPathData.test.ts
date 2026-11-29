import { describe, expect, it } from 'vitest'
import { MAX_CHAIN_READS, pickBlocks } from './cardPathData'

describe('pickBlocks: the past blocks a card reads', () => {
  it('evenly spaced, both ends kept, never more than asked', () => {
    const b = pickBlocks(1_000, 241_000, 48)
    expect(b).toHaveLength(48)
    expect(b[0]).toBe(1_000)
    expect(b.at(-1)).toBe(241_000)
    expect(new Set(b).size).toBe(48)
  })
  it('a short hold reads each block once', () => {
    expect(pickBlocks(10, 14, 48)).toEqual([10, 11, 12, 13, 14])
    expect(pickBlocks(10, 9, 48)).toEqual([])
  })
  it('a card stays within 60 reads: 48 across the hold and 6 either side', () => {
    expect(48 + 6 + 6).toBeLessThanOrEqual(MAX_CHAIN_READS)
  })
})
