import { useState } from 'react'
import { useAccount } from 'wagmi'
import { bookMarkets, tradeHref, type BookSpec, type TradeMarket } from '../config/tradeMarkets'
import { useWalletBalances } from '../kit/balances'
import { bookCall, num, useBook, useTrader } from '../book/book'
import { USDC_DECIMALS, amount } from '../kit/fields'
import { approveUsdc } from '../kit/market'
import { ActivityFeed } from '../book/showcase'
import { ActionCard, GetUsdc } from '../kit/ticket'
import { PageHead, Panel, Rows, Skel, Ticket, WalletHint } from '../kit/ui'
import { PoolHistoryPanel, RangeScope } from '../book/PoolHistoryPanel'
import { usePoolFlows } from '../book/poolFlows'
import { stampOf } from '../kit/backendCache'
import { usePoolHistory, type PoolRange } from '../book/poolHistory'
import { BackendBanner, ExposurePanel, FeesPanel, HouseStrip, LiquidationsPanel, PositionsNow, QueuePanel, RecentPanel, useBookNow } from '../book/HousePanels'
import { LiveTag } from '../book/LivePnl'
import { liveStatus, useLiveMark } from '../book/liveMark'
import { money } from '../book/synthetic'

/** A rate as a percentage without trailing zeros: 0.1 → "10%", 0.0005 → "0.05%". */
const pct = (rate: number) => `${Number((rate * 100).toFixed(4))}%`

/**
 * One synthetic book: the pool chart, positions now and the queue, exposure over time, fees, liquidations, recent
 * liquidations and closes, and beside them the pool's terms, the visitor's share and add / remove.
 */
function BookPool({ market, book, range }: { market: TradeMarket; book: BookSpec; range: PoolRange }) {
  const { address } = useAccount()
  const b = useBook(book.address).data
  const raw = useTrader(address, book.address).data
  const bal = useWalletBalances().data
  const sharePrice = b && b.totalShares > 0 ? b.poolValue / b.totalShares : 1
  const shares = raw ? num(raw.shares) : undefined
  const live = useLiveMark(book.address, market.id)
  const h = usePoolHistory(market.base, range)
  const f = usePoolFlows(market.base, range)
  const history = h.data?.status === 'ok' ? h.data.history : undefined
  const flows = f.data?.status === 'ok' ? f.data.flows : undefined
  return (
    <div className="p-grid t-pool" data-testid={`pool-book-${market.slug}`}>
      <div className="p-main">
        <PoolHistoryPanel market={market} book={book} range={range} exposure={false} right={<LiveTag status={liveStatus(live)} />} />
        <div className="h-pair">
          <PositionsNow market={market} b={b} history={history} mark={live.mark} historyLoading={h.isLoading} historyFailed={h.isError && !h.data} historyAsOf={stampOf(h.data)} />
          <QueuePanel market={market} b={b} />
        </div>
        <ExposurePanel market={market} history={history} absent={h.data?.status === 'absent'} loading={h.isLoading} failed={h.isError} retry={() => void h.refetch()} asOf={stampOf(h.data)} />
        <div className="h-pair">
          <FeesPanel market={market} flows={flows} absent={f.data?.status === 'absent'} loading={f.isLoading} range={range} retry={() => void f.refetch()} asOf={stampOf(f.data)} />
          <LiquidationsPanel market={market} flows={flows} absent={f.data?.status === 'absent'} loading={f.isLoading} range={range} retry={() => void f.refetch()} asOf={stampOf(f.data)} />
        </div>
        <RecentPanel market={market} flows={flows} absent={f.data?.status === 'absent'} loading={f.isLoading} retry={() => void f.refetch()} asOf={stampOf(f.data)} />
        <Panel
          title={`Synthetic book pool · ${market.base}`}
          testid="book-liquidity"
          right={
            <a className="p-btn-sm" href={tradeHref(market, 'synthetic')}>
              Trade {market.base}
            </a>
          }
        >
          <p className="labs-note">
            The pool backs the book. It holds no position of its own and earns{' '}
            {b
              ? `${pct(b.winFee)} of traders’ winning profits${b.tradeFee > 0 ? `, plus the ${pct(b.tradeFee)} fee on the value of every fill` : ''}`
              : 'a share of traders’ winning profits and the fee on order size'}
            .
          </p>
          <Rows
            rows={[
              ['Pool value', b ? `$${money(b.poolValue)}` : <Skel />],
              ['Price per share', b ? `$${money(sharePrice, 4)}` : <Skel />],
              ['Open interest', b ? `${money(b.longOI, 3)} long · ${money(b.shortOI, 3)} short ${market.base}` : <Skel />],
              ['Must cover', b ? `${money(b.poolCover * 100, 0)}% of the larger side’s value` : <Skel />],
            ]}
          />
          <h3 className="t-sub">Your liquidity</h3>
          {!address ? (
            <WalletHint what="supply the pool" />
          ) : shares === undefined || !b ? (
            <Rows rows={[['Shares', <Skel />]]} />
          ) : shares === 0 ? (
            <p className="p-none">No liquidity supplied.</p>
          ) : (
            <Rows
              rows={[
                ['Shares', money(shares)],
                ['Worth now', `$${money(shares * sharePrice)}`],
                ['Share of pool', b.totalShares > 0 ? `${((shares / b.totalShares) * 100).toFixed(1)}%` : '—'],
              ]}
            />
          )}
        </Panel>
      </div>
      <Ticket
        tabs={[
          {
            id: 'add',
            label: 'Add',
            content: (
              <ActionCard
                title="Add liquidity"
                heading
                testid="book-add"
                description="Deposit USDC for pool shares at today’s pool value."
                submit="Add liquidity"
                fields={[{ name: 'amount', label: 'Amount', kind: 'amount', token: 'USDC', decimals: 6, placeholder: '50', balance: { value: bal?.usdc, decimals: 6, label: 'Wallet', empty: <GetUsdc /> } }]}
                review={(v) => (Number(v.amount) > 0 ? [['You receive', `≈ ${money(Number(v.amount) / sharePrice)} shares`]] : null)}
                build={(v) => {
                  const a = amount(v.amount, USDC_DECIMALS, 'Amount')
                  if (typeof a === 'string') return a
                  return [approveUsdc(address!, book.address, a, 'the book'), bookCall('Add liquidity', 'addLiquidity', [a], book.address)]
                }}
              />
            ),
          },
          {
            id: 'remove',
            label: 'Remove',
            content: (
              <ActionCard
                title="Remove liquidity"
                heading
                testid="book-remove"
                description="Burn shares for USDC at pool value, as long as the pool still covers open positions."
                submit="Remove liquidity"
                blocked={!raw?.shares ? 'No pool shares' : undefined}
                fields={[{ name: 'shares', label: 'Shares', kind: 'amount', token: 'shares', decimals: 18, balance: { value: raw?.shares, decimals: 18, label: 'You hold' } }]}
                review={(v) => (Number(v.shares) > 0 ? [['You receive', `≈ $${money(Number(v.shares) * sharePrice)}`]] : null)}
                build={(v) => {
                  const sh = amount(v.shares, 18, 'Shares')
                  if (typeof sh === 'string') return sh
                  return [bookCall('Remove liquidity', 'removeLiquidity', [sh], book.address)]
                }}
              />
            ),
          },
        ]}
      />
    </div>
  )
}

export function LiquidityPage() {
  const books = bookMarkets()
  const [range, setRange] = useState<PoolRange>('7d')
  const [slug, setSlug] = useState(books[0].slug)
  // One read per book for the header strip; the list of books is fixed, so the hooks run in a stable order.
  const nows = books.map((m) => ({ market: m, ...useBookNow(m, range) }))
  const market = books.find((m) => m.slug === slug) ?? books[0]
  return (
    <>
      <PageHead
        title="Liquidity"
        sub="Back the synthetic books: each pool takes the other side of traders’ positions and is paid from their fees and losses."
        right={<RangeScope range={range} onRange={setRange} />}
      />
      <BackendBanner />
      <HouseStrip books={nows} range={range} />
      <div className="h-books" role="radiogroup" aria-label="Book">
        {nows.map(({ market: m, book }) => (
          <button key={m.slug} type="button" role="radio" aria-checked={m.slug === market.slug} className={m.slug === market.slug ? 'active' : ''} onClick={() => setSlug(m.slug)}>
            <strong>{m.base}</strong>
            <span>{book ? `$${money(book.poolValue)}` : '…'}</span>
          </button>
        ))}
      </div>
      {/* Sibling keys must differ: two children keyed by the same slug left the old book's grid in the page on every
          switch (React cannot tell them apart and leaks the node it no longer tracks). */}
      <BookPool key={`pool-${market.slug}`} market={market} book={market.book} range={range} />
      <ActivityFeed key={`activity-${market.slug}`} experiment="syntheticBook" market={market.base} title={market.base === 'ETH' ? 'Book activity · ETH' : `Book fills · ${market.base}`} quiet />
    </>
  )
}
