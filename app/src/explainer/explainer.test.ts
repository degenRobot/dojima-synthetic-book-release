import { describe, expect, it } from 'vitest'
import { activeSectionAt } from './Explainer'

const tops = (...ys: number[]) => ys.map((top, i) => ({ id: `s${i + 1}`, top }))

describe('activeSectionAt', () => {
  it('is the first section while the reader is above them all (the hero)', () => {
    expect(activeSectionAt(tops(600, 1400, 2200), 300)).toBe('s1')
  })
  it('is the last section whose top has passed the line', () => {
    expect(activeSectionAt(tops(-900, 120, 900), 300)).toBe('s2')
  })
  it('lands on the right section after a jump across several', () => {
    expect(activeSectionAt(tops(-3000, -2000, -800, 200), 300)).toBe('s4')
  })
  it('is undefined with no sections laid out', () => {
    expect(activeSectionAt([], 300)).toBeUndefined()
  })
})
