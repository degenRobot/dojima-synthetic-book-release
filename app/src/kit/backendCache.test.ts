import { beforeEach, describe, expect, it } from 'vitest'
import { asOfTime, getBackendState, markDown, markUp, recall, remember, resetBackendState, retryAfter, withMemory } from './backendCache'

describe('backend outages', () => {
  beforeEach(() => resetBackendState())

  it('remembers the last good answer and serves it, marked with its time, while the route fails', async () => {
    const ok = await withMemory('k', 'route', async () => ({ status: 'ok', n: 1 }))
    expect(ok).toEqual({ status: 'ok', n: 1 })
    const at = recall<{ n: number }>('k')!.at
    const stale = await withMemory('k', 'route', async () => {
      throw new Error('timeout')
    })
    expect(stale).toEqual({ status: 'ok', n: 1, asOf: at })
  })

  it('when a route is slow, serves the last good answer at once and hands over the real one when it lands', async () => {
    await withMemory('s', 'slow', async () => ({ v: 1 }))
    let late: unknown
    const later = (ms: number, v: number) => () => new Promise<{ v: number }>((ok) => setTimeout(() => ok({ v }), ms))
    const r = await withMemory('s', 'slow', later(60, 2), { slowAfter: 10, late: (d) => (late = d) })
    expect(r.v).toBe(1)
    expect(r.asOf).toBeTypeOf('number')
    await new Promise((ok) => setTimeout(ok, 80))
    expect(late).toEqual({ v: 2 })
    // With nothing remembered it keeps waiting for the answer.
    expect(await withMemory('fresh', 'slow', later(30, 3), { slowAfter: 5 })).toEqual({ v: 3 })
  })

  it('says whether every failing route has its last good answer showing', async () => {
    await withMemory('a', 'ra', async () => ({ v: 1 }))
    const fail = async () => {
      throw new Error('503')
    }
    await withMemory('a', 'ra', fail)
    expect(getBackendState()).toMatchObject({ down: true, stale: true })
    await expect(withMemory('b', 'rb', fail)).rejects.toThrow()
    expect(getBackendState()).toMatchObject({ down: true, stale: false })
    markUp('rb')
    expect(getBackendState().stale).toBe(true)
    markUp('ra')
    expect(getBackendState()).toMatchObject({ down: false, stale: false })
  })

  it('fails when nothing was ever read', async () => {
    await expect(
      withMemory('never', 'route', async () => {
        throw new Error('timeout')
      }),
    ).rejects.toThrow('timeout')
  })

  it('backs off 5, 10, 20, 40 s, then once a minute, and resets when the route answers', () => {
    expect([1, 2, 3, 4, 5, 9].map(retryAfter)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000])
    expect(retryAfter(0)).toBe(60_000)
    markDown('r')
    markDown('r')
    markUp('r')
    remember('x', { a: 1 }, 123)
    expect(recall('x')).toEqual({ at: 123, data: { a: 1 } })
  })

  it('an "as of" label from an earlier day carries its date', () => {
    const now = new Date(2026, 10, 16, 9, 0).getTime()
    const today = asOfTime(new Date(2026, 10, 16, 8, 5).getTime(), now)
    const yesterday = asOfTime(new Date(2026, 10, 15, 14, 5).getTime(), now)
    expect(today).not.toMatch(/Nov|11/)
    expect(yesterday).toMatch(/15/)
    expect(yesterday.length).toBeGreaterThan(today.length)
  })
})
