import { useAccount } from 'wagmi'
import { bookMarkets, tradeHref, type TradeMarket } from '../config/tradeMarkets'
import { useRisexCash, useWalletBalances } from '../kit/balances'
import { traderView, useBook, useTrader } from '../book/book'
import { ActivityFeed } from '../book/showcase'
import { PageHead, Panel, Positions, Rows, Skel, Stat, StatRow, WalletHint } from '../kit/ui'
import { GetUsdcCard } from '../book/deposit'
import { LiveTag } from '../book/LivePnl'
import { liveStatus, useLiveMark } from '../book/liveMark'
import { bookHolding, type BookHolding } from '../book/portfolio'
import { dollars, liqDistance, positionValue, signedDollars } from '../book/sizing'
import { money } from '../book/synthetic'

const BOOKS = bookMarkets()

/** Each synthetic book with the wallet's holding in it. The list of books is fixed, so the hooks run in a stable order. */
function useHoldings(address: string | undefined) {
  return BOOKS.map((market) => {
    const bq = useBook(market.book!.address)
    const tq = useTrader(address as `0x${string}` | undefined, market.book!.address)
    const b = bq.data
    const raw = tq.data
    // The same live mark as the Trade page's P&L box (liveMark.ts, a temporary shreds workaround), only while a
    // position is open; otherwise the book's regular read.
    const open = !!raw && raw.size !== 0
    const live = useLiveMark(market.book!.address, market.id, address as `0x${string}` | undefined, open)
    const status = liveStatus(live)
    // A failed read is an error to show with a retry, not a placeholder that never ends.
    const failed = !!address && (!b || !raw) && (bq.isError || tq.isError)
    const retry = () => {
      if (bq.isError) void bq.refetch()
      if (tq.isError) void tq.refetch()
    }
    return { market, b, h: b && raw ? bookHolding(traderView(raw, b), b, status.fresh ? live.mark : undefined) : undefined, status, loading: !!address && (!b || !raw) && !failed, failed, retry }
  })
}

const sz = (n: number, m: TradeMarket) => `${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 4 })} ${m.base}`

function positionRows(holdings: ReturnType<typeof useHoldings>) {
  return holdings
    .filter((x): x is typeof x & { h: BookHolding } => !!x.h && (x.h.size !== 0 || x.h.waiting !== 0))
    .map(({ market, h, b, status }) => ({
      key: market.slug,
      market: (
        <>
          {market.base} · synthetic {h.size !== 0 && <LiveTag status={status} />}
        </>
      ),
      long: (h.size || h.waiting) > 0,
      size: h.size !== 0 ? sz(h.size, market) : '—',
      entry: h.size !== 0 ? money(h.entry) : undefined,
      mark: money(h.mark),
      pnl: h.size !== 0 ? h.pnl : undefined,
      extra: [
        h.size !== 0 ? positionValue(h.size, h.mark, h.equity, b?.maxLeverage) : undefined,
        `margin ${dollars(h.margin)}`,
        h.marginRatio !== undefined ? `margin ratio ${(h.marginRatio * 100).toFixed(h.marginRatio < 0.1 ? 2 : 1)}%` : undefined,
        h.liquidation ? `liq. ${money(h.liquidation)} (${liqDistance(h.liquidation, h.mark)} away)` : h.size !== 0 ? 'no liquidation at this margin' : undefined,
        h.waiting !== 0 ? `${sz(h.waiting, market)} ${h.waiting > 0 ? 'long' : 'short'} waiting in the queue` : undefined,
      ]
        .filter(Boolean)
        .join(' · '),
      action: (
        <a className="p-btn-sm" href={tradeHref(market, 'synthetic')}>
          {h.size !== 0 ? 'Close / add margin' : 'Manage'}
        </a>
      ),
    }))
}

/** The connected wallet across the app: balances, synthetic positions, pool shares and activity. */
export function PortfolioPage() {
  const { address } = useAccount()
  const bal = useWalletBalances().data
  const cash = useRisexCash(address).data
  const holdings = useHoldings(address)
  const rows = positionRows(holdings)
  const failedBooks = holdings.filter((x) => x.failed)
  const readError = failedBooks.length > 0 && (
    <div className="notice notice-bad t-port-error" data-testid="portfolio-error">
      Could not read the {failedBooks.map((x) => x.market.base).join(' and ')} book{failedBooks.length > 1 ? 's' : ''}.{' '}
      <button type="button" className="p-btn-sm" onClick={() => failedBooks.forEach((x) => x.retry())}>
        Retry
      </button>
    </div>
  )
  const pools = holdings.filter((x) => x.h && x.h.shares > 0)
  const marginOnly = holdings.filter((x) => x.h && x.h.size === 0 && x.h.waiting === 0 && x.h.margin > 0)
  const lpWorth = pools.reduce((s, x) => s + (x.h?.shareValue ?? 0), 0)
  const bookPnl = holdings.reduce((s, x) => s + (x.h?.size ? x.h.pnl : 0), 0)

  const head = <PageHead title="Portfolio" sub="Everything this wallet holds on the testnet experiments, in one place." />
  if (!address)
    return (
      <>
        {head}
        <Panel title="Your portfolio" testid="portfolio-empty">
          <WalletHint what="see your balances and positions" />
        </Panel>
      </>
    )

  return (
    <>
      {head}
      <StatRow>
        <Stat label="Wallet" value={bal ? `${(Number(bal.usdc) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 })}` : <Skel />} sub="USDC" />
        <Stat label="RISEx balance" value={cash === undefined ? <Skel /> : cash.failed ? '—' : dollars(cash.free)} sub={cash?.failed ? 'could not read it, try again' : 'free to use'} />
        <Stat label="Synthetic P&L" value={holdings.some((x) => x.loading) ? <Skel /> : signedDollars(bookPnl)} sub="open positions" />
        <Stat label="Pool shares" value={holdings.some((x) => x.loading) ? <Skel /> : dollars(lpWorth)} sub="worth now" />
      </StatRow>
      <div className="p-grid">
        <div className="p-main">
          <Panel title="Synthetic positions" testid="portfolio-positions">
            {readError}
            {holdings.some((x) => x.loading) ? (
              <Rows rows={[['Positions', <Skel />]]} />
            ) : (
              <Positions
                rows={rows}
                empty={
                  <>
                    No synthetic positions or waiting orders. <a href={tradeHref(BOOKS[0], 'synthetic')}>Trade →</a>
                  </>
                }
              />
            )}
            {marginOnly.length > 0 && (
              <p className="labs-note">
                Margin with no position:{' '}
                {marginOnly.map((x, i) => (
                  <span key={x.market.slug}>
                    {i > 0 && ' · '}
                    <a href={tradeHref(x.market, 'synthetic')}>
                      {dollars(x.h!.margin)} in the {x.market.base} book
                    </a>
                  </span>
                ))}
              </p>
            )}
          </Panel>
          <Panel title="Pool shares" testid="portfolio-pools">
            {readError}
            {holdings.some((x) => x.loading) ? (
              <Rows rows={[['Shares', <Skel />]]} />
            ) : !pools.length ? (
              <p className="p-none">
                No liquidity supplied to the synthetic books. <a href="#/liquidity">Liquidity →</a>
              </p>
            ) : (
              <Rows
                rows={pools.map((x) => [
                  `${x.market.base} book`,
                  <span>
                    {dollars(x.h!.shareValue)} · {(x.h!.shareOfPool * 100).toFixed(1)}% of the pool · <a href="#/liquidity">Manage</a>
                  </span>,
                ])}
              />
            )}
          </Panel>
          <ActivityFeed title="Your activity" mine={address} />
        </div>
        <div className="t-port-side">
          <GetUsdcCard />
        </div>
      </div>
    </>
  )
}
