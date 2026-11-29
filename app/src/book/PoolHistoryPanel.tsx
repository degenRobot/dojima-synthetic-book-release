import { useState } from 'react'
import type { BookSpec, TradeMarket } from '../config/tradeMarkets'
import { useSize } from '../market/useSize'
import { useBook } from './book'
import { POOL_RANGES, usePoolHistory, type PoolNow, type PoolRange } from './poolHistory'
import { Panel, Rows, Skel } from '../kit/ui'
import { decimalsFor, exposureOf, poolSeries, seriesChange, ticks, type PoolMetric } from './poolView'
import { asOfTime, stampOf } from '../kit/backendCache'
import { SimNote, Waiting, stampWords } from './HousePanels'

const dollars = (n: number | undefined, frac = 2) => (n === undefined || !Number.isFinite(n) ? '—' : `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: frac, maximumFractionDigits: frac })}`)
const signedDollars = (n: number | undefined) => (n === undefined ? '—' : `${n >= 0 ? '+' : '−'}${dollars(Math.abs(n))}`)
const size = (n: number, base: string) => `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 3 })} ${base}`
const dateLabel = (t: number, span: number) =>
  new Date(t * 1000).toLocaleString(undefined, span > 2 * 86400 ? { month: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit' })

/** 1D · 7D · 30D · All. */
export function RangeScope({ range, onRange }: { range: PoolRange; onRange: (r: PoolRange) => void }) {
  return (
    <div className="p-scope" role="radiogroup" aria-label="Range">
      {POOL_RANGES.map((r) => (
        <button key={r} type="button" role="radio" aria-checked={range === r} className={range === r ? 'active' : ''} onClick={() => onRange(r)}>
          {r === 'all' ? 'All' : r.toUpperCase()}
        </button>
      ))}
    </div>
  )
}

/** A line over time with an area under it, its own axis, and the value under the pointer. */
function LineChart({ line, format, testid }: { line: { t: number; v: number }[]; format: (v: number) => string; testid?: string }) {
  const [box, dims] = useSize<HTMLDivElement>()
  const [hover, setHover] = useState<number>()
  const AXIS = 64,
    PAD = 8,
    TIME = 20
  const w = Math.max(0, dims.width - AXIS)
  const h = 220
  const vs = line.map((p) => p.v)
  let lo = Math.min(...vs),
    hi = Math.max(...vs)
  const pad = (hi - lo || Math.abs(hi) * 0.002 || 1) * 0.1
  lo -= pad
  hi += pad
  const t0 = line[0].t,
    t1 = line[line.length - 1].t
  const x = (t: number) => PAD + (t1 > t0 ? ((t - t0) / (t1 - t0)) * (w - 2 * PAD) : (w - 2 * PAD) / 2)
  const y = (v: number) => PAD + ((hi - v) / (hi - lo)) * (h - TIME - 2 * PAD)
  const path = line.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ')
  const area = `${path} L${x(t1).toFixed(1)},${h - TIME} L${x(t0).toFixed(1)},${h - TIME} Z`
  const shown = hover !== undefined ? line[hover] : line[line.length - 1]
  const up = line[line.length - 1].v >= line[0].v
  return (
    <div
      ref={box}
      className="t-pool-chart"
      data-testid={testid}
      onPointerMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        const t = t0 + ((e.clientX - r.left - PAD) / Math.max(1, w - 2 * PAD)) * (t1 - t0)
        let best = 0
        for (let i = 1; i < line.length; i++) if (Math.abs(line[i].t - t) < Math.abs(line[best].t - t)) best = i
        setHover(best)
      }}
      onPointerLeave={() => setHover(undefined)}
    >
      <div className="t-pool-readout">
        <strong>{format(shown.v)}</strong> <span className="fine">{new Date(shown.t * 1000).toLocaleString()}</span>
      </div>
      {dims.width > 0 && (
        <svg width={dims.width} height={h} role="img" aria-label={`From ${format(line[0].v)} to ${format(line[line.length - 1].v)}`}>
          {ticks(lo, hi).map((v) => (
            <g key={v}>
              <line className="chart-grid" x1={0} x2={w} y1={y(v)} y2={y(v)} />
              <text className="chart-tick" x={w + 8} y={y(v) + 4}>
                {format(v)}
              </text>
            </g>
          ))}
          <path d={area} className={`t-pool-area ${up ? 'up' : 'down'}`} />
          <path d={path} className={`t-pool-line ${up ? 'up' : 'down'}`} fill="none" />
          <text className="chart-tick" x={PAD} y={h - 4}>
            {dateLabel(t0, t1 - t0)}
          </text>
          <text className="chart-tick" x={w - PAD} y={h - 4} textAnchor="end">
            {dateLabel(t1, t1 - t0)}
          </text>
          {hover !== undefined && <circle className="t-pool-dot" cx={x(line[hover].t)} cy={y(line[hover].v)} r={4} />}
        </svg>
      )}
    </div>
  )
}

/** Long, short and net in the asset and in dollars; the book's RISEx position; the pool's open P&L. */
function ExposureTable({ now, base, live }: { now: PoolNow; base: string; live: boolean }) {
  const e = exposureOf(now)
  return (
    <div className="t-exposure" data-testid="pool-exposure">
      <table className="p-table">
        <thead>
          <tr>
            <th>Traders</th>
            <th>{base}</th>
            <th>Value</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Long open interest</td>
            <td>{size(e.long.size, base)}</td>
            <td>{dollars(e.long.value, 0)}</td>
          </tr>
          <tr>
            <td>Short open interest</td>
            <td>{size(e.short.size, base)}</td>
            <td>{dollars(e.short.value, 0)}</td>
          </tr>
          <tr className="t-exposure-net">
            <td>Net ({e.net.size >= 0 ? 'long' : 'short'})</td>
            <td>{size(e.net.size, base)}</td>
            <td>{dollars(e.net.value, 0)}</td>
          </tr>
        </tbody>
      </table>
      <Rows
        rows={[
          ['Book’s position on RISEx', `${size(e.venue, base)}${Math.abs(e.gap) > 1e-6 ? ` (${size(e.gap, base)} out of step)` : ''}`],
          ['Traders’ open P&L', e.tradersPnl === undefined ? (live ? '—' : 'With the history') : signedDollars(e.tradersPnl)],
        ]}
      />
      <p className="labs-note">
        The book hedges the traders’ net on RISEx, so its RISEx position mirrors them and the pool itself holds no position. Traders’ open P&L is offset by that
        position; the pool’s result shows in the share price: fees in, bad debt and hedging costs out.
      </p>
    </div>
  )
}

/**
 * The pool's history and the house's exposure, under the pool panel. Reads `/book/pool/history` from the labs
 * indexer; until that route is deployed the chart is hidden with a short note, and the exposure comes from the book
 * read on chain.
 */
export function PoolHistoryPanel({
  market,
  book,
  range: rangeProp,
  exposure = true,
  right,
}: {
  market: TradeMarket
  book: BookSpec
  /** Set by the page when one range drives every chart; the panel then shows no range control of its own. */
  range?: PoolRange
  exposure?: boolean
  right?: React.ReactNode
}) {
  const [ownRange, setRange] = useState<PoolRange>('7d')
  const range = rangeProp ?? ownRange
  // Share price first: pool value jumps with every LP deposit, which reads as performance it is not.
  const [metric, setMetric] = useState<PoolMetric>('sharePrice')
  const q = usePoolHistory(market.base, range)
  const b = useBook(book.address).data
  const history = q.data?.status === 'ok' ? q.data.history : undefined
  const stamp = stampOf(q.data)
  const line = history ? poolSeries(history.points, metric) : []
  const change = seriesChange(line)
  // The latest exposure: the indexer's `now`, else the book read on chain (no open P&L there).
  const now: PoolNow | undefined =
    history?.now ?? (b ? { t: Date.now() / 1000, longOI: b.longOI, shortOI: b.shortOI, netSize: b.netSize, venueSize: b.venueSize, unsettled: b.queueSide * b.unsettled, mark: b.mark } : undefined)
  // Decimals from the data: a $100 pool moving a few tenths of a cent still shows the move and distinct ticks, and
  // the share price shows a 0.1% move.
  const digits = decimalsFor(
    line.map((p) => p.v),
    metric === 'sharePrice' ? { min: 4, resolution: 0.001 } : { resolution: 0.001 },
  )
  const fmt = (v: number) => dollars(v, digits)
  return (
    <Panel title={`Pool history · ${market.base}`} testid={`pool-history-${market.slug}`} right={right}>
      <div className="t-pool-tools">
        <div className="p-scope" role="radiogroup" aria-label="Show">
          {(
            [
              ['sharePrice', 'Share price'],
              ['poolValue', 'Pool value'],
            ] as const
          ).map(([k, l]) => (
            <button key={k} type="button" role="radio" aria-checked={metric === k} className={metric === k ? 'active' : ''} onClick={() => setMetric(k)}>
              {l}
            </button>
          ))}
        </div>
        {rangeProp === undefined && <RangeScope range={range} onRange={setRange} />}
      </div>
      {q.isLoading ? (
        <Waiting label="History" />
      ) : q.data?.status === 'absent' ? (
        <p className="p-none" data-testid="pool-history-absent">
          Historical pool charts require the optional indexer (<code>VITE_BOOK_API</code>).{exposure ? ' Live on-chain exposure is shown below.' : ''}
        </p>
      ) : !history ? (
        <div className="notice notice-bad" role="status" data-testid="pool-history-down">
          Stats service not answering, so the pool’s history cannot show. Retrying.{' '}
          <button type="button" className="p-btn-sm" onClick={() => void q.refetch()}>
            Retry now
          </button>
        </div>
      ) : line.length < 2 ? (
        <p className="p-none">Not enough history in this range yet. Points are recorded every 5 minutes.</p>
      ) : (
        <>
          {stamp ? (
            <p className="fine t-pool-stale" role="status" data-testid="pool-history-stale">
              As of {asOfTime(stamp.at)}: {stampWords(stamp)}
            </p>
          ) : null}
          <LineChart line={line} format={fmt} testid="pool-history-chart" />
          <p className="labs-note">
            {change ? (
              <span className={change.abs >= 0 ? 'up' : 'down'}>
                {change.abs >= 0 ? '+' : '−'}
                {dollars(Math.abs(change.abs), digits)}
                {metric === 'sharePrice' && change.pct !== undefined ? ` (${change.pct >= 0 ? '+' : '−'}${Math.abs(change.pct * 100).toFixed(Math.abs(change.pct) < 0.001 ? 4 : 2)}%)` : ''}
              </span>
            ) : null}{' '}
            over {range === 'all' ? 'all recorded history' : `the last ${range === '1d' ? 'day' : range === '7d' ? '7 days' : '30 days'}`}.{' '}
            {metric === 'poolValue'
              ? 'Pool value moves with liquidity added and removed as well as with the book’s results.'
              : 'Share price is the pool’s performance free of deposits and withdrawals: what one share is worth.'}
          </p>
          <SimNote />
        </>
      )}
      {exposure && (
        <>
          <h3 className="t-sub">Exposure now</h3>
          {now ? <ExposureTable now={now} base={market.base} live={!!history?.now} /> : <Rows rows={[['Exposure', <Skel />]]} />}
        </>
      )}
    </Panel>
  )
}
