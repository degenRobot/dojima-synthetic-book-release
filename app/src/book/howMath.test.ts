import { describe, expect, it } from 'vitest'
import { matchSplit } from './howMath'

describe('matchSplit', () => {
  it('matches the smaller side and rests the rest', () => {
    expect(matchSplit(0.9, 0.5)).toEqual({ matched: 0.5, waiting: 0.4, side: 1, rests: true })
    expect(matchSplit(0.2, 1.2)).toEqual({ matched: 0.2, waiting: 1, side: -1, rests: true })
  })
  it('leaves nothing waiting when the sides are equal', () => {
    expect(matchSplit(0.7, 0.7)).toEqual({ matched: 0.7, waiting: 0, side: 0, rests: false })
  })
  it('places no RISEx order for a remainder under the minimum', () => {
    expect(matchSplit(0.55, 0.5)).toEqual({ matched: 0.5, waiting: 0.05, side: 1, rests: false })
    expect(matchSplit(0.6, 0.5).rests).toBe(true)
  })
  it('snaps slider noise to the size step', () => {
    expect(matchSplit(0.1 + 0.2, 0).waiting).toBe(0.3)
  })
  it('keeps a custom step exact and holds the minimum strictly', () => {
    expect(matchSplit(0.125, 0, 0.1, 0.125).waiting).toBe(0.125)
    expect(matchSplit(0.0995, 0, 0.1, 0.0005).rests).toBe(false)
  })
})
