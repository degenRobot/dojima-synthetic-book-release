/**
 * Charts for the Liquidity page: several lines over time on one axis (exposure), and stacked bars per time bucket
 * (fees, liquidations). Both draw in SVG at the box's width, read out the value under the pointer, and share the
 * page's colour tokens through classes (`.h-s-<key>`), so light and dark follow the theme.
 */
import { useState, type ReactNode } from 'react'
import { useSize } from '../market/useSize'
import { ticks } from './poolView'

export type Series = { key: string; label: string; points: { t: number; v: number }[]; dashed?: boolean; /** How the legend reads a value, when it differs from the axis (shorts drawn below zero read as a size). */ readout?: (v: number) => string }

const dateLabel = (t: number, span: number) =>
  new Date(t * 1000).toLocaleString(undefined, span > 2 * 86400 ? { month: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit' })
const when = (t: number) => new Date(t * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

function Legend({ items }: { items: { key: string; label: string; value?: string; dashed?: boolean }[] }) {
  return (
    <div className="h-legend">
      {items.map((s) => (
        <span key={s.key} className={`h-legend-item h-s-${s.key}`}>
          <i className={s.dashed ? 'dashed' : ''} aria-hidden="true" />
          {s.label}
          {s.value !== undefined && <strong>{s.value}</strong>}
        </span>
      ))}
    </div>
  )
}

/** Lines over time on a shared axis with a zero line, a legend that reads out the values under the pointer. */
export function SeriesChart({ series, format, height = 200, testid, label }: { series: Series[]; format: (v: number) => string; height?: number; testid?: string; label: string }) {
  const [box, dims] = useSize<HTMLDivElement>()
  const [hoverT, setHoverT] = useState<number>()
  const all = series.flatMap((s) => s.points)
  if (!all.length) return null
  const AXIS = 60,
    PAD = 8,
    TIME = 18
  const w = Math.max(0, dims.width - AXIS)
  const ts = all.map((p) => p.t)
  const t0 = Math.min(...ts),
    t1 = Math.max(...ts)
  let lo = Math.min(0, ...all.map((p) => p.v)),
    hi = Math.max(0, ...all.map((p) => p.v))
  const pad = (hi - lo || 1) * 0.08
  lo -= pad
  hi += pad
  const x = (t: number) => PAD + (t1 > t0 ? ((t - t0) / (t1 - t0)) * (w - 2 * PAD) : (w - 2 * PAD) / 2)
  const y = (v: number) => PAD + ((hi - v) / (hi - lo)) * (height - TIME - 2 * PAD)
  const at = (s: Series, t: number | undefined) => {
    if (!s.points.length) return undefined
    if (t === undefined) return s.points[s.points.length - 1]
    let best = s.points[0]
    for (const p of s.points) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p
    return best
  }
  const readT = hoverT ?? t1
  return (
    <div
      ref={box}
      className="h-chart"
      data-testid={testid}
      onPointerMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        setHoverT(t0 + ((e.clientX - r.left - PAD) / Math.max(1, w - 2 * PAD)) * (t1 - t0))
      }}
      onPointerLeave={() => setHoverT(undefined)}
    >
      <Legend items={series.map((s) => ({ key: s.key, label: s.label, dashed: s.dashed, value: at(s, hoverT) ? (s.readout ?? format)(at(s, hoverT)!.v) : undefined }))} />
      <span className="fine h-chart-when">{when(readT)}</span>
      {dims.width > 0 && (
        <svg width={dims.width} height={height} role="img" aria-label={label}>
          {ticks(lo, hi).map((v) => (
            <g key={v}>
              <line className={v === 0 ? 'chart-zero' : 'chart-grid'} x1={0} x2={w} y1={y(v)} y2={y(v)} />
              <text className="chart-tick" x={w + 6} y={y(v) + 4}>
                {format(v)}
              </text>
            </g>
          ))}
          {series.map((s) =>
            s.points.length ? (
              <path
                key={s.key}
                className={`h-line h-s-${s.key}${s.dashed ? ' dashed' : ''}`}
                d={s.points.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ')}
                fill="none"
              />
            ) : null,
          )}
          {hoverT !== undefined && <line className="h-cursor" x1={x(readT)} x2={x(readT)} y1={PAD} y2={height - TIME} />}
          <text className="chart-tick" x={PAD} y={height - 3}>
            {dateLabel(t0, t1 - t0)}
          </text>
          <text className="chart-tick" x={w - PAD} y={height - 3} textAnchor="end">
            {dateLabel(t1, t1 - t0)}
          </text>
        </svg>
      )}
    </div>
  )
}

/** Stacked bars per time bucket. `parts` follow `keys`; the readout shows the hovered bucket (or the latest). */
export function BarChart({
  bars,
  keys,
  format,
  height = 160,
  testid,
  label,
  extra,
}: {
  bars: { t: number; parts: number[]; total: number }[]
  keys: { key: string; label: string }[]
  format: (v: number) => string
  height?: number
  testid?: string
  label: string
  extra?: (i: number) => ReactNode
}) {
  const [box, dims] = useSize<HTMLDivElement>()
  const [hover, setHover] = useState<number>()
  if (!bars.length) return null
  const AXIS = 60,
    PAD = 6,
    TIME = 18
  const w = Math.max(0, dims.width - AXIS)
  const hi = Math.max(...bars.map((b) => b.total), 0) * 1.1 || 1
  const slot = (w - 2 * PAD) / bars.length
  const bw = Math.max(1, Math.min(18, slot * 0.7))
  const y = (v: number) => PAD + ((hi - v) / hi) * (height - TIME - 2 * PAD)
  const i = hover ?? bars.length - 1
  const t0 = bars[0].t,
    t1 = bars[bars.length - 1].t
  return (
    <div
      ref={box}
      className="h-chart"
      data-testid={testid}
      onPointerMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        setHover(Math.max(0, Math.min(bars.length - 1, Math.floor((e.clientX - r.left - PAD) / Math.max(1, slot)))))
      }}
      onPointerLeave={() => setHover(undefined)}
    >
      <Legend items={keys.map((k, j) => ({ key: k.key, label: k.label, value: format(bars[i].parts[j] ?? 0) }))} />
      <span className="fine h-chart-when">
        {when(bars[i].t)}
        {extra?.(i)}
      </span>
      {dims.width > 0 && (
        <svg width={dims.width} height={height} role="img" aria-label={label}>
          {ticks(0, hi, 3).map((v) => (
            <g key={v}>
              <line className={v === 0 ? 'chart-zero' : 'chart-grid'} x1={0} x2={w} y1={y(v)} y2={y(v)} />
              <text className="chart-tick" x={w + 6} y={y(v) + 4}>
                {format(v)}
              </text>
            </g>
          ))}
          {bars.map((b, j) => {
            let base = 0
            const cx = PAD + slot * j + (slot - bw) / 2
            return (
              <g key={b.t} className={j === hover ? 'h-bar-hover' : undefined}>
                {b.parts.map((v, k) => {
                  if (!(v > 0)) return null
                  const top = y(base + v),
                    bottom = y(base)
                  base += v
                  return <rect key={k} className={`h-bar h-s-${keys[k].key}`} x={cx} y={top} width={bw} height={Math.max(0.5, bottom - top)} rx={1} />
                })}
              </g>
            )
          })}
          <text className="chart-tick" x={PAD} y={height - 3}>
            {dateLabel(t0, t1 - t0)}
          </text>
          <text className="chart-tick" x={w - PAD} y={height - 3} textAnchor="end">
            {dateLabel(t1, t1 - t0)}
          </text>
        </svg>
      )}
    </div>
  )
}
