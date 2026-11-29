import type { ReactNode } from 'react'
import { RisexLogo } from '../brand/partners'
import { bookMarkets, tradeHref } from '../config/tradeMarkets'
import { MatchSketch } from '../book/MatchSketch'
import { useBook } from '../book/book'
import { usePoolFlows } from '../book/poolFlows'
import { SimNote } from '../book/HousePanels'
import { dollars } from '../book/sizing'
import { money } from '../book/synthetic'
import { DEPLOYED_TERMS, pct, termsOf } from '../book/terms'
import { Skel } from '../kit/ui'
import '../book/labs-home.css'

const [ETH_BOOK, BTC_BOOK] = (() => {
  const books = bookMarkets()
  return [books.find((m) => m.base === 'ETH'), books.find((m) => m.base === 'BTC')]
})()

const compact = (n: number) => (Math.abs(n) >= 10_000 ? `$${(n / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })}k` : dollars(n, n < 10 ? 2 : 0))

function Figure({ label, value, sub, testid }: { label: string; value: ReactNode; sub: ReactNode; testid: string }) {
  return (
    <div className="lh-fig" data-testid={testid}>
      <dt>{label}</dt>
      <dd>
        <span className="lh-fig__v">{value}</span>
        <small>{sub}</small>
      </dd>
    </div>
  )
}

/** Open interest across both books, their volume over the last day (left out when no stats service is configured), and the RISEx ETH mid. */
function LiveFigures() {
  const ethQ = useBook(ETH_BOOK?.book.address, !!ETH_BOOK)
  const btcQ = useBook(BTC_BOOK?.book.address, !!BTC_BOOK)
  const eth = ethQ.data
  const btc = btcQ.data
  const bookFailed = (ethQ.isError && !eth) || (btcQ.isError && !btc)
  const ethFlows = usePoolFlows('ETH', '1d')
  const btcFlows = usePoolFlows('BTC', '1d')
  const books = [eth, btc].filter((b) => b !== undefined)
  const ready = books.length === [ETH_BOOK, BTC_BOOK].filter(Boolean).length
  const oi = books.reduce((s, b) => s + (b.longOI + b.shortOI) * b.mark, 0)
  const flows = [ethFlows.data, btcFlows.data]
  const absent = flows.some((f) => f?.status === 'absent')
  const failed = (ethFlows.isError && !ethFlows.data) || (btcFlows.isError && !btcFlows.data)
  const volume = flows.every((f) => f?.status === 'ok') ? flows.reduce((s, f) => s + (f?.status === 'ok' ? f.flows.totals.volume : 0), 0) : undefined
  const behind = flows.some((f) => f?.status === 'ok' && (f.behindSince !== undefined || f.asOf !== undefined || !f.flows.coverage.complete))
  const mid = eth?.mid ?? eth?.mark
  return (
    <dl className="lh-figs">
      <Figure label="Open interest" value={ready ? compact(oi) : bookFailed ? '—' : <Skel />} sub={bookFailed ? 'chain read failed, retrying' : 'long + short, both books'} testid="home-oi" />
      {!absent && (
        <Figure
          label="24h volume"
          value={volume !== undefined ? compact(volume) : failed ? '—' : <Skel />}
          sub={failed ? 'stats service not answering' : behind ? 'both books, stats catching up' : 'both books'}
          testid="home-volume"
        />
      )}
      <Figure
        label={eth && eth.mid === undefined ? 'RISEx ETH mark' : 'RISEx ETH mid'}
        value={mid !== undefined ? money(mid) : bookFailed ? '—' : <Skel />}
        sub={eth?.mid !== undefined ? 'best bid and ask ÷ 2' : eth ? 'mid unavailable, showing the mark' : 'best bid and ask ÷ 2'}
        testid="home-mid"
      />
    </dl>
  )
}

function Card({ href, kicker, title, children, cta }: { href: string; kicker: string; title: string; children: ReactNode; cta: string }) {
  return (
    <a className="lh-card" href={href}>
      <span className="lh-card__k">{kicker}</span>
      <h2>{title}</h2>
      <p>{children}</p>
      <span className="lh-card__cta">
        {cta}
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M3 8h10M9 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    </a>
  )
}

export function LabsHome() {
  const eth = termsOf(useBook(ETH_BOOK?.book.address, !!ETH_BOOK).data, DEPLOYED_TERMS.ETH)
  return (
    <div className="lh-home">
      <section className="lh-hero">
        <div className="lh-hero__copy">
          <p className="lh-eyebrow">
            <span>Dojima Labs · testnet</span>
            <span className="lh-on">
              on <RisexLogo height={12} />
            </span>
          </p>
          <h1>Synthetic Book</h1>
          <p className="lh-lede">
            Trade ETH and BTC at the RISEx mid, with no spread. Traders are matched against each other first; only the net waits on RISEx, as one order.
          </p>
          <div className="lh-cta">
            <a className="btn btn-primary" href={tradeHref('eth', 'synthetic')}>
              Trade ETH
            </a>
            <a className="btn btn-ghost" href={tradeHref('btc', 'synthetic')}>
              Trade BTC
            </a>
            <a className="btn btn-ghost" href="#/how">
              How it works
            </a>
          </div>
          <LiveFigures />
          <SimNote />
        </div>
        <div className="lh-hero__art">
          <MatchSketch />
        </div>
      </section>

      <section className="lh-cards" aria-label="Where to go">
        <Card href={tradeHref('eth', 'synthetic')} kicker="Trade" title="Long or short, at the mid" cta="Open the trade desk">
          Up to {eth.maxLeverage}× on ETH. {pct(eth.tradeFee)} of order value per fill, and a share of profit on a winning close. No funding.
        </Card>
        <Card href="#/liquidity" kicker="Liquidity" title="Fund the pool" cta="See the pools">
          Add test USDC for shares in a book’s pool. It earns the fees and carries funding and bad debt; it is built to hold no position of its own.
        </Card>
        <Card href="#/portfolio" kicker="Portfolio" title="Your positions" cta="Open your portfolio">
          Your synthetic positions, pool shares and recent activity across both books, for the connected wallet.
        </Card>
      </section>
    </div>
  )
}
