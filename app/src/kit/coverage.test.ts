import { describe, expect, it } from 'vitest'
import { FULL, activityCoverage, clockOf, flowsCoverage, historyCoverage, scannedWords } from './coverage'
import { getBackendState, markBehind, oldestStamp, resetBackendState, stampOf } from './backendCache'
import { parsePoolFlows } from '../book/poolFlows'
import { parsePoolHistory } from '../book/poolHistory'

const NOW = 1_794_829_400_000
const flowsBody = (flows: Record<string, unknown>, top: Record<string, unknown> = {}) => ({
  ...top,
  market: 'ETH',
  stepSeconds: 3600,
  buckets: [],
  coverage: { scannedThrough: 100, head: 100, backfilled: true, lastScanAt: NOW, error: null, flows },
})
const caughtUp = { caughtUp: true, scannedThrough: '59740635', head: '59740635', lastSyncAt: NOW - 5_000, error: null, truncated: false, completeFrom: 1794583728 }

describe('flows coverage', () => {
  it('is complete and current when caught up and synced recently (as the live backend answers)', () => {
    const c = flowsCoverage(flowsBody(caughtUp), NOW)
    expect(c).toMatchObject({ complete: true, stale: false, truncated: false, scannedThrough: 59740635, head: 59740635, at: NOW - 5_000 })
    expect(c.error).toBeUndefined()
  })

  it('is partial while not caught up, with how far it has scanned', () => {
    const c = flowsCoverage(flowsBody({ ...caughtUp, caughtUp: false, scannedThrough: '1200', head: '1500' }), NOW)
    expect(c.complete).toBe(false)
    expect(c.stale).toBe(false)
    expect(scannedWords(c)).toBe('block 1,200 of 1,500')
  })

  it('is partial when the top level says complete: false, even with no flows coverage', () => {
    expect(flowsCoverage(flowsBody(caughtUp, { complete: false }), NOW).complete).toBe(false)
    expect(flowsCoverage({ complete: false, buckets: [] }, NOW).complete).toBe(false)
  })

  it('is stale when the last sync is older than 2 minutes, or the server reports an error', () => {
    expect(flowsCoverage(flowsBody({ ...caughtUp, lastSyncAt: NOW - 119_000 }), NOW).stale).toBe(false)
    expect(flowsCoverage(flowsBody({ ...caughtUp, lastSyncAt: NOW - 121_000 }), NOW).stale).toBe(true)
    const e = flowsCoverage(flowsBody({ ...caughtUp, error: 'rpc 429' }), NOW)
    expect(e).toMatchObject({ stale: true, error: 'rpc 429', at: NOW - 5_000 })
  })

  it('says when the flows do not reach back to the start', () => {
    expect(flowsCoverage(flowsBody({ ...caughtUp, truncated: true, completeFrom: 1794700000 }), NOW)).toMatchObject({ truncated: true, completeFrom: 1794700000 })
  })

  it('counts a response with no coverage (an older indexer) as complete and current', () => {
    expect(flowsCoverage({ buckets: [] }, NOW)).toEqual(FULL)
    expect(parsePoolFlows({ market: 'ETH', stepSeconds: 1, buckets: [] }).coverage).toEqual(FULL)
  })

  it('reads lastSyncAt in seconds as well as milliseconds', () => {
    expect(flowsCoverage(flowsBody({ ...caughtUp, lastSyncAt: (NOW - 5_000) / 1000 }), NOW).at).toBe(NOW - 5_000)
  })

  it('rides along on the parsed flows', () => {
    expect(parsePoolFlows(flowsBody({ ...caughtUp, caughtUp: false }), NOW).coverage.complete).toBe(false)
  })
})

describe('history coverage', () => {
  const body = (history: Record<string, unknown>) => ({ market: 'ETH', stepSeconds: 300, points: [], coverage: { history } })
  it('is current with a sample in the last 15 minutes', () => {
    expect(historyCoverage(body({ lastSampleAt: NOW - 14 * 60_000, error: null }), NOW).stale).toBe(false)
  })
  it('is stale with no sample for 15 minutes, or an error', () => {
    expect(historyCoverage(body({ lastSampleAt: NOW - 16 * 60_000, error: null }), NOW)).toMatchObject({ stale: true, at: NOW - 16 * 60_000 })
    expect(historyCoverage(body({ lastSampleAt: NOW, error: 'sampler stopped' }), NOW)).toMatchObject({ stale: true, error: 'sampler stopped' })
  })
  it('rides along on the parsed history', () => {
    expect(parsePoolHistory(body({ lastSampleAt: NOW - 16 * 60_000 }), NOW).coverage.stale).toBe(true)
    expect(parsePoolHistory({ market: 'ETH', stepSeconds: 300, points: [] }).coverage).toEqual(FULL)
  })
})

describe('activity coverage', () => {
  const body = (c: Record<string, unknown>) => ({ items: [], coverage: { scannedThrough: 10, head: 12, backfilled: true, lastScanAt: NOW - 1000, error: null, ...c } })
  it('is current when backfilled and scanned recently', () => {
    expect(activityCoverage(body({}), NOW)).toMatchObject({ complete: true, stale: false, truncated: false, scannedThrough: 10, head: 12 })
  })
  it('is stale after 2 minutes without a scan, or with an error', () => {
    expect(activityCoverage(body({ lastScanAt: NOW - 3 * 60_000 }), NOW).stale).toBe(true)
    expect(activityCoverage(body({ error: { message: 'boom' } }), NOW)).toMatchObject({ stale: true, error: '{"message":"boom"}' })
  })
  it('is incomplete while backfilling, and truncated when the server says so', () => {
    expect(activityCoverage(body({ backfilled: false }), NOW).complete).toBe(false)
    expect(activityCoverage(body({ truncated: true, completeFrom: 1794000000 }), NOW)).toMatchObject({ truncated: true, completeFrom: 1794000000 })
  })
})

describe('server clock (coverage.now)', () => {
  // The device clock runs 5 minutes fast; the server synced 5 s before its own now.
  const fast = NOW + 5 * 60_000
  const withNow = (c: Record<string, unknown>, serverNow?: unknown) => ({ coverage: { ...(serverNow === undefined ? {} : { now: serverNow }), ...c } })

  it('measures age against coverage.now when sent, so a fast device clock does not show false staleness', () => {
    expect(flowsCoverage(withNow({ flows: caughtUp }, NOW), fast).stale).toBe(false)
    expect(activityCoverage(withNow({ backfilled: true, lastScanAt: NOW - 5_000 }, NOW), fast).stale).toBe(false)
    expect(historyCoverage(withNow({ history: { lastSampleAt: NOW - 60_000 } }, NOW), fast + 20 * 60_000).stale).toBe(false)
  })

  it('still finds staleness by the server clock', () => {
    expect(flowsCoverage(withNow({ flows: caughtUp }, NOW + 3 * 60_000), NOW).stale).toBe(true)
    expect(historyCoverage(withNow({ history: { lastSampleAt: NOW - 16 * 60_000 } }, NOW), NOW - 60 * 60_000).stale).toBe(true)
  })

  it('falls back to the browser clock without coverage.now, or with an unusable one', () => {
    expect(flowsCoverage(withNow({ flows: caughtUp }), fast).stale).toBe(true)
    expect(flowsCoverage(withNow({ flows: caughtUp }, null), fast).stale).toBe(true)
    expect(clockOf(withNow({}, 'soon'), 42)).toBe(42)
    expect(clockOf(withNow({}, NOW / 1000), 42)).toBe(NOW)
  })
})

describe('ponder-last and partial answers', () => {
  const body = (c: Record<string, unknown>) => ({ coverage: { now: NOW, scannedThrough: 10, head: 12, backfilled: true, lastScanAt: NOW - 1000, error: null, ...c } })
  it('ponder-last is stale as of ponderAt, even when the scanner scanned just now', () => {
    expect(activityCoverage(body({ source: 'ponder-last', ponderAt: NOW - 30_000, ponderAgeMs: 30_000 }), NOW)).toMatchObject({ stale: true, at: NOW - 30_000, complete: true })
  })
  it('ponder-last without ponderAt uses the server clock less ponderAgeMs', () => {
    expect(activityCoverage(body({ source: 'ponder-last', ponderAgeMs: 45_000 }), NOW + 5 * 60_000).at).toBe(NOW - 45_000)
  })
  it('partial is incomplete with its block, and not stale by itself', () => {
    expect(activityCoverage(body({ partial: true, fromBlock: 59_900_000, source: 'own' }), NOW)).toMatchObject({ complete: false, partialFrom: 59_900_000, stale: false })
  })
  it('a normal answer (with the new chainBlock) is unchanged', () => {
    expect(activityCoverage(body({ source: 'ponder', chainBlock: 12 }), NOW)).toMatchObject({ complete: true, stale: false, partialFrom: undefined })
  })
})

describe('stamps and the banner state', () => {
  it('prefers the remembered read time (not answering) over the server time (answering, stale)', () => {
    expect(stampOf({ asOf: 5, behindSince: 3 })).toEqual({ at: 5 })
    expect(stampOf({ behindSince: 3 })).toEqual({ at: 3, behind: true })
    expect(stampOf({})).toBeUndefined()
    expect(oldestStamp([undefined, { at: 9 }, { at: 4, behind: true }])).toEqual({ at: 4, behind: true })
  })

  it('records a route answering with stale data apart from routes that fail', () => {
    resetBackendState()
    markBehind('pool-flows:ETH', NOW - 300_000)
    expect(getBackendState()).toMatchObject({ down: false, behind: true, behindSince: NOW - 300_000 })
    markBehind('pool-history:ETH', NOW - 900_000)
    expect(getBackendState().behindSince).toBe(NOW - 900_000)
    markBehind('pool-history:ETH', undefined)
    markBehind('pool-flows:ETH', undefined)
    expect(getBackendState()).toMatchObject({ down: false, behind: false })
  })
})
