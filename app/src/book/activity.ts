import { bookApiUrl } from '../config/bookApi'
import { useQuery } from '@tanstack/react-query'
import { MAX_LOG_SPAN, labsSources, marketSources, scanActivity, type Activity, type Experiment, type LabsSource, type LabsSummary } from '@dojima/book-sdk'
import { env } from '../config/env'
import { testnetClient } from '../kit/onchain'
import raw from '../../../deploy/testnet.json'
import { markBehind } from '../kit/backendCache'
import { activityCoverage, type Coverage } from '../kit/coverage'

export const SOURCES = labsSources(raw)

/** The synthetic books of other markets (the BTC book), each with its market, for the book page's own chain scan */
export const MARKET_SOURCES = marketSources(raw)

/**
 * The activity source of a book by address: the ETH book's from SOURCES, another market's from MARKET_SOURCES, so a
 * BTC book's logs decode as BTC (labels, size digits, tick, `market`). Null for an address the ledger does not list.
 */
export function bookSourceFor(book: string): LabsSource | null {
  const at = (s: LabsSource) => s.contract === 'book' && s.address.toLowerCase() === book.toLowerCase()
  return SOURCES.find(at) ?? MARKET_SOURCES.find(at) ?? null
}

/** The market a book trades, for the indexer's `market=` parameter: its ledger source's market, ETH by default. */
export function bookMarketOf(book: string): string {
  return bookSourceFor(book)?.market ?? 'ETH'
}

/** The other markets' book sources by market (BTC), for the book reads that pass `market=`. */
export const marketBook = (market: string) => MARKET_SOURCES.find((s) => s.market === market)

export type ActivitySource =
  | { kind: 'indexer'; url: string; scannedThrough: number | null; coverage: Coverage }
  | { kind: 'chain'; fromBlock: number; toBlock: number; reason: string }

export type ActivityResult = { items: Activity[]; source: ActivitySource }

async function fromIndexer(path: string) {
  const r = await fetch(bookApiUrl(env.bookApi, path), { signal: AbortSignal.timeout(6_000) })
  if (!r.ok && r.status !== 503) throw new Error(`indexer ${r.status}`)
  const body = await r.json()
  // A 503 that says no complete data exists is an outage, not an empty answer.
  if (r.status === 503 && body?.unavailable) throw new Error('indexer 503 unavailable')
  return body
}

/**
 * GET a `/labs` route and parse it, or throw: any status but 200 (a 400 for a market the server does not serve, a
 * 503 with `unavailable: true` when it has no complete data) counts as the indexer not answering.
 */
export async function indexerJson<T = Record<string, unknown>>(path: string, timeout = 6_000): Promise<T> {
  const r = await fetch(bookApiUrl(env.bookApi, path), { signal: AbortSignal.timeout(timeout) })
  if (!r.ok) throw new Error(`indexer ${r.status}${r.status === 503 ? ' (no complete data)' : ''}`)
  return (await r.json()) as T
}

type ChainScan = { items: Activity[]; fromBlock: number; toBlock: number }
const scans = new Map<string, { at: number; scan: Promise<ChainScan> }>()

/**
 * The last 5,000 blocks of an experiment's logs (all experiments when none is named), decoded. One scan serves
 * every panel that asks within `ttl` ms, whatever account or limit it filters to, so the activity feed and the
 * book's fills do not each scan the chain every 20 s.
 */
export function recentChainActivity(experiment?: Experiment, ttl = 15_000): Promise<ChainScan> {
  return chainScan(experiment ?? 'all', SOURCES.filter((s) => !experiment || s.experiment === experiment), ttl)
}

/** The last 5,000 blocks of one book's logs, decoded in its own market (a BTC book's sizes and labels in BTC). */
export function recentBookActivity(book: string, ttl = 15_000): Promise<ChainScan> {
  const source = bookSourceFor(book)
  return chainScan(`book:${book.toLowerCase()}`, source ? [source] : [], ttl)
}

function chainScan(key: string, sources: LabsSource[], ttl: number): Promise<ChainScan> {
  const hit = scans.get(key)
  if (hit && Date.now() - hit.at < ttl) return hit.scan
  const scan = (async () => {
    const head = await testnetClient.getBlockNumber()
    const from = head - MAX_LOG_SPAN + 1n
    return { items: sources.length ? await scanActivity(testnetClient, sources, from, head) : [], fromBlock: Number(from), toBlock: Number(head) }
  })()
  scans.set(key, { at: Date.now(), scan })
  // A failed scan is not cached: the next caller tries again.
  scan.catch(() => scans.delete(key))
  return scan
}

const mine = (i: Activity, account?: string) =>
  !account || i.account?.toLowerCase() === account.toLowerCase() || i.actor?.toLowerCase() === account.toLowerCase()

/**
 * Recent experiment activity: from the indexer when one is configured and answering, otherwise straight from the
 * chain. The RPC caps a log query at 5,000 blocks (about 80 minutes at one-second blocks), so the direct read
 * covers that window only and the feed says so.
 */
export async function loadActivity(opts: { experiment?: Experiment; account?: string; limit?: number; market?: string }): Promise<ActivityResult> {
  const limit = opts.limit ?? 20
  let reason = 'no indexer configured (VITE_BOOK_API)'
  // Another market's book (BTC) is not in /book/activity: its fills come from /book/fills?market=.
  const other = opts.market && opts.market !== 'ETH' ? marketBook(opts.market) : undefined
  if (opts.market && opts.market !== 'ETH') {
    if (!other) return { items: [], source: { kind: 'chain', fromBlock: 0, toBlock: 0, reason: `no ${opts.market} book in this build` } }
    if (env.bookApi) {
      try {
        const q = new URLSearchParams({ market: opts.market, limit: String(limit) })
        if (opts.account) q.set('trader', opts.account)
        const body = await indexerJson<{ fills: Activity[]; coverage?: { backfilled?: boolean; scannedThrough?: number } }>(`/book/fills?${q}`)
        if (body.coverage?.backfilled !== false) {
          const coverage = activityCoverage(body)
          markBehind(`activity:${opts.market}`, coverage.stale ? (coverage.at ?? Date.now()) : undefined)
          return { items: body.fills, source: { kind: 'indexer', url: env.bookApi, scannedThrough: body.coverage?.scannedThrough ?? null, coverage } }
        }
        reason = 'the indexer is still backfilling'
      } catch {
        reason = 'the indexer did not answer'
      }
    }
    const scan = await recentBookActivity(other.address)
    const items = scan.items.filter((i) => mine(i, opts.account)).slice(0, limit)
    return { items, source: { kind: 'chain', fromBlock: scan.fromBlock, toBlock: scan.toBlock, reason } }
  }
  if (env.bookApi) {
    try {
      const q = new URLSearchParams({ limit: String(limit) })
      if (opts.experiment) q.set('experiment', opts.experiment)
      if (opts.account) q.set('account', opts.account)
      const body = await fromIndexer(`/book/activity?${q}`)
      if (body.coverage?.backfilled) {
        const coverage = activityCoverage(body)
        markBehind('activity', coverage.stale ? (coverage.at ?? Date.now()) : undefined)
        // One account's activity across experiments: add their events on the other markets' books, which
        // /book/activity leaves out. A book that does not answer is left out of the list.
        const items =
          opts.account && (!opts.experiment || opts.experiment === 'syntheticBook')
            ? mergeNewest([body.items as Activity[], ...(await Promise.all(MARKET_SOURCES.map((m) => traderActivity(opts.account!, m.market!))))], limit)
            : body.items
        return { items, source: { kind: 'indexer', url: env.bookApi, scannedThrough: body.coverage.scannedThrough, coverage } }
      }
      reason = 'the indexer is still backfilling'
    } catch {
      reason = 'the indexer did not answer'
    }
  }
  const scan = await recentChainActivity(opts.experiment)
  const items = scan.items.filter((i) => mine(i, opts.account)).slice(0, limit)
  return { items, source: { kind: 'chain', fromBlock: scan.fromBlock, toBlock: scan.toBlock, reason } }
}

/** One trader's latest events on another market's book (`/book/traders/0x…?market=`), or none if it does not answer. */
async function traderActivity(account: string, market: string): Promise<Activity[]> {
  try {
    return (await indexerJson<{ activity?: Activity[] }>(`/book/traders/${account}?market=${market}`)).activity ?? []
  } catch {
    return []
  }
}

/** Several newest-first lists as one, newest first, cut to `limit`. */
export function mergeNewest(lists: Activity[][], limit: number): Activity[] {
  const seen = new Set<string>()
  return lists
    .flat()
    .filter((i) => !seen.has(i.id) && (seen.add(i.id), true))
    .sort((a, b) => b.block - a.block || (b.logIndex ?? 0) - (a.logIndex ?? 0))
    .slice(0, limit)
}

export function useActivity(opts: { experiment?: Experiment; account?: string; limit?: number; market?: string } = {}) {
  return useQuery({
    queryKey: ['labs', 'activity', opts.experiment ?? 'all', opts.account ?? '', opts.limit ?? 20, opts.market ?? ''],
    queryFn: () => loadActivity(opts),
    refetchInterval: 20_000,
  })
}

export type KeeperStatus = { exposed: boolean; mode: string | null; lastJournalWrite?: string; note?: string }

/** Account and hook counts need full history, which only the indexer has. */
export function useLabsSummary() {
  return useQuery({
    enabled: !!env.bookApi,
    queryKey: ['labs', 'summary'],
    queryFn: async () => {
      const body = await fromIndexer('/book/summary')
      return body as { summary: LabsSummary; keeper: KeeperStatus; coverage: { backfilled: boolean; scannedThrough: number | null } }
    },
    refetchInterval: 20_000,
    retry: 1,
  })
}
