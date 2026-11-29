import type { Activity } from '@dojima/book-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The indexer is configured; fetch and the chain are stubbed per test.
vi.mock('../config/env', async (orig) => {
  const real = (await orig()) as { env: Record<string, unknown> }
  return { ...real, env: { ...real.env, bookApi: 'http://indexer.test' } }
})
const chain = vi.hoisted(() => ({ head: 10_000n, logs: [] as Activity[], scanned: [] as string[] }))
vi.mock('../kit/onchain', async (orig) => ({ ...((await orig()) as object), testnetClient: { getBlockNumber: async () => chain.head } }))
vi.mock('@dojima/book-sdk', async (orig) => {
  const real = (await orig()) as object
  return {
    ...real,
    scanActivity: async (_c: unknown, sources: { address: string; market?: string }[]) => {
      chain.scanned.push(...sources.map((s) => `${s.market ?? 'ETH'}:${s.address.toLowerCase()}`))
      return chain.logs.filter((l) => sources.some((s) => (s.market ?? 'ETH') === (l.market ?? 'ETH')))
    },
  }
})

const { BOOK, loadFills } = await import('./book')
const { loadBookHistory, TRADER_ACTIVITY_MAX } = await import('./bookHistory')
const { MARKET_SOURCES, bookMarketOf, loadActivity } = await import('./activity')
const { bookSourceWords, getBackendState, resetBackendState } = await import('../kit/backendCache')

const BTC_BOOK = MARKET_SOURCES.find((s) => s.market === 'BTC')!.address as `0x${string}`
const ME = '0x8790beDEdBb8c3db1729eaf53d2C77Ea90aEc182' as const
const NOW = Date.now()
const coverage = { now: NOW, scannedThrough: 9_999, head: 10_000, backfilled: true, lastScanAt: NOW - 1_000, error: null, source: 'ponder' }

let n = 0
const item = (market: 'ETH' | 'BTC', kind: Activity['kind'] = 'fill', account: string = ME, block = 9_000 + ++n): Activity =>
  ({
    id: `0x${block.toString(16)}:${n}`,
    experiment: 'syntheticBook',
    contract: 'book',
    event: kind === 'fill' ? 'Filled' : 'Queued',
    block,
    tx: `0x${'ab'.repeat(32)}`,
    logIndex: n,
    kind,
    label: `${kind} ${market}`,
    account,
    market,
    ...(kind === 'fill' ? { fill: { source: 'queue', sizeDelta: '1', price: '1', newSize: '1', realizedPnl: '0', fee: '0' } } : {}),
  }) as unknown as Activity

type Reply = { status?: number; json: unknown } | 'timeout'
let routes: Record<string, Reply> = {}
const asked: string[] = []
beforeEach(() => {
  routes = {}
  asked.length = 0
  chain.logs = []
  chain.scanned = []
  resetBackendState()
  vi.stubGlobal('fetch', async (url: string) => {
    const u = new URL(url)
    asked.push(u.pathname + u.search)
    const hit = Object.entries(routes).find(([k]) => (u.pathname + u.search).startsWith(k))?.[1]
    if (!hit || hit === 'timeout') throw new Error('network')
    return new Response(JSON.stringify(hit.json), { status: hit.status ?? 200, headers: { 'content-type': 'application/json' } })
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('the book a market belongs to', () => {
  it('is ETH for the ETH book and BTC for the BTC book', () => {
    expect(bookMarketOf(BOOK)).toBe('ETH')
    expect(bookMarketOf(BTC_BOOK)).toBe('BTC')
    expect(bookMarketOf(BTC_BOOK.toUpperCase().replace('0X', '0x'))).toBe('BTC')
  })
})

describe('loadFills', () => {
  for (const [market, book] of [
    ['ETH', BOOK],
    ['BTC', BTC_BOOK],
  ] as const) {
    it(`${market}: reads /book/fills?market=${market} when the indexer answers, with no chain scan`, async () => {
      const fills = [item(market), item(market, 'queue'), item(market)]
      routes['/book/fills'] = { json: { coverage, market, fills } }
      const r = await loadFills(ME, 10, book)
      expect(asked).toEqual([`/book/fills?market=${market}&limit=10&trader=${ME}`])
      expect(r.source).toBe('indexer')
      expect(r.items.map((i) => i.market)).toEqual([market, market])
      expect(r.asOf).toBeUndefined()
      expect(chain.scanned).toEqual([])
    })

    it(`${market}: falls back to that book's own chain logs, decoded in ${market}, when the indexer does not answer`, async () => {
      chain.logs = [item('ETH'), item('BTC')]
      const r = await loadFills(undefined, 10, book)
      expect(r.source).toBe('chain')
      expect(r.reason).toBe('the stats service is not answering')
      expect(r.items.map((i) => i.market)).toEqual([market])
      expect(getBackendState().down).toBe(true)
    })

    it(`${market}: a 503 with unavailable: true shows the last good answer "as of" when it was read, not an empty list`, async () => {
      routes['/book/fills'] = { json: { coverage, market, fills: [item(market)] } }
      await loadFills(undefined, 10, book)
      routes['/book/fills'] = { status: 503, json: { error: 'no complete data', unavailable: true } }
      const r = await loadFills(undefined, 10, book)
      expect(r.source).toBe('indexer')
      expect(r.items).toHaveLength(1)
      expect(r.asOf).toBeGreaterThan(0)
      expect(getBackendState()).toMatchObject({ down: true, stale: true })
      expect(chain.scanned).toEqual([])
    })
  }

  it('marks a stale answer (the server says its scan stopped) with the server time', async () => {
    routes['/book/fills'] = { json: { coverage: { ...coverage, lastScanAt: NOW - 10 * 60_000 }, market: 'BTC', fills: [item('BTC')] } }
    const r = await loadFills(undefined, 10, BTC_BOOK)
    expect(r.behindSince).toBe(NOW - 10 * 60_000)
    expect(getBackendState().behind).toBe(true)
  })
})

describe('loadFills with the new coverage', () => {
  it('ponder-last: stale as of ponderAt, or now minus ponderAgeMs', async () => {
    routes['/book/fills'] = { json: { coverage: { ...coverage, source: 'ponder-last', ponderAgeMs: 90_000 }, market: 'BTC', fills: [item('BTC')] } }
    expect((await loadFills(undefined, 10, BTC_BOOK)).behindSince).toBe(NOW - 90_000)
  })
  it('partial: recent activity only, from its block', async () => {
    routes['/book/fills'] = { json: { coverage: { ...coverage, partial: true, fromBlock: 9_400 }, market: 'ETH', fills: [item('ETH')] } }
    const r = await loadFills(undefined, 10, BOOK)
    expect(r).toMatchObject({ source: 'indexer', partialFrom: 9_400 })
    expect(r.behindSince).toBeUndefined()
  })
})

describe('loadBookHistory', () => {
  it('ETH: reads /book/activity (up to 500) and keeps the trader’s own events', async () => {
    routes['/book/activity'] = { json: { coverage, items: [item('ETH'), item('ETH', 'fill', '0x0000000000000000000000000000000000000001')] } }
    const r = await loadBookHistory(ME, BOOK)
    expect(asked[0]).toBe(`/book/activity?experiment=syntheticBook&account=${ME}&limit=500`)
    expect(r).toMatchObject({ source: 'indexer', complete: true, cap: 500, head: 10_000 })
    expect(r.items).toHaveLength(1)
  })

  it('BTC: reads /book/traders/0x…?market=BTC (it is not in /book/activity)', async () => {
    routes['/book/traders/'] = { json: { coverage, market: 'BTC', trader: {}, fills: [], activity: [item('BTC', 'queue'), item('BTC')] } }
    const r = await loadBookHistory(ME, BTC_BOOK)
    expect(asked).toEqual([`/book/traders/${ME}?market=BTC&limit=500`])
    expect(r).toMatchObject({ source: 'indexer', complete: true, cap: TRADER_ACTIVITY_MAX })
    expect(r.items.map((i) => i.market)).toEqual(['BTC', 'BTC'])
  })

  it('BTC: a full page of 500 is not the complete history, and says how far back it goes', async () => {
    routes['/book/traders/'] = { json: { coverage, market: 'BTC', activity: Array.from({ length: TRADER_ACTIVITY_MAX }, () => item('BTC')) } }
    const r = await loadBookHistory(ME, BTC_BOOK)
    expect(r.complete).toBe(false)
    expect(r.cap).toBe(500)
    expect(r.oldestBlock).toBe(r.items.at(-1)!.block)
  })

  it('BTC: Ponder’s last good answer (ponder-last) is stale as of ponderAt', async () => {
    const ponderAt = NOW - 4 * 60_000
    routes['/book/traders/'] = { json: { coverage: { ...coverage, source: 'ponder-last', ponderAt, ponderAgeMs: 240_000 }, market: 'BTC', activity: [item('BTC')] } }
    const r = await loadBookHistory(ME, BTC_BOOK)
    expect(r).toMatchObject({ source: 'indexer', behindSince: ponderAt, complete: true })
    expect(getBackendState()).toMatchObject({ behind: true, behindSince: ponderAt })
  })

  it('BTC: a partial answer (the scanner’s window) is never complete, and says from which block', async () => {
    routes['/book/traders/'] = { json: { coverage: { ...coverage, partial: true, fromBlock: 9_500 }, market: 'BTC', activity: [item('BTC')] } }
    const r = await loadBookHistory(ME, BTC_BOOK)
    expect(r).toMatchObject({ complete: false, partialFrom: 9_500 })
    expect(r.behindSince).toBeUndefined()
  })

  for (const [market, book] of [
    ['ETH', BOOK],
    ['BTC', BTC_BOOK],
  ] as const) {
    it(`${market}: falls back to that book's chain logs, decoded in ${market}, when the indexer does not answer`, async () => {
      chain.logs = [item('ETH'), item('BTC')]
      const r = await loadBookHistory(ME, book)
      expect(r).toMatchObject({ source: 'chain', complete: false, head: 10_000 })
      expect(r.items.map((i) => i.market)).toEqual([market])
    })

    it(`${market}: a 503 after a good read shows the remembered history "as of", not the chain`, async () => {
      const ok = market === 'ETH' ? { json: { coverage, items: [item('ETH')] } } : { json: { coverage, market, activity: [item('BTC')] } }
      const key = market === 'ETH' ? '/book/activity' : '/book/traders/'
      routes[key] = ok
      await loadBookHistory(ME, book)
      routes[key] = { status: 503, json: { unavailable: true } }
      const r = await loadBookHistory(ME, book)
      expect(r.source).toBe('indexer')
      expect(r.asOf).toBeGreaterThan(0)
      expect(r.items).toHaveLength(1)
      expect(chain.scanned).toEqual([])
    })
  }
})

describe('loadActivity and the BTC book', () => {
  it('a BTC book feed reads /book/fills?market=BTC', async () => {
    routes['/book/fills'] = { json: { coverage, market: 'BTC', fills: [item('BTC')] } }
    const r = await loadActivity({ experiment: 'syntheticBook', market: 'BTC', limit: 5 })
    expect(asked).toEqual(['/book/fills?market=BTC&limit=5'])
    expect(r.source.kind).toBe('indexer')
    expect(r.items[0].market).toBe('BTC')
  })

  it('a BTC book feed falls back to the BTC book’s chain logs', async () => {
    chain.logs = [item('ETH'), item('BTC')]
    const r = await loadActivity({ experiment: 'syntheticBook', market: 'BTC' })
    expect(r.source.kind).toBe('chain')
    expect(r.items.map((i) => i.market)).toEqual(['BTC'])
  })

  it('one account’s activity adds their BTC book events, newest first', async () => {
    const eth = item('ETH', 'fill', ME, 100)
    const btc = item('BTC', 'fill', ME, 200)
    routes['/book/activity'] = { json: { coverage, items: [eth] } }
    routes['/book/traders/'] = { json: { coverage, market: 'BTC', activity: [btc] } }
    const r = await loadActivity({ account: ME, limit: 10 })
    expect(r.items.map((i) => i.market)).toEqual(['BTC', 'ETH'])
  })

  it('one account’s activity still shows when the BTC book read fails', async () => {
    routes['/book/activity'] = { json: { coverage, items: [item('ETH')] } }
    const r = await loadActivity({ account: ME })
    expect(r.items).toHaveLength(1)
  })

  it('a 503 with unavailable: true on /book/activity is the indexer not answering, not "still backfilling"', async () => {
    routes['/book/activity'] = { status: 503, json: { unavailable: true } }
    const r = await loadActivity({})
    expect(r.source).toMatchObject({ kind: 'chain', reason: 'the indexer did not answer' })
  })
})

describe('the source note', () => {
  const full = 'Full history from the Dojima indexer.'
  it('says the list is current, stale (as of), partial, or from the chain', () => {
    expect(bookSourceWords({ source: 'indexer' }, full)).toBe(full)
    expect(bookSourceWords({ source: 'indexer', behindSince: NOW }, full)).toMatch(/^As of .+: the stats service answers but has not updated since then\. Full history/)
    expect(bookSourceWords({ source: 'indexer', partialFrom: 9_400 }, full)).toBe(
      'Showing recent activity only, from block 9,400: the stats service could not read its full history. Older entries are not shown.',
    )
    expect(bookSourceWords({ source: 'chain', reason: 'the stats service is not answering' }, full)).toMatch(/^Last 80 minutes, read from the chain, because/)
  })
})
