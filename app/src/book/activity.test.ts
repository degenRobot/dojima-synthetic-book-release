import { afterEach, describe, expect, it, vi } from 'vitest'

// The feed loader against a backend that answers 503 `unavailable` (backend/indexer: neither Ponder nor a complete
// scanner can answer): it must fall back to its own chain scan, not take the error body for a list
vi.mock('../config/env', () => ({ env: { bookApi: 'http://indexer' } }))
vi.mock('../kit/onchain', () => ({ testnetClient: { getBlockNumber: async () => 10_000n, getLogs: async () => [] } }))

afterEach(() => vi.unstubAllGlobals())

describe('loadActivity and a 503 unavailable', () => {
  it('falls back to the chain and says why, whatever the error body claims about backfill', async () => {
    const body = { unavailable: true, error: 'This answer needs data no source can give completely right now', reason: 'Ponder is not ready, and our own index no longer holds the oldest items', retryAfter: 30, coverage: { backfilled: true, source: 'none' } }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 503 })))
    const { loadActivity } = await import('./activity')
    const r = await loadActivity({ limit: 5 })
    expect(r.items).toEqual([])
    expect(r.source).toMatchObject({ kind: 'chain', reason: 'the indexer did not answer' })
  })
})
