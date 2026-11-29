import { useEffect, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { RISEX_TESTNET, RisexFeed, RisexSessionClient, parseTrade, type FeedStatus, type Trade } from '@dojima/risex'
import { env } from '../config/env'

/** The hosted RISEx testnet API, through the shared package client. Addresses come from /v1/system/config. */
export const risexTestnet = new RisexSessionClient(RISEX_TESTNET, env.risexTestnetApi)

/** The public market-data socket. When it is down (it returned HTTP 525 on 12 Nov) the panel polls REST instead. */
export const testnetFeed = new RisexFeed(env.risexTestnetWs)

export const VENUE_MARKETS = [1, 2] as const

export function useVenueMarkets() {
  return useQuery({
    queryKey: ['venue', 'markets'],
    queryFn: async () => (await risexTestnet.markets()).filter((m) => VENUE_MARKETS.includes(Number(m.market_id) as 1 | 2)),
    refetchInterval: 5_000,
  })
}

export function useSystemConfig() {
  return useQuery({ queryKey: ['venue', 'config'], queryFn: () => risexTestnet.systemConfig(), staleTime: 60_000 })
}

export function useVenueBook(marketId: number, rows = 5) {
  return useQuery({
    queryKey: ['venue', 'book', marketId, rows],
    queryFn: () => risexTestnet.orderBook(marketId, rows),
    refetchInterval: 3_000,
  })
}

export function useFeedStatus(): FeedStatus {
  return useSyncExternalStore(
    (fn) => testnetFeed.onStatus(fn),
    () => testnetFeed.status,
  )
}

/** Last trades from the public socket; empty (and the panel says why) while the socket is unreachable. */
export function useVenueTrades(marketId: number, limit = 6) {
  const [trades, setTrades] = useState<Trade[]>([])
  useEffect(() => {
    setTrades([])
    return testnetFeed.subscribe('trades', marketId, (msg) => {
      const trade = parseTrade(msg)
      if (trade) setTrades((t) => [trade, ...t.filter((x) => x.id !== trade.id)].slice(0, limit))
    })
  }, [marketId, limit])
  return trades
}

/** Funding per hour as a percentage, from the venue's decimal rate. */
export function fundingPct(rate: string | undefined) {
  const n = Number(rate)
  return Number.isFinite(n) ? `${(n * 100).toFixed(4)}%` : '—'
}

export function price(v: string | number | undefined, digits = 2) {
  const n = Number(v)
  return Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : '—'
}
