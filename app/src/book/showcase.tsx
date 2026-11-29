import { useState, type ReactNode } from 'react'
import type { Activity, Experiment as CatalogKey } from '@dojima/book-sdk'
import { shortAddr } from '../lib/format'
import { useActivity, type ActivityResult } from './activity'
import { asOfTime } from '../kit/backendCache'
import { dayOf } from '../kit/coverage'
import { isSim, useSimWallets } from './sim'
import { useLive } from './live'
import { explorerAddress, explorerTestnetTx } from '../kit/onchain'
import { useProxyState } from '../kit/components'
import { StatusChip } from '../kit/ui'
import { type Experiment } from './status'
import { fundingPct, price, useFeedStatus, useVenueBook, useVenueMarkets, useVenueTrades } from '../market/venue'

/** Block height and how updates arrive (WebSocket subscription or HTTP polling). */
export function LiveBadge() {
  const live = useLive()
  const tone = live.mode === 'websocket' ? 'good' : live.mode === 'polling' ? 'warn' : 'muted'
  const text = live.mode === 'websocket' ? 'live · websocket' : live.mode === 'polling' ? 'live · polling' : 'connecting'
  return (
    <span className={`labs-badge labs-badge-${tone}`} data-testid="live-badge" title="Contract events refresh the page as they land">
      {text}
      {live.block !== undefined && ` · block ${live.block.toLocaleString('en-US')}`}
    </span>
  )
}

/** The page-title status pill: live, or what is still pending, read from the experiment's proxy. */
export function RoleChip({ e, live = 'Live', pending = 'Orders pending', href }: { e: Experiment; live?: string; pending?: string; href?: string | null }) {
  const role = useProxyState(e.proxy ?? 'syntheticBook').data?.role
  if (!e.proxy || role === 'granted')
    return (
      <StatusChip tone="good" href={href}>
        {live}
      </StatusChip>
    )
  return (
    <StatusChip tone={role ? 'warn' : 'muted'} href={href}>
      <span data-testid={`chip-${e.key}`}>{role ? pending : 'Checking…'}</span>
    </StatusChip>
  )
}

export function VenuePanel() {
  const markets = useVenueMarkets()
  const [market, setMarket] = useState(1)
  const book = useVenueBook(market, 5)
  const trades = useVenueTrades(market)
  const feed = useFeedStatus()
  const m = markets.data?.find((x) => Number(x.market_id) === market)
  return (
    <section className="card labs-venue" data-testid="venue">
      <div className="card-head">
        <h2>RISEx testnet venue</h2>
        <span className={`labs-badge labs-badge-${feed === 'open' ? 'good' : 'muted'}`} title="Public market-data socket">
          {feed === 'open' ? 'feed live' : 'feed down · REST polling'}
        </span>
      </div>
      {markets.isError && <div className="notice notice-bad">RISEx testnet API: {markets.error.message}</div>}
      <div className="venue-markets">
        {(markets.data ?? []).map((x) => (
          <button
            key={x.market_id}
            className={`venue-market${Number(x.market_id) === market ? ' active' : ''}`}
            onClick={() => setMarket(Number(x.market_id))}
          >
            <span className="metric-label">{x.display_name}</span>
            <strong data-testid={`mark-${x.market_id}`}>{price(x.mark_price)}</strong>
            <span className="stat-sub">
              index {price(x.index_price)} · funding {fundingPct(x.current_funding_rate)}/h
            </span>
          </button>
        ))}
        {!markets.data && !markets.isError && <span className="muted">Reading RISEx testnet…</span>}
      </div>
      <div className="venue-book">
        <div>
          <span className="metric-label">Bids</span>
          {(book.data?.bids ?? []).slice(0, 5).map((l) => (
            <div key={'b' + l.price} className="venue-level up">
              <span>{price(l.price, m && Number(m.config.step_price) < 1 ? 2 : 1)}</span>
              <span>{Number(l.quantity).toLocaleString('en-US', { maximumFractionDigits: 4 })}</span>
            </div>
          ))}
        </div>
        <div>
          <span className="metric-label">Asks</span>
          {(book.data?.asks ?? []).slice(0, 5).map((l) => (
            <div key={'a' + l.price} className="venue-level down">
              <span>{price(l.price, m && Number(m.config.step_price) < 1 ? 2 : 1)}</span>
              <span>{Number(l.quantity).toLocaleString('en-US', { maximumFractionDigits: 4 })}</span>
            </div>
          ))}
        </div>
        <div>
          <span className="metric-label">Last trades</span>
          {trades.length ? (
            trades.map((t) => (
              <div key={t.id} className={`venue-level ${t.side === 'buy' ? 'up' : 'down'}`}>
                <span>{price(t.price)}</span>
                <span>{t.size}</span>
              </div>
            ))
          ) : (
            <p className="labs-note">
              {feed === 'open' ? 'Waiting for a trade…' : 'Trades stream over the public socket, which is unreachable right now; the book above polls REST every 3 s.'}
            </p>
          )}
        </div>
      </div>
      {m && (
        <p className="labs-note">
          24h volume {Number(m.quote_volume_24h).toLocaleString('en-US', { maximumFractionDigits: 0 })} USDC · open interest{' '}
          {Number(m.open_interest).toLocaleString('en-US', { maximumFractionDigits: 2 })} · max leverage {m.config.max_leverage}× · price band{' '}
          {Number(m.config.match_price_band) * 100}%
        </p>
      )}
    </section>
  )
}

const KIND_TONE: Partial<Record<Activity['kind'], string>> = {
  liquidation: 'bad',
  open: 'good',
  lp: 'muted',
  fill: 'good',
  queue: 'muted',
  cancel: 'muted',
  resting: 'muted',
  alert: 'bad',
  admin: 'muted',
}
const EXPERIMENT_SHORT: Record<CatalogKey, string> = { syntheticBook: 'Book' }

function SourceNote({ r }: { r?: ActivityResult }) {
  if (!r) return null
  if (r.source.kind === 'indexer') {
    const c = r.source.coverage
    const through = `through block ${r.source.scannedThrough?.toLocaleString('en-US')}`
    // "Full history since deploy" only when the indexer says it is backfilled, reaches back to the start and is current.
    if (!c.stale && !c.truncated && c.complete) return <p className="labs-note" data-testid="activity-source">From the indexer, full history since deploy, {through}.</p>
    return (
      <p className="labs-note" data-testid="activity-source">
        From the indexer, {through}
        {c.partialFrom !== undefined ? `, showing recent activity only (from block ${c.partialFrom.toLocaleString('en-US')})` : ''}
        {c.truncated ? `, complete from ${c.completeFrom ? dayOf(c.completeFrom) : 'a later date'} (earlier activity is not listed)` : ''}
        {c.stale ? `. ${c.error ? 'The indexer reports an error reading the chain' : 'The indexer has not scanned new blocks'} since ${c.at ? asOfTime(c.at) : 'its last scan'}, so recent activity may be missing.` : '.'}
      </p>
    )
  }
  return (
    <p className="labs-note">
      Read straight from chain logs, blocks {r.source.fromBlock.toLocaleString('en-US')}–{r.source.toBlock.toLocaleString('en-US')} (the RPC caps a query at 5,000
      blocks, about 80 minutes), because {r.source.reason}. Run <code>npm run dev</code> for full history.
    </p>
  )
}

/** Recent opens, borrows, orders, liquidations and LP moves. `mine` adds a Yours / Everyone switch for a wallet. */
export function ActivityFeed({
  experiment,
  account,
  title = 'Activity',
  limit = 12,
  mine,
  quiet,
  market,
}: {
  experiment?: CatalogKey
  /** A synthetic book's market: another market's book (BTC) reads its fills from `/book/fills?market=`. */
  market?: string
  account?: string
  title?: string
  limit?: number
  /** The connected wallet: offers "Yours" (the default once connected) next to "Everyone". */
  mine?: string
  /** Product pages: a one-line source note instead of the full explanation. */
  quiet?: boolean
}) {
  const [scope, setScope] = useState<'mine' | 'all'>('mine')
  const filter = account ?? (mine && scope === 'mine' ? mine : undefined)
  const q = useActivity({ experiment, account: filter, limit, market })
  const sims = useSimWallets()
  return (
    <section className="card p-activity" data-testid="activity">
      <div className="card-head">
        <h2>{title}</h2>
        {mine ? (
          <div className="p-scope" role="tablist" aria-label="Whose activity">
            {(
              [
                ['mine', 'Yours'],
                ['all', 'Everyone'],
              ] as const
            ).map(([v, l]) => (
              <button key={v} role="tab" aria-selected={scope === v} className={scope === v ? 'active' : ''} onClick={() => setScope(v)}>
                {l}
              </button>
            ))}
          </div>
        ) : (
          !quiet && <span className="labs-badge labs-badge-muted">{q.data?.source.kind === 'indexer' ? 'indexer' : 'chain logs'}</span>
        )}
      </div>
      {q.isError && <div className="notice notice-bad">Could not read activity: {q.error.message}</div>}
      {q.isLoading && (
        <ol className="labs-feed" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <li key={i}>
              <span className="p-skel" style={{ width: 52 }} />
              <span className="p-skel" style={{ width: '60%' }} />
              <span className="p-skel" style={{ width: 70 }} />
            </li>
          ))}
        </ol>
      )}
      {q.data && !q.data.items.length && (
        <p className="labs-note">{filter && mine ? 'Nothing from your wallet in this window yet.' : 'No activity in this window.'}</p>
      )}
      <ol className="labs-feed">
        {(q.data?.items ?? []).map((i) => (
          <li key={i.id}>
            <span className={`labs-badge labs-badge-${KIND_TONE[i.kind] ?? 'muted'}`}>{i.kind}</span>
            <span className="feed-label">
              {i.label}
              {!experiment && <span className="muted"> · {EXPERIMENT_SHORT[i.experiment]}</span>}
            </span>
            <span className="feed-meta">
              {i.account && (
                <a className="mono" href={explorerAddress(i.account)} target="_blank" rel="noreferrer">
                  {shortAddr(i.account)}
                </a>
              )}
              {i.account && isSim(sims, i.account) && (
                <em className="t-sim" title="A simulated trader the Dojima backend runs on testnet so the book has company">
                  simulated
                </em>
              )}
              <a className="mono" href={explorerTestnetTx(i.tx)} target="_blank" rel="noreferrer">
                #{i.block.toLocaleString('en-US')} ↗
              </a>
            </span>
          </li>
        ))}
      </ol>
      {quiet ? <QuietSource r={q.data} /> : <SourceNote r={q.data} />}
    </section>
  )
}

function QuietSource({ r }: { r?: ActivityResult }) {
  if (!r) return null
  return (
    <p className="labs-note" data-testid="activity-source">
      {r.source.kind === 'chain'
        ? 'Last 80 minutes, read from the chain.'
        : r.source.coverage.stale
          ? `From the Dojima indexer, as of ${r.source.coverage.at ? asOfTime(r.source.coverage.at) : 'its last scan'}: it has not updated since.`
          : r.source.coverage.partialFrom !== undefined
            ? 'From the Dojima indexer, showing recent activity only.'
            : r.source.coverage.truncated
            ? `From the Dojima indexer, complete from ${r.source.coverage.completeFrom ? dayOf(r.source.coverage.completeFrom) : 'a later date'}.`
            : 'Full history from the Dojima indexer.'}{' '}
      <a href="#/home">More</a>
    </p>
  )
}

export function Tabs<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="segmented labs-tabs" role="tablist">
      {options.map(([v, label]) => (
        <button key={v} role="tab" aria-selected={v === value} className={v === value ? 'active' : ''} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  )
}

/** A step the visitor cannot take yet, shown in place with the reason read live. */
export function BlockedStep({ title, reason, children }: { title: string; reason: string; children?: ReactNode }) {
  return (
    <section className="card labs-action labs-blocked" data-testid="blocked-step">
      <div className="card-head">
        <h2>{title}</h2>
        <span className="labs-badge labs-badge-warn">Blocked</span>
      </div>
      <div className="notice notice-warn">{reason}</div>
      {children}
    </section>
  )
}

export function ExplorerLink({ a, children }: { a: string; children?: ReactNode }) {
  return (
    <a href={explorerAddress(a)} target="_blank" rel="noreferrer" className="mono">
      {children ?? shortAddr(a as `0x${string}`)} ↗
    </a>
  )
}
