import { bookApiUrl } from '../config/bookApi'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { env } from '../config/env'
import { BACKEND_TIMEOUT_MS, backendQuery, noteBehind, withMemory } from '../kit/backendCache'
import { historyCoverage, type Coverage } from '../kit/coverage'

/**
 * A synthetic book pool's value and exposure over time, from the labs indexer:
 * `GET /book/pool/history?market=ETH|BTC&range=1d|7d|30d|all`. Numbers arrive as decimal strings (USDC and
 * shares to 6 decimals, sizes in the market's asset, mark in USD); a value the book could not report yet is null.
 */
export type PoolRange = '1d' | '7d' | '30d' | 'all'
export const POOL_RANGES: PoolRange[] = ['1d', '7d', '30d', 'all']

export type PoolPoint = {
  t: number
  block?: number
  poolValue?: number
  sharePrice?: number
  totalShares?: number
  /** Traders' open P&L at mark; the pool's is its negative. */
  tradersPnl?: number
  longOI?: number
  shortOI?: number
  /** Traders' net position (long positive). */
  netSize?: number
  /** The book's position on RISEx, which mirrors the traders' net. */
  venueSize?: number
  mark?: number
}
export type PoolNow = PoolPoint & { unsettled?: number; mirrorGap?: number; venueEquity?: number }
export type PoolHistory = { market: string; stepSeconds: number; points: PoolPoint[]; now?: PoolNow; coverage: Coverage }

const num = (v: unknown) => {
  if (v === null || v === undefined || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

const FIELDS = ['poolValue', 'sharePrice', 'totalShares', 'tradersPnl', 'longOI', 'shortOI', 'netSize', 'venueSize', 'mark', 'unsettled', 'mirrorGap', 'venueEquity'] as const

function point(raw: Record<string, unknown>): PoolNow {
  const p: PoolNow = { t: Number(raw.t), block: num(raw.block) }
  for (const k of FIELDS) {
    const v = num(raw[k])
    if (v !== undefined) p[k] = v
  }
  return p
}

/** The response as numbers; points without a time are dropped, and they come back oldest first. */
export function parsePoolHistory(body: unknown, now = Date.now()): PoolHistory {
  const b = body as { market?: string; stepSeconds?: unknown; points?: unknown; now?: unknown }
  if (!Array.isArray(b?.points)) throw new Error('Unexpected pool history response')
  const points = (b.points as Record<string, unknown>[])
    .map(point)
    .filter((p) => Number.isFinite(p.t) && p.t > 0)
    .sort((x, y) => x.t - y.t)
  return { market: String(b.market ?? ''), stepSeconds: Number(b.stepSeconds ?? 0), points, now: b.now && typeof b.now === 'object' ? point(b.now as Record<string, unknown>) : undefined, coverage: historyCoverage(body, now) }
}

/**
 * `asOf` is set when the backend is not answering and this is the last good answer, read at that time.
 * `behindSince` is set when the backend answered but says its history is stale: the server's last sample.
 */
export type PoolHistoryResult = ({ status: 'ok'; history: PoolHistory } | { status: 'absent' }) & { asOf?: number; behindSince?: number }

/** `absent` when the indexer has no such route yet (404) or none is configured; other failures throw. */
export async function loadPoolHistory(market: string, range: PoolRange, base = env.bookApi): Promise<PoolHistoryResult> {
  if (!base) return { status: 'absent' }
  const r = await fetch(bookApiUrl(base, `/book/pool/history?${new URLSearchParams({ market, range })}`), { signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS) })
  if (r.status === 404) return { status: 'absent' }
  if (!r.ok) throw new Error(`pool history ${r.status}`)
  const history = parsePoolHistory(await r.json())
  return { status: 'ok', history, behindSince: history.coverage.stale ? (history.coverage.at ?? Date.now()) : undefined }
}

export function usePoolHistory(market: string, range: PoolRange) {
  const qc = useQueryClient()
  return useQuery<PoolHistoryResult>({
    queryKey: ['labs', 'pool-history', market, range],
    // A late answer (after the slow mark, when the last good one is already showing) replaces it in place.
    queryFn: () =>
      withMemory(`pool-history:${market}:${range}`, 'pool-history', () => loadPoolHistory(market, range).then(noteBehind(`pool-history:${market}`)), {
        late: (data) => qc.setQueryData(['labs', 'pool-history', market, range], data),
      }),
    ...backendQuery('pool-history'),
  })
}
