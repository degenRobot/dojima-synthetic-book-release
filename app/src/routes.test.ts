import { describe, expect, it } from 'vitest'
import { resolveRoute } from './routes'

describe('resolveRoute', () => {
  it('keeps trade routes and falls back to home', () => {
    expect(resolveRoute('#/trade/eth/synthetic')).toBe('/trade/eth/synthetic')
    expect(resolveRoute('#/nowhere')).toBe('/home')
    expect(resolveRoute('')).toBe('/home')
  })
  it('resolves the How page and its section links', () => {
    expect(resolveRoute('#/how')).toBe('/how')
    expect(resolveRoute('#/how/queue')).toBe('/how')
    expect(resolveRoute('#/however')).toBe('/home')
  })
})
