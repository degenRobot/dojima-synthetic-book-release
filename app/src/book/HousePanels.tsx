/**
 * The Liquidity page's panels for one synthetic book: positions now, exposure over time, fees, liquidations, recent
 * liquidations and closes, and the queue. History comes from `/book/pool/history`, flows from
 * `/book/pool/flows`; a block whose route is not published yet is replaced by a short note.
 */
import type { ReactNode } from 'react'
import type { BookSpec, TradeMarket } from '../config/tradeMarkets'
import { useBook, type BookState } from './book'
import { explorerTestnetTx } from '../kit/onchain'
import { usePoolFlows, type FlowRow, type PoolFlows } from './poolFlows'
import { usePoolHistory, type PoolHistory, type PoolRange } from './poolHistory'
import { ExplorerLink } from './showcase'
import { isSim, simDisclosure, useSimCount, useSimWallets } from './sim'
import { Panel, Rows, Skel, Stat, StatRow } from '../kit/ui'
import { BarChart, SeriesChart } from './HouseCharts'
import { exposureSeries, feeBars, houseTotals, liquidationBars, mergeBuckets, poolMoveFor, queueNow, unhedgedSize, type BookNow } from './houseView'
import { exposureOf } from './poolView'
import { asOfTime, oldestStamp, stampOf, stampWords, useBackendDown, type Stamp } from '../kit/backendCache'
import { dayOf, scannedWords, type Coverage } from '../kit/coverage'
import { dollars, signedDollars } from './sizing'
import { money } from './synthetic'

const size = (n: number, base: string, frac = 3) => `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: frac })} ${base}`
const compact = (n: number) =>
  Math.abs(n) >= 10_000 ? `${n < 0 ? '−' : ''}$${(Math.abs(n) / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })}k` : dollars(n, Math.abs(n) < 10 ? 2 : 0)
export const RANGE_WORDS: Record<PoolRange, string> = { '1d': 'the last day', '7d': 'the last 7 days', '30d': 'the last 30 days', all: 'all recorded history' }

/** Indexer disabled or route absent: one quiet line in place of the block. */
function Absent({ what, testid }: { what: string; testid?: string }) {
  return (
    <p className="p-none" data-testid={testid ?? 'flows-absent'}>
      {what} requires the optional indexer (<code>VITE_BOOK_API</code>). Live on-chain book state is shown above.
    </p>
  )
}

/** The backend did not answer (timeout, 5xx) and nothing is remembered: say so, in place of the block. */
export function ReadFailed({ what, retry, testid }: { what: string; retry: () => void; testid?: string }) {
  return (
    <div className="notice notice-bad" role="status" data-testid={testid ?? 'read-failed'}>
      Stats service not answering, so {what} cannot show. Retrying.{' '}
      <button type="button" className="p-btn-sm" onClick={retry}>
        Retry now
      </button>
    </div>
  )
}

/** A backend figure still loading: a skeleton, or once the backend is slow, words saying so. */
export function Waiting({ label }: { label?: string }) {
  const { down } = useBackendDown()
  if (!down) return label ? <Rows rows={[[label, <Skel />]]} /> : <Skel />
  return (
    <span className="h-down" role="status" data-testid="backend-slow">
      Stats service slow to answer. Waiting.
    </span>
  )
}

export { stampWords }

/**
 * The figures showing are not current: the backend is not answering and this is the last good answer (read at that
 * time), or it answered but says its data stopped updating (at the server's own time).
 */
export function AsOf({ at, testid }: { at?: Stamp; testid?: string }) {
  if (!at) return null
  return (
    <p className="fine h-asof" role="status" data-testid={testid ?? 'as-of'}>
      As of {asOfTime(at.at)}: {stampWords(at)}
    </p>
  )
}

/** Flows the indexer is still catching up on, or that do not reach back to the start of the range. */
export function CoverageNote({ c }: { c?: Coverage }) {
  if (!c) return null
  return (
    <>
      {!c.complete && (
        <p className="fine h-partial-note" role="status" data-testid="flows-partial">
          Still loading history{scannedWords(c) ? ` (scanned to ${scannedWords(c)})` : ''}: these totals are partial.
        </p>
      )}
      {c.truncated && (
        <p className="fine h-partial-note" role="status" data-testid="flows-truncated">
          Does not go back to the start of the range: complete from {c.completeFrom ? dayOf(c.completeFrom) : 'a later date'}.
        </p>
      )}
    </>
  )
}

/** A total the indexer has not finished counting. */
const Partial = ({ on, children }: { on?: boolean; children: ReactNode }) =>
  on ? (
    <>
      {children} <em className="h-partial">partial</em>
    </>
  ) : (
    <>{children}</>
  )

/**
 * One line at the top of a page fed by the backend, while any of its routes is failing: what comes from where, and
 * that the live figures read from the chain are still current.
 */
export function BackendBanner() {
  const { down, since, stale, behind, behindSince } = useBackendDown()
  if (!down && behind)
    return (
      <div className="notice notice-warn h-banner" role="status" data-testid="backend-banner">
        <strong>History and totals are showing figures from {behindSince ? asOfTime(behindSince) : 'earlier'}.</strong> The Dojima backend answers, but says it has not
        updated since then. Live figures read from the chain (pool funds, open interest, positions, the queue) are current.
      </div>
    )
  if (!down) return null
  return (
    <div className="notice notice-warn h-banner" role="status" data-testid="backend-banner">
      <strong>{stale ? 'History and totals are showing the last figures read.' : 'History and totals are unavailable right now.'}</strong> They come from the Dojima backend, which has been slow or not answering since{' '}
      {since ? asOfTime(since) : 'a moment ago'}. The page keeps trying and shows the last figures it read where it has them. Live figures read from the
      chain (pool funds, open interest, positions, the queue) are current.
    </div>
  )
}

export type BookNowRead = BookNow & {
  flowsAbsent: boolean
  flowsFailed: boolean
  retryFlows: () => void
  historyAbsent: boolean
  historyFailed: boolean
  flowsAsOf?: Stamp
  historyAsOf?: Stamp
  flowsCoverage?: Coverage
}

/**
 * The plain note beside a return, fee or volume figure: the book's volume is mostly Dojima's own simulated traders,
 * so the figure does not show outside demand. The count comes from the indexer's sim route; without it the note
 * still shows, without a number.
 */
export function SimNote() {
  const count = useSimCount()
  return (
    <p className="labs-note sim-note" data-testid="sim-disclosure">
      {simDisclosure(count)}
    </p>
  )
}

/** Every book's latest numbers for the header strip; the hooks run once per book in a fixed order. */
export function useBookNow(market: TradeMarket & { book: BookSpec }, range: PoolRange): BookNowRead {
  const book = useBook(market.book.address).data
  const hq = usePoolHistory(market.base, range)
  const h = hq.data
  const f = usePoolFlows(market.base, range)
  const history = h?.status === 'ok' ? h.history : undefined
  return {
    book,
    last: history?.now ?? history?.points.at(-1),
    totals: f.data?.status === 'ok' ? f.data.flows.totals : undefined,
    flowsAbsent: f.data?.status === 'absent',
    // A failed refresh after a good read keeps the last totals; only a read that never succeeded counts as failed.
    flowsFailed: f.isError && !f.data,
    retryFlows: () => void f.refetch(),
    historyAbsent: h?.status === 'absent',
    historyFailed: hq.isError && !h,
    flowsAsOf: stampOf(f.data),
    historyAsOf: stampOf(h),
    flowsCoverage: f.data?.status === 'ok' ? f.data.flows.coverage : undefined,
  }
}

/** Totals across both books: pool funds, open interest, net exposure, traders' open P&L, fees earned and volume. */
export function HouseStrip({ books, range }: { books: BookNowRead[]; range: PoolRange }) {
  const t = houseTotals(books)
  const ready = t.complete
  const absent = books.some((b) => b.flowsAbsent)
  const failed = books.filter((b) => b.flowsFailed)
  const down = <span className="h-down">Stats service not answering. Retrying.</span>
  // Books whose flows the indexer is still catching up on, or that do not reach back to the start.
  const partial = books.map((b) => b.flowsCoverage).find((c) => c && !c.complete)
  const truncated = books.map((b) => b.flowsCoverage).find((c) => c?.truncated)
  const flowsValue = (v: number | undefined, fmt: (n: number) => string) =>
    v !== undefined ? (
      <Partial on={!!partial}>{fmt(v)}</Partial>
    ) : absent ? (
      '—'
    ) : failed.length ? (
      <button type="button" className="h-down" onClick={() => failed.forEach((b) => b.retryFlows())} data-testid="flows-retry" title="Retry now">
        Stats service not answering. Retrying.
      </button>
    ) : (
      <Waiting />
    )
  // The oldest "as of" among the books whose figures are not current.
  const flowsAsOf = oldestStamp(books.map((b) => b.flowsAsOf))
  const historyAsOf = oldestStamp(books.map((b) => b.historyAsOf))
  const flowsSub = absent
    ? 'indexer off'
    : failed.length
      ? 'from the Dojima backend'
      : flowsAsOf
        ? `as of ${asOfTime(flowsAsOf.at)}`
        : partial
          ? `still loading history${scannedWords(partial) ? `, ${scannedWords(partial)}` : ''}`
          : truncated
            ? `complete from ${truncated.completeFrom ? dayOf(truncated.completeFrom) : 'a later date'}`
            : RANGE_WORDS[range]
  const historyAbsent = books.some((b) => b.historyAbsent)
  const historyDown = books.every((b) => b.historyFailed)
  return (
    <>
    <StatRow className="h-strip" testid="house-strip">
      <Stat label="Pool funds" value={ready ? dollars(t.funds) : <Skel />} sub="both books" />
      <Stat label="Open interest" value={ready ? compact(t.oi) : <Skel />} sub="long + short, at mark" />
      <Stat label="Net exposure" value={ready ? dollars(Math.abs(t.net), 0) : <Skel />} sub={!ready ? 'traders’ net' : t.net === 0 ? 'traders are flat' : `traders net ${t.net > 0 ? 'long' : 'short'}; hedged on RISEx`} />
      <Stat
        label="Traders’ open P&L"
        value={t.tradersPnl !== undefined ? signedDollars(t.tradersPnl) : historyAbsent ? '—' : historyDown ? down : <Waiting />}
        sub={historyAbsent ? 'indexer off' : historyAsOf ? `as of ${asOfTime(historyAsOf.at)}` : 'offset by the books’ RISEx positions'}
      />
      <Stat label="Fees earned" value={flowsValue(t.fees, (n) => dollars(n))} sub={flowsSub} />
      <Stat label="Volume" value={flowsValue(t.volume, compact)} sub={flowsSub} />
    </StatRow>
    <SimNote />
    </>
  )
}

/**
 * One book's positions now: open interest by side, open margin, the RISEx hedge, traders' open P&L, and the
 * unhedged part of their net with what a 1% move does to the pool.
 */
export function PositionsNow({
  market,
  b,
  history,
  mark,
  historyLoading,
  historyFailed,
  historyAsOf,
}: {
  market: TradeMarket
  b?: BookState
  history?: PoolHistory
  mark?: number
  historyLoading?: boolean
  historyFailed?: boolean
  historyAsOf?: Stamp
}) {
  const base = market.base
  if (!b) return <Panel title="Positions now">{<Rows rows={[['Open interest', <Skel />]]} />}</Panel>
  const m = mark ?? b.mark
  const e = exposureOf({ t: 0, longOI: b.longOI, shortOI: b.shortOI, netSize: b.netSize, venueSize: b.venueSize, unsettled: b.queueSide * b.unsettled, mark: m })
  const tradersPnl = history?.now?.tradersPnl ?? history?.points.at(-1)?.tradersPnl
  // The indexer's mirror gap when it has one, else the book read on chain: RISEx position less traders' net and
  // fills not yet settled. Only this part moves the pool with the price.
  const gap = unhedgedSize(history?.now?.mirrorGap !== undefined ? { mirrorGap: history.now.mirrorGap } : { venueSize: b.venueSize, netSize: b.netSize, unsettled: b.queueSide * b.unsettled })
  const move = poolMoveFor(gap, m, 0.01)
  const inStep = Math.abs(gap) < 1e-9
  return (
    <Panel title={`Positions now · ${base}`} testid={`positions-now-${market.slug}`}>
      <div className="h-sides">
        <div className="h-side up">
          <span>Long</span>
          <strong>{size(b.longOI, base)}</strong>
          <span className="fine">{dollars(e.long.value, 0)}</span>
        </div>
        <div className="h-side down">
          <span>Short</span>
          <strong>{size(b.shortOI, base)}</strong>
          <span className="fine">{dollars(e.short.value, 0)}</span>
        </div>
        <div className="h-side">
          <span>Net</span>
          <strong>{size(b.netSize, base)}</strong>
          <span className="fine">{dollars(e.net.value, 0)}</span>
        </div>
      </div>
      <Rows
        rows={[
          ['Open margin', `$${money(b.totalCollateral)}`],
          ['Book’s position on RISEx', `${size(e.venue, base)}${Math.abs(e.gap) > 1e-6 ? ` (${size(e.gap, base)} out of step)` : ''}`],
          [
            'Traders’ open P&L',
            tradersPnl !== undefined ? (
              `${signedDollars(tradersPnl)}${historyAsOf ? ` (as of ${asOfTime(historyAsOf.at)})` : ''}`
            ) : historyFailed ? (
              <span className="h-down" data-testid="traders-pnl-down">
                Stats service not answering
              </span>
            ) : historyLoading ? (
              <Waiting />
            ) : (
              '—'
            ),
          ],
          [
            'Unhedged exposure',
            <span data-testid="pool-move">
              {inStep ? (
                `None: the RISEx position matches traders’ net`
              ) : (
                <>
                  {size(gap, base, 4)} · a 1% rise moves the pool <span className={move >= 0 ? 'up' : 'down'}>{signedDollars(move)}</span>
                </>
              )}
            </span>,
          ],
        ]}
      />
      <p className="labs-note">
        The book holds traders’ net on RISEx, so their open P&L is offset by that position and a price move leaves the pool about where it was. The pool’s result
        shows in the share price: fees in, bad debt and hedging costs out.
      </p>
    </Panel>
  )
}

/** Long, short, net and the RISEx position over time, in the asset. */
export function ExposurePanel({ market, history, absent, loading, failed, retry, asOf }: { market: TradeMarket; history?: PoolHistory; absent: boolean; loading: boolean; failed?: boolean; retry?: () => void; asOf?: Stamp }) {
  const s = history ? exposureSeries(history.points) : undefined
  const fmt = (v: number) => size(v, '', Math.abs(v) < 1 ? 3 : 2).trim()
  return (
    <Panel title={`Exposure over time · ${market.base}`} testid={`exposure-${market.slug}`}>
      {loading ? (
        <Waiting label="Exposure" />
      ) : absent ? (
        <Absent what="The pool’s history" testid="exposure-absent" />
      ) : failed && !history ? (
        <ReadFailed what="the exposure history" retry={() => retry?.()} />
      ) : !s || s.long.length + s.short.length < 2 ? (
        <p className="p-none">Not enough history in this range yet.</p>
      ) : (
        <>
          <AsOf at={asOf} />
          <SeriesChart
            testid="exposure-chart"
            label={`${market.base} exposure over time`}
            format={fmt}
            series={[
              { key: 'long', label: 'Long OI', points: s.long },
              { key: 'short', label: 'Short OI', points: s.short, readout: (v) => fmt(Math.abs(v)) },
              { key: 'net', label: 'Net', points: s.net },
              { key: 'venue', label: 'RISEx position', points: s.venue, dashed: true },
            ]}
          />
          <p className="labs-note">In {market.base}. Shorts are drawn below zero. The RISEx position should track the net: that is the book’s hedge.</p>
        </>
      )}
    </Panel>
  )
}

/** Fees the pool earned per bucket (on order size and on winning profits), with totals for the range. */
export function FeesPanel({ market, flows, absent, loading, range, retry, asOf }: { market: TradeMarket; flows?: PoolFlows; absent: boolean; loading: boolean; range: PoolRange; retry: () => void; asOf?: Stamp }) {
  return (
    <Panel title={`Fees · ${market.base}`} testid={`fees-${market.slug}`}>
      {loading ? (
        <Waiting label="Fees" />
      ) : absent ? (
        <Absent what="Fee history" />
      ) : !flows ? (
        <ReadFailed what="fee history" retry={retry} />
      ) : (
        <>
          <AsOf at={asOf} />
          <CoverageNote c={flows.coverage} />
          <Rows
            rows={[
              ['Size fee', <Partial on={!flows.coverage.complete}>{dollars(flows.totals.tradeFees)}</Partial>],
              ['Profit fee', <Partial on={!flows.coverage.complete}>{dollars(flows.totals.winFees)}</Partial>],
              ['Volume', <Partial on={!flows.coverage.complete}>{`${compact(flows.totals.volume)} · ${flows.totals.fills.toLocaleString('en-US')} fills`}</Partial>],
            ]}
          />
          <SimNote />
          <BarChart
            testid="fees-chart"
            label={`${market.base} fees over ${RANGE_WORDS[range]}`}
            bars={feeBars(mergeBuckets(flows.buckets))}
            keys={[
              { key: 'sizefee', label: 'Size fee' },
              { key: 'winfee', label: 'Profit fee' },
            ]}
            format={(v) => dollars(v, v < 10 ? 2 : 0)}
          />
        </>
      )}
    </Panel>
  )
}

/** Liquidations and bad debt per bucket, with totals for the range. */
export function LiquidationsPanel({ market, flows, absent, loading, range, retry, asOf }: { market: TradeMarket; flows?: PoolFlows; absent: boolean; loading: boolean; range: PoolRange; retry: () => void; asOf?: Stamp }) {
  const bars = flows ? liquidationBars(mergeBuckets(flows.buckets)) : []
  return (
    <Panel title={`Liquidations · ${market.base}`} testid={`liquidations-${market.slug}`}>
      {loading ? (
        <Waiting label="Liquidations" />
      ) : absent ? (
        <Absent what="Liquidation history" />
      ) : !flows ? (
        <ReadFailed what="liquidation history" retry={retry} />
      ) : (
        <>
          <AsOf at={asOf} />
          <CoverageNote c={flows.coverage} />
          <Rows
            rows={[
              ['Liquidations', <Partial on={!flows.coverage.complete}>{`${flows.totals.liquidations.toLocaleString('en-US')} · ${dollars(flows.totals.liquidatedValue, 0)} closed`}</Partial>],
              [
                'Bad debt',
                <Partial on={!flows.coverage.complete}>
                  <span className={flows.totals.badDebt > 0 ? 'down' : ''}>{dollars(flows.totals.badDebt)}</span>
                </Partial>,
              ],
              ['Paid to liquidators', <Partial on={!flows.coverage.complete}>{dollars(flows.totals.liquidatorRewards)}</Partial>],
            ]}
          />
          <BarChart
            testid="liquidations-chart"
            label={`${market.base} bad debt over ${RANGE_WORDS[range]}`}
            bars={bars}
            keys={[{ key: 'baddebt', label: 'Bad debt' }]}
            format={(v) => dollars(v, 2)}
            extra={(i) => (bars[i]?.count ? ` · ${bars[i].count} liquidation${bars[i].count === 1 ? '' : 's'}, ${dollars(bars[i].value, 0)} closed` : '')}
          />
        </>
      )}
    </Panel>
  )
}

function Trader({ a, sims, simulated }: { a?: string; sims: Set<string>; simulated?: boolean }) {
  if (!a) return <>—</>
  return (
    <>
      <ExplorerLink a={a} />
      {(simulated || isSim(sims, a)) && <em className="t-sim">simulated</em>}
    </>
  )
}

const timeAgo = (t: number, now = Date.now() / 1000) => {
  const s = Math.max(0, now - t)
  return s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172_800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`
}

/** Recent liquidations or closes, newest first, with simulated traders tagged. */
export function RecentTable({ title, rows, base, kind, testid, empty }: { title: string; rows: FlowRow[]; base: string; kind: 'liquidation' | 'close'; testid: string; empty: ReactNode }) {
  const sims = useSimWallets()
  return (
    <div className="h-table" data-testid={testid}>
      <h3 className="t-sub">{title}</h3>
      {!rows.length ? (
        <p className="p-none">{empty}</p>
      ) : (
        <div className="h-table-scroll">
          <table className="p-table">
            <thead>
              <tr>
                <th>When</th>
                <th>Trader</th>
                <th>Side</th>
                <th>Size</th>
                <th>Price</th>
                <th>{kind === 'liquidation' ? 'Bad debt' : 'Realised'}</th>
                <th>{kind === 'liquidation' ? 'Reward' : 'Fee'}</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 12).map((r, i) => (
                // One transaction can close several traders at once (a matched batch): the tx and time alone repeat.
                <tr key={`${r.tx ?? ''}-${r.t}-${r.trader ?? ''}-${i}`}>
                  <td>{r.tx ? <a href={explorerTestnetTx(r.tx)} target="_blank" rel="noreferrer">{timeAgo(r.t)}</a> : timeAgo(r.t)}</td>
                  <td>
                    <Trader a={r.trader} sims={sims} simulated={r.simulated} />
                  </td>
                  <td className={r.side === undefined ? '' : r.side > 0 ? 'up' : 'down'}>{r.side === undefined ? '—' : r.side > 0 ? 'Long' : 'Short'}</td>
                  <td>{r.size === undefined ? '—' : size(Math.abs(r.size), base, 4)}</td>
                  <td>{r.price === undefined ? '—' : money(r.price)}</td>
                  {kind === 'liquidation' ? (
                    <td className={r.badDebt ? 'down' : ''}>{r.badDebt === undefined ? '—' : dollars(r.badDebt)}</td>
                  ) : (
                    <td className={r.realisedPnl === undefined ? '' : r.realisedPnl >= 0 ? 'up' : 'down'}>{r.realisedPnl === undefined ? '—' : signedDollars(r.realisedPnl)}</td>
                  )}
                  <td>{kind === 'liquidation' ? (r.reward === undefined ? '—' : dollars(r.reward)) : r.fee === undefined ? '—' : dollars(r.fee)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

/** Recent liquidations and closes in one panel. */
export function RecentPanel({ market, flows, absent, loading, retry, asOf }: { market: TradeMarket; flows?: PoolFlows; absent: boolean; loading: boolean; retry: () => void; asOf?: Stamp }) {
  // `recent` is the latest rows whatever the range: keep the ones inside it.
  const inRange = (rows: FlowRow[]) => (flows?.from ? rows.filter((r) => r.t >= flows.from!) : rows)
  return (
    <Panel title={`Recent liquidations and closes · ${market.base}`} testid={`recent-${market.slug}`}>
      {loading ? (
        <Waiting label="Recent" />
      ) : absent ? (
        <Absent what="The list of liquidations and closes" />
      ) : !flows ? (
        <ReadFailed what="the list of liquidations and closes" retry={retry} />
      ) : (
        <>
          <AsOf at={asOf} />
          <CoverageNote c={flows.coverage} />
          <RecentTable title="Liquidations" rows={inRange(flows.recent.liquidations)} base={market.base} kind="liquidation" testid="recent-liquidations" empty="No recent liquidations in this range." />
          <RecentTable title="Closes" rows={inRange(flows.recent.closes)} base={market.base} kind="close" testid="recent-closes" empty="No recent closes in this range." />
          <p className="fine">The latest rows the indexer keeps, within the range above.</p>
        </>
      )}
    </Panel>
  )
}

/** The queue now: who waits, the resting order on RISEx, fills not yet settled, and how full each side's cap is. */
export function QueuePanel({ market, b }: { market: TradeMarket; b?: BookState }) {
  if (!b) return <Panel title="Queue now">{<Rows rows={[['Waiting', <Skel />]]} />}</Panel>
  const q = queueNow(b, market.base)
  const cap = (x?: number) => (x === undefined ? '—' : `${(x * 100).toFixed(0)}% used`)
  return (
    <Panel title={`Queue now · ${market.base}`} testid={`queue-${market.slug}`}>
      <Rows
        rows={[
          ['Waiting', q.waiting],
          ['Resting order on RISEx', q.resting],
          ['Filled, not yet settled', q.unsettled > 0 ? size(q.unsettled, market.base, 4) : 'None'],
          ['Long cap', `${size(b.longOI, market.base)} of ${size(b.maxLongOI, market.base, 2)} · ${cap(q.longCap)}`],
          ['Short cap', `${size(b.shortOI, market.base)} of ${size(b.maxShortOI, market.base, 2)} · ${cap(q.shortCap)}`],
          ['New positions', b.opensPaused ? <span className="down">Paused</span> : 'Open'],
        ]}
      />
      <p className="labs-note">Orders the book cannot match against waiting traders queue here, and the book rests an order on RISEx for them.</p>
    </Panel>
  )
}
