import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useRecentTrades } from './live'
import { useVenueSource, type VenueSource } from './venueSource'
import {
  BookSync,
  bookFromSnapshot,
  bookGroups,
  depth,
  stepDecimals,
  type Book,
  type BookMessage,
} from '@dojima/risex'
import type { PerpMarket } from '@dojima/risex'

type Feed = 'connecting' | 'live' | 'polling' | 'unavailable'
type BookState = { book?: Book; feed: Feed; updatedAt?: number }

const POLL_MS = 3_000
const FLUSH_MS = 200

async function fetchSnapshot(api: string, marketId: number, signal: AbortSignal) {
  const response = await fetch(`${api}/v1/orderbook?market_id=${marketId}&limit=100`, { signal })
  if (!response.ok) throw new Error('Order book unavailable')
  const body = (await response.json()) as { data?: { bids?: []; asks?: [] } }
  if (!body.data || !Array.isArray(body.data.bids) || !Array.isArray(body.data.asks))
    throw new Error('Unexpected order book response')
  return bookFromSnapshot(body.data)
}

/**
 * Starts from a REST snapshot, then follows the shared feed's diffs. While the feed is down the book
 * is re-read over REST every few seconds; the feed reconnects on its own.
 */
export function useOrderBook(marketId: number | undefined, source?: VenueSource): BookState {
  const fromContext = useVenueSource()
  const { api, feed } = source ?? fromContext
  const [state, setState] = useState<BookState>({ feed: 'connecting' })
  useEffect(() => {
    const abort = new AbortController()
    const sync = new BookSync()
    let poll: number | undefined, flush: number | undefined
    let mode: Feed = 'connecting',
      closed = false
    setState({ feed: 'connecting' })
    // No market yet (its listing is still loading): read nothing until there is one.
    if (marketId === undefined) return
    const publish = () => {
      flush = undefined
      // Diffs mutate the maps in place; a new wrapper object lets the depth view recompute.
      if (!closed) setState({ book: sync.book && { ...sync.book }, feed: mode, updatedAt: Date.now() })
    }
    const schedule = () => {
      if (flush === undefined) flush = window.setTimeout(publish, FLUSH_MS)
    }
    const refresh = async () => {
      try {
        const snapshot = await fetchSnapshot(api, marketId, abort.signal)
        if (!sync.onSnapshot(snapshot)) return
        if (mode === 'connecting' || mode === 'unavailable') mode = 'polling'
        schedule()
      } catch {
        if (!abort.signal.aborted && !sync.book) {
          mode = 'unavailable'
          schedule()
        }
      }
    }
    const startPolling = () => {
      if (poll === undefined) poll = window.setInterval(() => void refresh(), POLL_MS)
    }
    const stopPolling = () => {
      window.clearInterval(poll)
      poll = undefined
    }
    const unsubscribe = feed().subscribe('orderbook', marketId, (msg) => {
      // The snapshot can arrive before the subscribe acknowledgement, so it is handled here too.
      const action = sync.onMessage(msg as BookMessage)
      if (action === 'ignore') return
      if (action === 'recover') {
        // Poll as well as fetching now, so a failed read does not leave the book stuck in recovery.
        startPolling()
        void refresh()
        return
      }
      mode = 'live'
      stopPolling()
      schedule()
    })
    const unwatch = feed().onStatus((status) => {
      if (status === 'open') return
      sync.onDisconnect()
      if (sync.book) mode = 'polling'
      startPolling()
      schedule()
    })
    void refresh()
    if (feed().status !== 'open') startPolling()
    // An open feed that never delivers this market's snapshot still falls back to polling.
    const watchdog = window.setTimeout(() => {
      if (!sync.streaming) startPolling()
    }, 8_000)
    return () => {
      closed = true
      abort.abort()
      unsubscribe()
      unwatch()
      stopPolling()
      window.clearTimeout(flush)
      window.clearTimeout(watchdog)
    }
  }, [marketId, api, feed])
  return state
}

const fmt = (value: number, digits: number) =>
  value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })

// The page supplies the market ID and symbol so the book still loads while market metadata is unavailable.
/** A price to flag in the ladder (the synthetic book's resting order): the level whose bucket holds it is marked. */
export type BookMark = { price: number; side: 'bid' | 'ask'; label: string }

export function OrderBook({
  marketId,
  market,
  base,
  marks = [],
  tag,
  tradesPane,
  onPickPrice,
  initialTab = 'book',
}: {
  marketId: number
  market?: PerpMarket
  base: string
  marks?: BookMark[]
  /** A short label in the head saying whose liquidity this is ("RISEx liquidity" beside the synthetic queue). */
  tag?: string
  /**
   * What the Trades tab shows in place of RISEx's trade feed. The synthetic desk passes the book's own fills: its
   * trades are not on RISEx's feed, so that feed would look broken or beside the point there.
   */
  tradesPane?: ReactNode
  /** Called with a level's price when the holder clicks a row (a trade ticket fills its limit price from it). */
  onPickPrice?: (price: number) => void
  /** The tab shown first (a phone layout that picks Book or Trades from its own tabs remounts the panel on it). */
  initialTab?: 'book' | 'trades'
}) {
  const { book, feed: status, updatedAt } = useOrderBook(marketId)
  const { feed } = useVenueSource()
  const trades = useRecentTrades(marketId)
  const [tab, setTab] = useState<'book' | 'trades'>(initialTab)
  const groups = bookGroups(market?.config.step_price)
  const [group, setGroup] = useState<number>()
  const active = group !== undefined && groups.includes(group) ? group : groups[0]
  const rows = 11
  const view = useMemo(() => (book ? depth(book, active, rows) : undefined), [book, active])
  const priceDigits = stepDecimals(active)
  const tradeDigits = stepDecimals(market?.config.step_price ?? '0.01')
  const sizeDigits = Math.min(stepDecimals(market?.config.step_size ?? '0.001'), 4)
  const [, tick] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => tick((n) => n + 1), 5_000)
    return () => window.clearInterval(id)
  }, [])
  const age = updatedAt ? Math.max(0, Math.round((Date.now() - updatedAt) / 1000)) : undefined
  const bidShare =
    view && view.bids.length + view.asks.length
      ? (view.bids.at(-1)?.total ?? 0) /
        ((view.bids.at(-1)?.total ?? 0) + (view.asks.at(-1)?.total ?? 0) || 1)
      : 0.5
  // Bids bucket down and asks up, so a price belongs to the bid level at floor(price) and the ask level at ceil(price).
  const markFor = (price: number, kind: 'bid' | 'ask') =>
    marks.find(
      (m) =>
        m.side === kind &&
        Math.abs((kind === 'bid' ? Math.floor(m.price / active + 1e-9) : Math.ceil(m.price / active - 1e-9)) * active - price) <
          active / 2,
    )
  const level = (r: { price: number; size: number; total: number }, kind: 'bid' | 'ask') => {
    const mark = markFor(r.price, kind)
    return (
    <div
      className={`book-row ${kind}${mark ? ' marked' : ''}${onPickPrice ? ' pickable' : ''}`}
      key={r.price}
      title={mark?.label ?? (onPickPrice ? 'Use this price' : undefined)}
      data-testid={mark ? 'book-mark' : undefined}
      {...(onPickPrice
        ? {
            role: 'button',
            tabIndex: 0,
            'aria-label': `Use ${kind} price ${fmt(r.price, priceDigits)}`,
            onClick: () => onPickPrice(r.price),
            onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onPickPrice(r.price)
              }
            },
          }
        : {})}
    >
      <span
        className="book-depth"
        style={{ width: `${view && view.maxTotal ? (r.total / view.maxTotal) * 100 : 0}%` }}
      />
      <span className="book-price">
        {fmt(r.price, priceDigits)}
        {mark && <em className="book-tag">{mark.label}</em>}
      </span>
      <span>{fmt(r.size, sizeDigits)}</span>
      <span>{fmt(r.total, sizeDigits)}</span>
    </div>
    )
  }
  return (
    <section className="surface book-panel" aria-label="Order book">
      <div className="book-head">
        <div className="book-tabs" role="tablist" aria-label="Market activity">
          <button type="button" role="tab" aria-selected={tab === 'book'} onClick={() => setTab('book')}>
            Order book
          </button>
          <button type="button" role="tab" aria-selected={tab === 'trades'} onClick={() => setTab('trades')}>
            Trades
          </button>
        </div>
        {tag && !(tab === 'trades' && tradesPane) && (
          <span className="book-source" data-testid="book-source">
            {tag}
          </span>
        )}
        {tab === 'book' && (
          <label className="book-group">
            <span className="sr-only">Price grouping</span>
            <select value={active} onChange={(e) => setGroup(Number(e.target.value))}>
              {groups.map((g) => (
                <option key={g} value={g}>
                  {fmt(g, stepDecimals(g))}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {tab === 'trades' && tradesPane ? (
        tradesPane
      ) : tab === 'trades' ? (
        <>
          <div className="book-row book-columns">
            <span>Price</span>
            <span>Size {base}</span>
            <span>Time</span>
          </div>
          {trades.length ? (
            <div className="book-side trades">
              {trades.map((t) => (
                <div className={`book-row ${t.side === 'buy' ? 'bid' : 'ask'}`} key={t.id}>
                  <span className="book-price">{fmt(t.price, tradeDigits)}</span>
                  <span>{fmt(t.size, sizeDigits)}</span>
                  <span>{new Date(t.time * 1000).toLocaleTimeString(undefined, { hour12: false })}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="chart-empty" role="status">
              {feed().status === 'open'
                ? 'Waiting for the next trade…'
                : 'Trades stream from the RISEx feed, which this page cannot reach right now. The chart and the book poll instead.'}
            </p>
          )}
        </>
      ) : (
        <>
          <div className="book-row book-columns">
            <span>Price</span>
            <span>Size {base}</span>
            <span>Total</span>
          </div>
          {!view ? (
            <p className="chart-empty" role="status">
              {status === 'unavailable' ? 'Order book unavailable.' : 'Loading order book…'}
            </p>
          ) : (
            <>
              <div className="book-side asks">{[...view.asks].reverse().map((r) => level(r, 'ask'))}</div>
              <div className="book-spread">
                <strong>{view.mid !== undefined ? fmt(view.mid, priceDigits + 1) : '—'}</strong>
                <span>
                  Spread{' '}
                  {view.spread !== undefined && view.mid
                    ? `${fmt(view.spread, tradeDigits)} · ${((view.spread / view.mid) * 10_000).toFixed(2)} bps`
                    : '—'}
                </span>
              </div>
              <div className="book-side bids">{view.bids.map((r) => level(r, 'bid'))}</div>
              <div
                className="book-balance"
                aria-label={`Shown depth ${Math.round(bidShare * 100)}% bids, ${Math.round((1 - bidShare) * 100)}% asks`}
              >
                <span style={{ width: `${bidShare * 100}%` }} />
              </div>
            </>
          )}
        </>
      )}
      <p className="book-status">
        <span className={`dot ${status}`} aria-hidden="true" />
        {status === 'live'
          ? 'Live'
          : status === 'polling'
            ? 'Polling every 3 s'
            : status === 'connecting'
              ? 'Connecting'
              : 'Unavailable'}
        {book?.block ? ` · block ${book.block.toLocaleString()}` : ''}
        {status !== 'live' && age !== undefined && age > 5 ? ` · read ${age}s ago` : ''}
      </p>
    </section>
  )
}
