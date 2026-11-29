import type { Activity } from '@dojima/book-sdk'
import { useQuery } from '@tanstack/react-query'
import type { Address } from 'viem'
import { env } from '../config/env'
import { bookMarketOf, indexerJson, recentBookActivity } from './activity'
import { markBehind, withMemory } from '../kit/backendCache'
import { activityCoverage } from '../kit/coverage'

/**
 * `complete` is true when the items reach back to the trader's first event: the indexer answered with fewer than the
 * most it returns for that read (it has no paging). `cap` is that most. The chain fallback reads 5,000 blocks and is
 * never complete. `asOf`: the indexer is not answering and this is its last good answer, read then. `behindSince`: it
 * answered, but says its scan stopped then (or this is Ponder's last good answer, given then). `partialFrom`: it
 * answered from its own recent window only, from that block. `oldestBlock`: the oldest event loaded.
 */
export type BookHistory = {
  items: Activity[]
  head?: number
  source: 'indexer' | 'chain'
  complete: boolean
  fromBlock?: number
  cap?: number
  asOf?: number
  behindSince?: number
  partialFrom?: number
  oldestBlock?: number
}

/** The most `/book/activity` returns in one call (backend/indexer/labs.mjs): the ETH book's history. */
export const INDEXER_MAX = 500
/** The most `/book/traders/0x…?limit=` returns of a trader's activity (1 to 500; no paging yet): another market's book (BTC). */
export const TRADER_ACTIVITY_MAX = 500

type Body = { items?: Activity[]; activity?: Activity[]; coverage?: { backfilled?: boolean; head?: number } }

/**
 * Every book event about one trader (orders, fills, cancels, liquidations, margin), newest first, from the indexer:
 * the ETH book's from `/book/activity` (up to 500), another market's from `/book/traders/0x…?market=&limit=500`
 * (its latest 500). When the indexer does not answer, its last good answer shows "as of" the time it was read; with none
 * remembered, the book's last 5,000 blocks of logs (about 80 minutes), decoded in its own market.
 */
export async function loadBookHistory(trader: Address, book: Address, limit = INDEXER_MAX): Promise<BookHistory> {
  const me = trader.toLowerCase()
  const market = bookMarketOf(book)
  if (env.bookApi) {
    const eth = market === 'ETH'
    const cap = eth ? limit : TRADER_ACTIVITY_MAX
    const path = eth
      ? `/book/activity?${new URLSearchParams({ experiment: 'syntheticBook', account: trader, limit: String(limit) })}`
      : `/book/traders/${trader}?${new URLSearchParams({ market, limit: String(TRADER_ACTIVITY_MAX) })}`
    try {
      return await withMemory(`book-history:${market}:${me}`, `book-history:${market}`, async () => {
        const body = await indexerJson<Body>(path)
        if (body.coverage?.backfilled === false) throw new Error('the indexer is still backfilling')
        const all = (eth ? body.items : body.activity) ?? []
        const c = activityCoverage(body)
        const r: BookHistory = {
          // The indexer matches the account as trader or as liquidator; the count against the cap is before that filter.
          items: all.filter((i) => i.account?.toLowerCase() === me),
          head: body.coverage?.head,
          source: 'indexer',
          complete: all.length < cap && c.complete,
          cap,
          behindSince: c.stale ? (c.at ?? Date.now()) : undefined,
          partialFrom: c.partialFrom,
          oldestBlock: all.at(-1)?.block,
        }
        markBehind(`book-history:${market}`, r.behindSince)
        return r
      })
    } catch {
      // fall through to the chain
    }
  }
  const scan = await recentBookActivity(book)
  return { items: scan.items.filter((i) => i.account?.toLowerCase() === me), head: scan.toBlock, source: 'chain', complete: false, fromBlock: scan.fromBlock }
}

export function useBookHistory(trader: Address | undefined, book: Address | undefined) {
  return useQuery({
    enabled: !!trader && !!book,
    queryKey: ['labs', 'book', book, 'history', trader],
    queryFn: () => loadBookHistory(trader!, book!),
    refetchInterval: 10_000,
  })
}
