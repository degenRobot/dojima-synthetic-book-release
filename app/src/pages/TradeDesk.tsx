import { useEffect, useState, type ReactNode } from 'react'
import { OPEN_EVENT } from '../components/Wallet'
import { TRADE_MARKETS, canonicalTradeRoute, parseTradeRoute, tradeHash, tradeHref, type TradeMarket } from '../config/tradeMarkets'
import { OrderBook, type BookMark } from '../market/OrderBook'
import { PriceChart, type ChartLine } from '../market/PriceChart'
import { VenueSourceProvider, testnetVenue } from '../market/venueSource'
import { parseSize, planOpen, type BookState } from '../book/book'
import { usePoolFlows } from '../book/poolFlows'
import { Ticket } from '../kit/ui'
import { useVenueMarkets } from '../market/venue'
import { LiquidationNotice, SyntheticHistory } from '../book/LifecycleViews'
import { LivePnlBox } from '../book/LivePnl'
import { FocusDesk, useFocus } from '../book/FocusDesk'
import { SimNote } from '../book/HousePanels'
import { liqLines } from '../book/meters'
import { positionValue } from '../book/sizing'
import { BookTrades, QueuePanel, SyntheticFills, SyntheticOrders, SyntheticPositions, money, syntheticTabs, useSynTicketState, useSyntheticDesk, type SyntheticDesk, type SynTicketState } from '../book/synthetic'


const SHOW_BOOK = 'dojima.trade.showQueue'
function useShowBook(): [boolean, (v: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(SHOW_BOOK) !== '0'
    } catch {
      return true
    }
  })
  return [
    on,
    (v) => {
      setOn(v)
      try {
        localStorage.setItem(SHOW_BOOK, v ? '1' : '0')
      } catch {
        /* storage blocked: this visit only */
      }
    },
  ]
}

const compactUsd = (v: number) => (Number.isFinite(v) ? v.toLocaleString('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 2 }) : '—')

function Glyph({ base }: { base: string }) {
  return (
    <span className={`t-glyph t-glyph-${base.toLowerCase()}`} aria-hidden="true">
      {base === 'BTC' ? '₿' : base === 'ETH' ? 'Ξ' : base[0]}
    </span>
  )
}

/**
 * Market selector and the numbers for it. Mark, last trade and index come from the RISEx testnet API. On the
 * synthetic book the rest are the book's own (its volume, open interest and fee; its traders pay no funding), with
 * the note that its volume is mostly Dojima's simulated traders; the venue fallback displays RISEx statistics.
 */
function MarketStrip({ market, b }: { market: TradeMarket; b?: BookState }) {
  const m = useVenueMarkets().data?.find((x) => Number(x.market_id) === market.id)
  const flows = usePoolFlows(market.base, '1d').data
  const bookStats = !!market.book
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(id)
  }, [])
  // The headline is the mark (what the books and liquidations use). RISEx's last trade can be hours old on a quiet
  // testnet, and its 24h change is measured on that last trade, so both sit below as small labelled figures.
  const mark = Number(m?.mark_price)
  const last = Number(m?.last_price)
  const lastAway = mark > 0 && last > 0 ? Math.abs(last - mark) / mark : 0
  const funding = Number(m?.current_funding_rate)
  const next = m?.next_funding_time ? Number(BigInt(m.next_funding_time) / 1_000_000n) - now : NaN
  const countdown = next > 0 ? `${String(Math.floor(next / 60_000)).padStart(2, '0')}:${String(Math.floor(next / 1000) % 60).padStart(2, '0')}` : '—'
  const tone = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '')
  const digits = market.base === 'BTC' ? 1 : 2
  return (
    <div className="t-strip" data-testid="market-strip">
      <div className="t-markets" role="radiogroup" aria-label="Market">
        {TRADE_MARKETS.map((x) => (
          <a key={x.id} role="radio" aria-checked={x.id === market.id} className={x.id === market.id ? 'active' : ''} href={tradeHref(x, 'synthetic')}>
            <Glyph base={x.base} />
            {x.base} / USDC
          </a>
        ))}
      </div>
      <div className="t-last">
        <strong data-testid="strip-mark" title="Mark price: what the synthetic book, margin and liquidations use">
          {m ? money(mark, digits) : '—'}
        </strong>
        <span>Mark price</span>
      </div>
      <dl className="t-stats">
        <div>
          <dt>Last trade on RISEx</dt>
          <dd data-testid="strip-last" className={lastAway >= 0.01 ? 'muted' : undefined} title={lastAway >= 0.01 ? `${(lastAway * 100).toFixed(1)}% from mark: nobody has traded on RISEx testnet for a while` : undefined}>
            {m && last > 0 ? money(last, digits) : '—'}
            {lastAway >= 0.01 && <em className="t-stale"> stale</em>}
          </dd>
        </div>
        <div>
          <dt>Index</dt>
          <dd>{m ? money(Number(m.index_price), digits) : '—'}</dd>
        </div>
        {bookStats ? (
          <>
            <div>
              <dt>Book volume 24h</dt>
              <dd data-testid="strip-book-volume" title={flows?.status === 'ok' ? `${flows.flows.totals.fills.toLocaleString('en-US')} fills on the synthetic book in the last day` : undefined}>
                {flows?.status === 'ok' ? compactUsd(flows.flows.totals.volume) : '—'}
              </dd>
            </div>
            <div>
              <dt>Book open interest</dt>
              <dd data-testid="strip-book-oi" title={b ? `${money(b.longOI, 4)} long · ${money(b.shortOI, 4)} short ${market.base}, at mark` : undefined}>
                {b ? compactUsd((b.longOI + b.shortOI) * b.mark) : '—'}
              </dd>
            </div>
            <div>
              <dt>Fee on size</dt>
              <dd>{b ? `${Number((b.tradeFee * 100).toFixed(4))}%` : '—'}</dd>
            </div>
            <div>
              <dt>Trader funding</dt>
              <dd title="Traders on the book are not charged funding; the pool pays RISEx funding on its hedge">None</dd>
            </div>
          </>
        ) : (
          <>
            <div>
              <dt>24h volume on RISEx</dt>
              <dd>{compactUsd(Number(m?.quote_volume_24h))}</dd>
            </div>
            <div>
              <dt>Open interest on RISEx</dt>
              <dd>{compactUsd(Number(m?.open_interest) * Number(m?.mark_price))}</dd>
            </div>
            <div>
              <dt>Funding 1h · next</dt>
              <dd className={tone(funding)}>
                {Number.isFinite(funding) ? `${(funding * 100).toFixed(4)}%` : '—'} · {countdown}
              </dd>
            </div>
          </>
        )}
      </dl>
      {bookStats && <SimNote />}
    </div>
  )
}

function AccountBar({ cells, tone, actions, title }: { cells: [string, ReactNode][]; tone?: string; actions?: ReactNode; title: string }) {
  return (
    <div className="t-bar" data-testid="account-bar">
      <span className="t-bar-title">{title}</span>
      {cells.map(([k, v], i) => (
        <div key={k}>
          <span>{k}</span>
          <strong className={i === 2 && tone ? tone : undefined}>{v}</strong>
        </div>
      ))}
      {actions && <div className="t-bar-actions">{actions}</div>}
    </div>
  )
}

function syntheticBar(d: SyntheticDesk): { cells: [string, ReactNode][]; tone?: string } {
  const { t, b } = d
  if (!d.spec) return { cells: [['Synthetic book', d.market.bookPending ?? 'Not available yet']] }
  return {
    cells: [
      ['Margin', t ? `$${money(t.collateral)}` : '—'],
      ['Equity', t ? `$${money(t.equity)}` : '—'],
      [
        'Position',
        t ? (
          t.size === 0 ? (
            'Flat'
          ) : (
            <>
              {t.size > 0 ? 'Long' : 'Short'} {d.fmt(t.size)} <small className="t-bar-sub">{positionValue(t.size, b?.mark, t.equity, b?.maxLeverage)}</small>
            </>
          )
        ) : (
          '—'
        ),
      ],
      ['Liquidation price', t && t.size !== 0 ? (d.liq ? money(d.liq) : 'None at this margin') : '—'],
      ['Free margin', t && b ? `$${money(d.freeMargin)}` : '—'],
    ],
    tone: t && t.size !== 0 ? (t.size * ((b?.mark ?? t.entry) - t.entry) >= 0 ? 'up' : 'down') : undefined,
  }
}

type Tab = 'positions' | 'orders' | 'fills'
/** Phone only: which of chart, RISEx book and the queue fills the top of the page. */
type Pane = 'chart' | 'book' | 'queue'

export function TradeDesk({ route }: { route: string }) {
  const { market } = parseTradeRoute(route)
  // A position's Close can switch market; the prefill it carries outlives the switch only to its own market.
  // An unknown market or mode renders the first market: say so in the address bar too.
  useEffect(() => {
    const next = canonicalTradeRoute(route)
    if (next) window.history.replaceState(null, '', tradeHash(next))
  }, [route])
  return (
    <VenueSourceProvider value={testnetVenue}>
      {/* Keyed by market: the synthetic ticket's size, close values and tab never carry from ETH to BTC. */}
      <Desk key={market.slug} market={market} />
    </VenueSourceProvider>
  )
}

function Desk({ market }: { market: TradeMarket }) {
  const [showBook, setShowBook] = useShowBook()
  const d = useSyntheticDesk(market)
  const [focus, setFocus] = useFocus()
  const own: SynTicketState = useSynTicketState()
  // On a phone the ticket is a sheet opened from the sticky Long / Short bar. Anything that sends the trader to the
  // ticket (a position's Close, the account bar's Margin) opens the sheet too; on a wider screen the flag does nothing.
  const [sheet, setSheet] = useState(false)
  const [pane, setPane] = useState<Pane>('chart')
  const st: SynTicketState = { ...own, setTab: (t) => (own.setTab(t), setSheet(true)) }
  // The wallet picker lives in the top bar, under the sheet: close the sheet when the ticket asks for a wallet.
  useEffect(() => {
    const close = () => setSheet(false)
    window.addEventListener(OPEN_EVENT, close)
    return () => window.removeEventListener(OPEN_EVENT, close)
  }, [])
  useEffect(() => {
    if (!sheet) return
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setSheet(false)
    document.addEventListener('keydown', esc)
    return () => document.removeEventListener('keydown', esc)
  }, [sheet])
  const openSide = (side: 'buy' | 'sell') => {
    own.setOpenVals({ ...own.openVals, side })
    own.setTab('trade')
    setSheet(true)
  }
  const [tab, setTab] = useState<Tab>('positions')
  const venueMarket = useVenueMarkets().data?.find((x) => Number(x.market_id) === market.id)
  const book = showBook ? d.b : undefined

  const markPrice = Number(venueMarket?.mark_price)
  // The liquidation line: the typed order's while the Open tab has a size in it, else the open position's.
  const typed = d.b ? parseSize(own.openVals.size ?? '', d.rules) : ''
  const preview = own.tab === 'trade' && d.b && typeof typed !== 'string' ? planOpen(d.b, d.t, own.openVals.side !== 'sell', Number(typed) / 1e18, d.rules) : undefined
  const liqLine: ChartLine[] = liqLines(d.liq, preview)
  const lines: ChartLine[] = [
    ...liqLine,
    ...(markPrice > 0 ? [{ price: markPrice, label: 'Mark', tone: 'mark' as const }] : []),
    ...(d.t && d.t.size !== 0 ? [{ price: d.t.entry, label: `Entry ${d.fmt(d.t.size)}`, tone: 'entry' as const }] : []),
    ...(book && book.restingPrice && book.waiting > 0 ? [{ price: book.restingPrice, label: `Synthetic ${book.queueSide > 0 ? 'bid' : 'ask'}`, tone: 'resting' as const }] : []),
  ]
  const marks: BookMark[] = book && book.restingPrice && book.waiting > 0 ? [{ price: book.restingPrice, side: book.queueSide > 0 ? 'bid' : 'ask', label: 'synthetic' }] : []

  const bar = syntheticBar(d)
  const counts = {
    positions: d.hasPosition ? 1 : 0,
    orders: d.hasOrder ? 1 : 0,
  }

  // Focus mode (synthetic book only): the live chart fills the page; opt-in and remembered in this browser.
  if (focus && d.spec) return <FocusDesk d={d} onExit={() => setFocus(false)} />

  return (
    <div className="t-desk" data-testid="trade-desk" data-mode="synthetic" data-market={market.slug} data-pane={pane} data-sheet={sheet ? '1' : undefined}>
      <h1 className="sr-only">Trade {market.symbol}</h1>
      {d.spec && (
        <div className="t-focus-row">
          <button type="button" className="p-btn-sm" onClick={() => setFocus(true)} data-testid="focus-toggle" title="The live chart fills the page, with a compact ticket">
            Focus
          </button>
        </div>
      )}
      <MarketStrip market={market} b={d.b} />
      {d.spec && <LiquidationNotice d={d} />}
      {/* The open position's live P&L leads the page, above chart and ticket, on desktop and phone. */}
      {d.spec && <LivePnlBox d={d} />}
      <div className="t-phone-tabs" role="tablist" aria-label="Show">
        {(
          [
            ['chart', 'Chart'],
            ['book', 'Order book'],
            ['queue', 'Queue'],
          ] as const
        ).map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={pane === k} onClick={() => setPane(k)}>
            {label}
          </button>
        ))}
      </div>
      <div className="trade-board t-board">
        <div className="area-chart">
          <PriceChart key={market.id} marketId={market.id} symbol={`${market.base} / USDC`} stepPrice={venueMarket?.config.step_price} lines={lines} defaultInterval="1h" sparse />
        </div>
        <div className="area-book t-mid">
          <div className="t-pane-queue">
            {showBook ? (
              <QueuePanel d={d} onHide={() => setShowBook(false)} />
            ) : (
              <button type="button" className="t-syn-show" onClick={() => setShowBook(true)} data-testid="queue-toggle">
                <span>Synthetic queue hidden</span>
                <strong>Show</strong>
              </button>
            )}
          </div>
          <div className="t-pane-book">
            <OrderBook key={market.id} marketId={market.id} market={venueMarket} base={market.base} marks={marks} tag="RISEx liquidity" tradesPane={d.spec ? <BookTrades d={d} /> : undefined} />
          </div>
        </div>
        <div className="t-sheet-backdrop" onClick={() => setSheet(false)} aria-hidden="true" />
        <div className="area-ticket">
          <div className="t-sheet-head">
            <strong>{market.base} / USDC</strong>
            <button type="button" className="p-btn-sm" onClick={() => setSheet(false)} data-testid="sheet-close">
              Close
            </button>
          </div>
          <div className="t-ticket" data-testid="trade-ticket">
            {              d.spec ? (
                <Ticket active={st.tab} onActive={st.setTab} tabs={syntheticTabs(d, st)} />
              ) : (
                <div className="t-unavailable" data-testid="book-unavailable">
                  <strong>Not available on {market.base} yet</strong>
                  <p>{market.bookPending}</p>
                  <p>
                    <a href={tradeHref('eth', 'synthetic')}>Trade ETH on the synthetic book</a>.
                  </p>
                </div>
              )}
          </div>
        </div>
        <div className="area-account t-bottom">
          <AccountBar
            title="Synthetic book"
            cells={bar.cells}
            tone={bar.tone}
            actions={
                d.spec && d.address ? (
                  <button className="p-btn-sm" onClick={() => st.setTab('margin')}>
                    Margin
                  </button>
                ) : null
            }
          />
          <section className="surface t-tables">
            <div className="book-tabs t-tabs" role="tablist" aria-label="Your trading">
              {(['positions', 'orders', 'fills'] as Tab[]).map((k) => (
                <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>
                  {k === 'fills' ? 'History' : k[0].toUpperCase() + k.slice(1)}
                  {k !== 'fills' && counts[k] ? <em>{counts[k]}</em> : null}
                </button>
              ))}
              <span className="t-tabs-mode">Synthetic book · {market.base}</span>
            </div>
            <div className="t-table-body">
              {!d.spec ? (
                  <p className="p-none">{market.bookPending}</p>
                ) : tab === 'positions' ? (
                  <SyntheticPositions d={d} st={st} />
                ) : tab === 'orders' ? (
                  <SyntheticOrders d={d} />
                ) : d.address ? (
                  <SyntheticHistory d={d} />
                ) : (
                  <SyntheticFills d={d} />
                )}
            </div>
          </section>
        </div>
      </div>
      <div className="t-phonebar" data-testid="phone-bar">
        {d.spec ? (
          <>
            <button type="button" className="btn long" onClick={() => openSide('buy')}>
              Long {market.base}
            </button>
            <button type="button" className="btn short" onClick={() => openSide('sell')}>
              Short {market.base}
            </button>
          </>
        ) : (
          <button type="button" className="btn btn-primary" onClick={() => setSheet(true)}>
            Open the ticket
          </button>
        )}
      </div>
    </div>
  )
}
