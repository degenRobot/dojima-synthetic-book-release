import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  INTERVALS,
  applyTrade,
  candlePath,
  niceTicks,
  parseCandles,
  stepDecimals,
  type Candle,
} from '@dojima/risex'
import { useFeedStatus, useTradeStream } from './live'
import { useSize } from './useSize'
import { useVenueSource } from './venueSource'

import { fillGaps, lastTradeNote, tradedShare, type ChartCandle } from './chartData'

export type ChartLine = { price: number; label: string; tone: 'mark' | 'entry' | 'resting' | 'liq' }

const AXIS_W = 72,
  TIME_H = 22,
  PAD_RIGHT = 12

function timeLabel(seconds: number, intervalSeconds: number) {
  const d = new Date(seconds * 1000)
  if (intervalSeconds >= 86400) return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  if (intervalSeconds >= 3600 || (d.getHours() === 0 && d.getMinutes() === 0))
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

export function PriceChart({
  marketId,
  symbol,
  stepPrice,
  lines = [],
  defaultInterval = '15m',
  sparse = false,
}: {
  marketId: number
  symbol: string
  stepPrice?: string
  lines?: ChartLine[]
  defaultInterval?: string
  /** Thin market (testnet): draw intervals without trades as flat candles and run the axis on to now. */
  sparse?: boolean
}) {
  const source = useVenueSource()
  const [intervalKey, setIntervalKey] = useState(defaultInterval)
  const interval = INTERVALS.find((i) => i.key === intervalKey) ?? INTERVALS[2]
  const feedStatus = useFeedStatus()
  const key = ['risex', source.network, 'candles', marketId, interval.key]
  const history = useQuery({
    queryKey: key,
    queryFn: async () => {
      const response = await fetch(source.api + candlePath(marketId, interval, Date.now() / 1000))
      if (!response.ok) throw new Error('Market history unavailable')
      return parseCandles(await response.json())
    },
    // Live trades keep the forming candle current; REST re-reads reconcile with the venue's own bars. Without the
    // feed (refused from some origins) the REST read is the only source, so it runs more often.
    refetchInterval: feedStatus === 'open' ? 60_000 : 20_000,
    retry: 1,
  })
  const cache = useQueryClient()
  useTradeStream(marketId, (trade) =>
    cache.setQueryData<Candle[]>(key, (old) => (old ? applyTrade(old, trade, interval.seconds) : old)),
  )
  const [now, setNow] = useState(() => Date.now() / 1000)
  useEffect(() => {
    if (!sparse) return
    const id = window.setInterval(() => setNow(Date.now() / 1000), 30_000)
    return () => window.clearInterval(id)
  }, [sparse])
  const candles: ChartCandle[] = useMemo(
    () => (sparse ? fillGaps(history.data ?? [], interval.seconds, now) : (history.data ?? [])),
    [sparse, history.data, interval.seconds, now],
  )
  const traded = sparse ? tradedShare(candles) : 1
  const [box, size] = useSize<HTMLDivElement>()
  const [spacing, setSpacing] = useState(9)
  const [offset, setOffset] = useState(0)
  const [hover, setHover] = useState<number>()
  const drag = useRef<{ x: number; offset: number }>()
  useEffect(() => {
    setOffset(0)
    setHover(undefined)
  }, [marketId, interval.key])
  // Zoom on ctrl/⌘ + scroll (and trackpad pinch, which arrives as a ctrl wheel), or on a plain scroll once the chart
  // has been clicked. A plain scroll otherwise moves the page: the chart fills most of a laptop screen and used to trap
  // the wheel. The listener is non-passive so a zoom does not also scroll the page.
  const armed = useRef(false)
  const [zoomHint, setZoomHint] = useState(false)
  useEffect(() => {
    const el = box.current
    if (!el) return
    let hintTimer: number | undefined
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey || armed.current)) {
        setZoomHint(true)
        window.clearTimeout(hintTimer)
        hintTimer = window.setTimeout(() => setZoomHint(false), 1_500)
        return
      }
      e.preventDefault()
      setSpacing((s) => Math.min(28, Math.max(3, s * (e.deltaY > 0 ? 0.9 : 1.1))))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      window.clearTimeout(hintTimer)
    }
  }, [box])

  const decimals = stepDecimals(stepPrice ?? '0.01')
  const price = (v: number) =>
    v.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
  const { width, height } = size
  const plotW = Math.max(0, width - AXIS_W)
  const volH = Math.max(0, (height - TIME_H) * 0.18)
  const priceH = Math.max(0, height - TIME_H - volH - 8)
  const count = Math.max(1, Math.floor((plotW - PAD_RIGHT) / spacing))
  const maxOffset = Math.max(0, candles.length - 10)
  const end = candles.length - Math.min(offset, maxOffset)
  const visible = candles.slice(Math.max(0, end - count), end)
  const x = (i: number) => plotW - PAD_RIGHT - (visible.length - 1 - i) * spacing - spacing / 2
  let lo = Math.min(...visible.map((c) => c.low)),
    hi = Math.max(...visible.map((c) => c.high))
  // Overlay lines widen the range only when they sit near the visible prices.
  for (const l of lines)
    if (l.price > lo - (hi - lo) * 0.25 && l.price < hi + (hi - lo) * 0.25) {
      lo = Math.min(lo, l.price)
      hi = Math.max(hi, l.price)
    }
  const pad = (hi - lo || hi * 0.001) * 0.08
  lo -= pad
  hi += pad
  const y = (p: number) => 6 + ((hi - p) / (hi - lo)) * (priceH - 12)
  const maxVol = Math.max(...visible.map((c) => c.volume), 0) || 1
  const bodyW = Math.max(1, Math.min(spacing * 0.68, spacing - 1))
  const ticks = visible.length ? niceTicks(lo, hi, Math.max(3, Math.round(priceH / 60))) : []
  // Hourly labels carry the date and time ("Nov 12, 09:00 AM" in some locales), so they need more room.
  const timeEvery = Math.max(1, Math.ceil((interval.seconds >= 3600 && interval.seconds < 86400 ? 140 : 96) / spacing))
  const shown = hover !== undefined ? visible[hover] : visible.at(-1)
  const previous = hover !== undefined ? visible[hover - 1] : visible.at(-2)
  const change = shown && previous ? (shown.close - previous.close) / previous.close : undefined
  const last = offset === 0 ? candles.at(-1) : undefined
  // RISEx can return a bar with no volume for an interval nobody traded in: that is not a trade.
  const lastTraded = offset === 0 ? [...candles].reverse().find((c) => !c.filled && c.volume > 0) : undefined
  const mark = lines.find((l) => l.tone === 'mark')?.price
  const tradeNote = sparse && offset === 0 && candles.length > 0 ? lastTradeNote(lastTraded, mark, now, decimals) : undefined
  const stale = !sparse && last ? Date.now() / 1000 - last.time > interval.seconds * 3 + 60 : false

  function indexAt(clientX: number) {
    const rect = box.current?.getBoundingClientRect()
    if (!rect || !visible.length) return undefined
    const i = Math.round(
      visible.length - 1 - (plotW - PAD_RIGHT - spacing / 2 - (clientX - rect.left)) / spacing,
    )
    return i >= 0 && i < visible.length ? i : undefined
  }

  return (
    <section className="surface chart-panel" aria-label="Market price chart">
      <div className="chart-header">
        <div className="chart-title">
          <h2>{symbol}</h2>
          <span className="chart-source" title="Candles are trades on RISEx's order book; the Mark line is the price the books use">
            RISEx trades
          </span>
          {shown && (
            <dl className="ohlc">
              <dt>O</dt>
              <dd>{price(shown.open)}</dd>
              <dt>H</dt>
              <dd>{price(shown.high)}</dd>
              <dt>L</dt>
              <dd>{price(shown.low)}</dd>
              <dt>C</dt>
              <dd className={shown.close >= shown.open ? 'up' : 'down'}>{price(shown.close)}</dd>
              {change !== undefined && (
                <dd className={change >= 0 ? 'up' : 'down'}>
                  {change >= 0 ? '+' : ''}
                  {(change * 100).toFixed(2)}%
                </dd>
              )}
              <dt>Vol</dt>
              <dd>{shown.volume.toLocaleString(undefined, { maximumFractionDigits: 3 })}</dd>
            </dl>
          )}
        </div>
        <div className="chart-tools" role="group" aria-label="Candle interval">
          {INTERVALS.map((i) => (
            <button
              key={i.key}
              type="button"
              aria-pressed={i.key === interval.key}
              onClick={() => setIntervalKey(i.key)}
            >
              {i.key}
            </button>
          ))}
        </div>
      </div>
      <div
        ref={box}
        className="chart-canvas"
        onPointerDown={(e) => {
          armed.current = true
          setZoomHint(false)
          drag.current = { x: e.clientX, offset }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          if (drag.current) {
            const moved = Math.round((e.clientX - drag.current.x) / spacing)
            setOffset(Math.min(maxOffset, Math.max(0, drag.current.offset + moved)))
          }
          setHover(indexAt(e.clientX))
        }}
        onPointerUp={() => (drag.current = undefined)}
        onPointerLeave={() => {
          armed.current = false
          drag.current = undefined
          setHover(undefined)
        }}
        onDoubleClick={() => {
          setOffset(0)
          setSpacing(9)
        }}
      >
        {zoomHint && (
          <p className="chart-zoom-hint" role="status">
            ⌘/ctrl + scroll to zoom, or click the chart first
          </p>
        )}
        {history.isLoading ? (
          <p className="chart-empty">Loading {interval.key} candles…</p>
        ) : history.isError || !visible.length ? (
          <p className="chart-empty" role="status">
            Market history is unavailable. Prices above may still update.
          </p>
        ) : (
          width > 0 && (
            <svg
              width={width}
              height={height}
              role="img"
              aria-label={`RISEx ${symbol} ${interval.key} candles, ${visible.length} shown, last close ${price(candles.at(-1)!.close)}`}
            >
              {ticks.map((t) => (
                <g key={t}>
                  <line className="chart-grid" x1={0} x2={plotW} y1={y(t)} y2={y(t)} />
                  <text className="chart-tick" x={plotW + 8} y={y(t) + 4}>
                    {price(t)}
                  </text>
                </g>
              ))}
              {visible.map((c, i) =>
                i % timeEvery === (visible.length - 1) % timeEvery ? (
                  <g key={c.time}>
                    <line className="chart-grid faint" x1={x(i)} x2={x(i)} y1={0} y2={height - TIME_H} />
                    <text className="chart-tick" x={x(i)} y={height - 6} textAnchor="middle">
                      {timeLabel(c.time, interval.seconds)}
                    </text>
                  </g>
                ) : null,
              )}
              {visible.map((c, i) => {
                const tone = c.filled ? 'flat' : c.close >= c.open ? 'up' : 'down'
                const top = y(Math.max(c.open, c.close)),
                  bottom = y(Math.min(c.open, c.close))
                const vh = (c.volume / maxVol) * (volH - 2)
                return (
                  <g key={c.time} className={`candle ${tone}`}>
                    <rect
                      className="vol"
                      x={x(i) - bodyW / 2}
                      width={bodyW}
                      y={height - TIME_H - vh}
                      height={vh}
                    />
                    <line x1={x(i)} x2={x(i)} y1={y(c.high)} y2={y(c.low)} />
                    <rect x={x(i) - bodyW / 2} width={bodyW} y={top} height={Math.max(1, bottom - top)} />
                  </g>
                )
              })}
              {lines
                .filter((l) => l.price >= lo && l.price <= hi)
                .map((l) => (
                  <g key={l.tone + l.label} className={`chart-mark ${l.tone}`}>
                    <line x1={0} x2={plotW} y1={y(l.price)} y2={y(l.price)} />
                    <text x={8} y={y(l.price) - 5}>
                      {l.label} {price(l.price)}
                    </text>
                  </g>
                ))}
              {last && (
                <g className={`chart-last ${last.close >= last.open ? 'up' : 'down'}`}>
                  <line x1={0} x2={plotW} y1={y(last.close)} y2={y(last.close)} />
                  <rect x={plotW + 2} y={y(last.close) - 10} width={AXIS_W - 4} height={20} rx={3} />
                  <text x={plotW + 8} y={y(last.close) + 4}>
                    {price(last.close)}
                  </text>
                </g>
              )}
              {hover !== undefined && visible[hover] && (
                <g className="chart-cross">
                  <line x1={x(hover)} x2={x(hover)} y1={0} y2={height - TIME_H} />
                </g>
              )}
            </svg>
          )
        )}
      </div>
      <p className="chart-foot">
        <span>
          <span className={`live-dot ${feedStatus}`} aria-hidden="true" />
          {feedStatus === 'open' ? 'Live' : source.network === 'testnet' ? 'Polling every 20 s' : 'Reconnecting'} · RISEx{' '}
          {interval.key} candles · drag to pan, ⌘/ctrl + scroll (or click, then scroll) to zoom, double-click to reset
        </span>
        {stale && <span role="status">Latest candle is stale</span>}
        {tradeNote ? (
          <span role="status" data-testid="chart-sparse">
            {tradeNote}
          </span>
        ) : (
          sparse &&
          traded < 0.5 &&
          candles.length > 0 && (
            <span role="status" data-testid="chart-sparse">
              {lastTraded ? `Thin market: flat bars had no trades · last trade ${timeLabel(lastTraded.time, 60)}` : `Thin market: no trades in the bars shown`}
            </span>
          )
        )}
        {offset > 0 && (
          <button type="button" className="link" onClick={() => setOffset(0)}>
            Back to latest
          </button>
        )}
      </p>
    </section>
  )
}
