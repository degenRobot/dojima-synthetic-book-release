/**
 * The book's mark price, updated within a fraction of a second, for the live P&L box.
 *
 * TEMPORARY WORKAROUND. The RISEx testnet API websocket (the venue's own price and trade feed) refuses connections
 * from the deployed site's origin, so the page could only poll. Until that feed is usable from our origin, this
 * subscribes to RISE's shreds websocket (`eth_subscribe` "logs", https://docs.risechain.com/docs/builders/shreds/watching-events)
 * for the RISEx oracle's price events on this market, and on each one re-reads the book's own `markPrice()`, so
 * the number shown is exactly what the book uses for margin and liquidation. It also watches the book's events for
 * the trader (fills, liquidation) and refreshes the trader's reads at once. When the socket is down or quiet it
 * falls back to reading `markPrice()` every 5 s.
 *
 * To switch back once the RISEx websocket works from the deployed origin: take the mark from the venue feed
 * (`useVenueMarkets` / the feed in `app/src/market/live.ts`) instead of `useLiveMark`, and delete this file.
 * docs/live-prices.md says the same.
 */
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { createPublicClient, pad, parseAbi, toHex, webSocket, type Address, type PublicClient } from 'viem'
import { env } from '../config/env'
import { labsAddresses } from './addresses'
import { testnetClient } from '../kit/onchain'

/** The RISEx oracle's per-market price event on testnet (topic 1 is the market id). Seen about 12 times a second on ETH. */
export const ORACLE_PRICE_TOPIC = '0x8b8161b5dd800469375bcbaaf11d3aab18976c75b09137eb7290dbbc78dcd5c2'
const markAbi = parseAbi(['function markPrice() view returns (uint256)'])
/** At most this often a mark re-read, however many oracle events arrive. */
const MIN_READ_MS = 250
const POLL_MS = 5_000

/**
 * Mark samples read on this page visit, per book, for the P&L card's price path when RISEx candles cannot be used
 * (testnet bars with no trades). Kept in memory only, at most one a second and the last few hours.
 */
const samples = new Map<string, { time: number; value: number }[]>()
const MAX_SAMPLES = 20_000
function recordMark(book: Address, time: number, value: number) {
  const key = book.toLowerCase()
  const list = samples.get(key) ?? []
  if (list.length && time - list[list.length - 1].time < 1) return
  list.push({ time, value })
  if (list.length > MAX_SAMPLES) list.splice(0, list.length - MAX_SAMPLES)
  samples.set(key, list)
}
export const markSamples = (book: Address | undefined) => (book ? (samples.get(book.toLowerCase()) ?? []) : [])

let shared: PublicClient | undefined
function shredsClient() {
  shared ??= createPublicClient({ transport: webSocket(env.riseTestnetWs, { reconnect: { attempts: 5, delay: 2_000 } }) }) as PublicClient
  return shared
}

export type LiveMark = { mark?: number; at?: number; via: 'shreds' | 'polling' }

const priceAbi = parseAbi(['function priceWad() view returns (uint256)'])

/**
 * Watches one price: on each RISEx oracle event for `marketId` (any market when undefined) it re-reads `fn` on
 * `address`, at most every 250 ms, and falls back to reading it over HTTP whenever no read has landed for 5 s.
 * `markPrice` is a synthetic book's mark; `priceWad` is a pledge oracle (WETH at RISEx's ETH mark). Returns a
 * function that stops it. `onTrader` fires on the book's events for `trader` (fills, liquidation).
 */
export function watchPrice(opts: {
  address: Address
  fn?: 'markPrice' | 'priceWad'
  marketId?: number
  onPrice: (m: { mark: number; at: number; via: LiveMark['via'] }) => void
  trader?: Address
  onTrader?: () => void
}) {
  const { address, fn = 'markPrice', marketId, onPrice, trader, onTrader } = opts
  const abi = fn === 'priceWad' ? priceAbi : markAbi
  let alive = true
  let pending: number | undefined
  let lastEvent = 0
  // When the price was last read successfully, by either path. The HTTP poll runs whenever this is older than 5 s,
  // so oracle events that keep arriving while the reads behind them fail cannot hold the figure on a stale price.
  let lastRead = 0
  const read = async (client: Pick<PublicClient, 'readContract'>, via: LiveMark['via']) => {
    try {
      const m = await client.readContract({ address, abi, functionName: fn } as never)
      lastRead = Date.now()
      const mark = Number(m as bigint) / 1e18
      if (fn === 'markPrice') recordMark(address, lastRead / 1000, mark)
      if (alive) onPrice({ mark, at: lastRead, via })
    } catch {
      /* the next event or poll tries again */
    }
  }
  const onEvent = () => {
    if (pending !== undefined) return
    const wait = Math.max(0, lastEvent + MIN_READ_MS - Date.now())
    pending = window.setTimeout(() => {
      pending = undefined
      lastEvent = Date.now()
      void read(shredsClient(), 'shreds')
    }, wait)
  }
  const unsubs: (() => void)[] = []
  // Raw `eth_subscribe` "logs" over the shreds socket, as in RISE's doc; viem's transport keeps one connection.
  const subscribe = (filter: { address: Address; topics: (string | null)[] }, onData: () => void) => {
    const transport = (shredsClient() as unknown as { transport: { subscribe: (a: { params: unknown[]; onData: () => void; onError: () => void }) => Promise<{ unsubscribe: () => Promise<unknown> }> } }).transport
    transport
      .subscribe({ params: ['logs', filter], onData, onError: () => {} })
      .then((s) => (alive ? unsubs.push(() => void s.unsubscribe().catch(() => {})) : void s.unsubscribe().catch(() => {})))
      .catch(() => {})
  }
  try {
    subscribe({ address: labsAddresses.risex.oracle as Address, topics: marketId === undefined ? [ORACLE_PRICE_TOPIC] : [ORACLE_PRICE_TOPIC, pad(toHex(marketId))] }, onEvent)
    if (trader && onTrader) subscribe({ address, topics: [null, pad(trader)] }, onTrader)
  } catch {
    /* no websocket: polling below carries it */
  }
  // Fallback: when no read has landed for 5 s (socket refused or dropped, or its reads failing), read over HTTP.
  void read(testnetClient, 'polling')
  const poll = window.setInterval(() => {
    if (Date.now() - lastRead > POLL_MS) void read(testnetClient, 'polling')
  }, POLL_MS)
  return () => {
    alive = false
    window.clearInterval(poll)
    if (pending !== undefined) window.clearTimeout(pending)
    for (const u of unsubs) u()
  }
}

export function useLiveMark(book: Address | undefined, marketId: number, trader?: Address, enabled = true): LiveMark {
  const [state, setState] = useState<LiveMark>({ via: 'polling' })
  const cache = useQueryClient()
  useEffect(() => {
    if (!book || !enabled) return
    return watchPrice({
      address: book,
      marketId,
      onPrice: setState,
      trader,
      onTrader: () => void cache.invalidateQueries({ queryKey: ['labs', 'book', book] }),
    })
  }, [book, marketId, trader, enabled, cache])
  return state
}

/** What feeds a live figure now, for its label: fresh reads over shreds, the 5 s HTTP poll, or neither for 15 s. */
export function liveStatus(live: LiveMark, now = Date.now()) {
  const fresh = live.mark !== undefined && live.at !== undefined && now - live.at < 15_000
  const label = !fresh ? 'Every 20 s' : live.via === 'shreds' ? 'Live' : 'Every 5 s'
  const title = !fresh
    ? 'No fresh read of the mark for 15 s: showing the book’s regular read, every 20 s'
    : live.via === 'shreds'
      ? 'Mark re-read on each RISEx oracle update, over RISE’s shreds websocket'
      : 'The shreds websocket is not delivering: reading the mark every 5 s'
  return { fresh, label, title, live: fresh && live.via === 'shreds' }
}
