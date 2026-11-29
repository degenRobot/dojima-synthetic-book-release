import { bookApiUrl } from '../config/bookApi'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { env } from '../config/env'
import { BACKEND_TIMEOUT_MS, backendQuery, noteBehind, withMemory } from '../kit/backendCache'
import { flowsCoverage, type Coverage } from '../kit/coverage'
import type { PoolRange } from './poolHistory'

/**
 * What flowed through a synthetic book pool, bucketed over time, from the labs indexer:
 * `GET /book/pool/flows?market=ETH|BTC&range=1d|7d|30d|all`. Each bucket counts fills, opens, closes, the
 * fees the pool earned (on order size and on winning profits), liquidations with the value closed, bad debt and
 * liquidator rewards, and liquidity added and removed. `recent` lists the latest liquidations and closes.
 * Numbers arrive as decimal strings or numbers; USDC to 6 decimals, sizes in the market's asset.
 */
export type FlowBucket = {
  t: number
  volume: number
  fills: number
  opens: number
  closes: number
  tradeFees: number
  winFees: number
  liquidations: number
  liquidatedValue: number
  badDebt: number
  liquidatorRewards: number
  lpAdded: number
  lpRemoved: number
}
export type FlowTotals = Omit<FlowBucket, 't'>
export type FlowRow = {
  t: number
  tx?: string
  trader?: string
  /** 1 long, −1 short. */
  side?: number
  size?: number
  price?: number
  realisedPnl?: number
  fee?: number
  badDebt?: number
  reward?: number
  simulated?: boolean
}
export type PoolFlows = {
  market: string
  stepSeconds: number
  /** Start of the requested range (unix seconds), when the indexer says. `recent` is the latest rows whatever the range. */
  from?: number
  buckets: FlowBucket[]
  totals: FlowTotals
  recent: { liquidations: FlowRow[]; closes: FlowRow[] }
  /** Whether the indexer has caught up, reaches back to the start, and is current. */
  coverage: Coverage
}

const KEYS = ['volume', 'fills', 'opens', 'closes', 'tradeFees', 'winFees', 'liquidations', 'liquidatedValue', 'badDebt', 'liquidatorRewards', 'lpAdded', 'lpRemoved'] as const

const num = (v: unknown) => {
  if (v === null || v === undefined || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

function totalsOf(raw: Record<string, unknown> | undefined): FlowTotals {
  const out = {} as FlowTotals
  for (const k of KEYS) out[k] = num(raw?.[k]) ?? 0
  return out
}

function side(v: unknown): number | undefined {
  if (v === 'long' || v === 'buy') return 1
  if (v === 'short' || v === 'sell') return -1
  const n = num(v)
  return n === undefined ? undefined : Math.sign(n)
}

function row(raw: Record<string, unknown>): FlowRow {
  return {
    t: Number(raw.t ?? raw.time ?? 0),
    tx: typeof raw.tx === 'string' ? raw.tx : undefined,
    trader: typeof raw.trader === 'string' ? raw.trader : undefined,
    side: side(raw.side),
    size: num(raw.size),
    price: num(raw.price),
    realisedPnl: num(raw.realisedPnl ?? raw.realizedPnl ?? raw.pnl),
    fee: num(raw.fee),
    badDebt: num(raw.badDebt),
    reward: num(raw.reward),
    simulated: raw.simulated === true,
  }
}

/** The response as numbers: buckets oldest first, recent rows newest first, totals summed from buckets if missing. */
export function parsePoolFlows(body: unknown, now = Date.now()): PoolFlows {
  const b = body as { market?: string; stepSeconds?: unknown; buckets?: unknown; totals?: unknown; recent?: { liquidations?: unknown; closes?: unknown } }
  if (!Array.isArray(b?.buckets)) throw new Error('Unexpected pool flows response')
  const buckets = (b.buckets as Record<string, unknown>[])
    .map((x) => ({ t: Number(x.t), ...totalsOf(x) }))
    .filter((x) => Number.isFinite(x.t) && x.t > 0)
    .sort((x, y) => x.t - y.t)
  const summed = totalsOf({})
  for (const x of buckets) for (const k of KEYS) summed[k] += x[k]
  const rows = (v: unknown) =>
    (Array.isArray(v) ? (v as Record<string, unknown>[]) : [])
      .map(row)
      .filter((r) => r.t > 0)
      .sort((x, y) => y.t - x.t)
  return {
    market: String(b.market ?? ''),
    stepSeconds: Number(b.stepSeconds ?? 0),
    from: num((b as { from?: unknown }).from),
    buckets,
    totals: b.totals && typeof b.totals === 'object' ? totalsOf(b.totals as Record<string, unknown>) : summed,
    recent: { liquidations: rows(b.recent?.liquidations), closes: rows(b.recent?.closes) },
    coverage: flowsCoverage(body, now),
  }
}

/**
 * `asOf` is set when the backend is not answering and this is the last good answer, read at that time.
 * `behindSince` is set when the backend answered but says its flows are stale: the server's last sync.
 */
export type PoolFlowsResult = ({ status: 'ok'; flows: PoolFlows } | { status: 'absent' }) & { asOf?: number; behindSince?: number }

/** `absent` when the indexer has no such route yet (404) or none is configured; other failures throw. */
export async function loadPoolFlows(market: string, range: PoolRange, base = env.bookApi): Promise<PoolFlowsResult> {
  if (!base) return { status: 'absent' }
  const r = await fetch(bookApiUrl(base, `/book/pool/flows?${new URLSearchParams({ market, range })}`), { signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS) })
  if (r.status === 404) return { status: 'absent' }
  if (!r.ok) throw new Error(`pool flows ${r.status}`)
  const flows = parsePoolFlows(await r.json())
  return { status: 'ok', flows, behindSince: flows.coverage.stale ? (flows.coverage.at ?? Date.now()) : undefined }
}

export function usePoolFlows(market: string, range: PoolRange) {
  const qc = useQueryClient()
  return useQuery<PoolFlowsResult>({
    queryKey: ['labs', 'pool-flows', market, range],
    // A late answer (after the slow mark, when the last good one is already showing) replaces it in place.
    queryFn: () =>
      withMemory(`pool-flows:${market}:${range}`, 'pool-flows', () => loadPoolFlows(market, range).then(noteBehind(`pool-flows:${market}`)), {
        late: (data) => qc.setQueryData(['labs', 'pool-flows', market, range], data),
      }),
    ...backendQuery('pool-flows'),
  })
}
