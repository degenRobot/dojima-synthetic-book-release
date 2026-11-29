import { useEffect, useReducer, useRef, useState } from 'react'
import { oraclePrice, oracleReducer, parseTrade, type FeedStatus, type Trade } from '@dojima/risex'
import { testnetVenue, useVenueSource } from './venueSource'

/** The shared testnet feed. */
export const feed = testnetVenue.feed

export function useFeedStatus(): FeedStatus {
  const { feed } = useVenueSource()
  const [status, setStatus] = useState<FeedStatus>(() => feed().status)
  useEffect(() => feed().onStatus(setStatus), [feed])
  return status
}

/**
 * Mark and index from the per-block oracle channel. Empty until the first message, and empty again
 * when the stream drops or goes quiet, so callers fall back to the REST mark (see oracleReducer).
 */
export function useOracle(marketId?: number) {
  const { feed } = useVenueSource()
  const [price, dispatch] = useReducer(oracleReducer, {})
  useEffect(() => {
    dispatch({ type: 'status', open: false })
    if (marketId === undefined) return
    const unsubscribe = feed().subscribe('oracle', marketId, (msg) => {
      const p = oraclePrice(msg, marketId)
      dispatch({ type: 'price', ...p, block: msg.block_number, at: Date.now() })
    })
    const unwatch = feed().onStatus((status) => dispatch({ type: 'status', open: status === 'open' }))
    const tick = window.setInterval(() => dispatch({ type: 'tick', now: Date.now() }), 2_000)
    return () => {
      unsubscribe()
      unwatch()
      window.clearInterval(tick)
    }
  }, [marketId, feed])
  return price
}

/** Calls the latest `onTrade` for every public trade in the market. */
export function useTradeStream(marketId: number, onTrade: (t: Trade) => void) {
  const { feed } = useVenueSource()
  const handler = useRef(onTrade)
  handler.current = onTrade
  useEffect(
    () =>
      feed().subscribe('trades', marketId, (msg) => {
        const t = parseTrade(msg)
        if (t) handler.current(t)
      }),
    [marketId, feed],
  )
}

export function useRecentTrades(marketId: number, limit = 40) {
  const [trades, setTrades] = useState<Trade[]>([])
  useEffect(() => setTrades([]), [marketId])
  useTradeStream(marketId, (t) =>
    setTrades((prev) => (prev.some((p) => p.id === t.id) ? prev : [t, ...prev].slice(0, limit))),
  )
  return trades
}
