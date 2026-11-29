/**
 * Hand-drawn SVG kit for explainer figures, from the Dojima design system.
 *
 * A `Plate` holds two drawings of one idea: `wide` (viewBox 940 across) and `narrow` (300 across, reflowed for
 * phones). A container query on the plate swaps them, so figure text never shrinks below about 11px on screen: the
 * narrow drawing is laid out for 300 units and its text is 13 units or more.
 *
 * Every part takes `d`, its delay in ms. When the plate first scrolls into view it gets `is-in`: zones fade, boxes
 * rise, lines draw (stroke-dashoffset on a pathLength of 1), arrowheads and labels follow, and the key path pulses
 * once. Replay remounts the drawing, which restarts the animations. The hidden start state exists only under
 * `prefers-reduced-motion: no-preference` and outside `.xp-drawn` (see explainer.css), so reduced motion, no JS and
 * a drawn page all show the figure fully drawn. Colours, radii and fonts come from theme.css tokens.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { RISEX_PATHS, RISEX_VIEWBOX } from '../brand/partners'

export type Pt = [number, number]
type Anchor = 'start' | 'middle' | 'end'

/** Joins class names, skipping falsy ones. */
export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ')

const r1 = (n: number) => Math.round(n * 10) / 10
/** A delay for the reveal, as the `--d` custom property. */
export const sd = (ms = 0) => ({ '--d': `${ms}ms` }) as CSSProperties

/** A polyline as a path with rounded corners of radius `r`. */
export function rpath(pts: Pt[], r = 10): string {
  let d = `M${r1(pts[0][0])},${r1(pts[0][1])}`
  for (let i = 1; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i - 1]
    const [x1, y1] = pts[i]
    const [x2, y2] = pts[i + 1]
    const l1 = Math.hypot(x1 - x0, y1 - y0) || 1
    const l2 = Math.hypot(x2 - x1, y2 - y1) || 1
    const rr = Math.min(r, l1 / 2, l2 / 2)
    d += `L${r1(x1 - ((x1 - x0) / l1) * rr)},${r1(y1 - ((y1 - y0) / l1) * rr)}Q${x1},${y1} ${r1(x1 + ((x2 - x1) / l2) * rr)},${r1(y1 + ((y2 - y1) / l2) * rr)}`
  }
  const [xn, yn] = pts[pts.length - 1]
  return `${d}L${r1(xn)},${r1(yn)}`
}
const unit = (pts: Pt[]): Pt => {
  const [x0, y0] = pts[pts.length - 2]
  const [x1, y1] = pts[pts.length - 1]
  const l = Math.hypot(x1 - x0, y1 - y0) || 1
  return [(x1 - x0) / l, (y1 - y0) / l]
}
function headPath(pts: Pt[], s = 6.5) {
  const [x1, y1] = pts[pts.length - 1]
  const [ux, uy] = unit(pts)
  const bx = x1 - ux * s * 1.35
  const by = y1 - uy * s * 1.35
  return `M${r1(bx + uy * s * 0.7)},${r1(by - ux * s * 0.7)}L${x1},${y1}L${r1(bx - uy * s * 0.7)},${r1(by + ux * s * 0.7)}Z`
}

/** Plain SVG text. `cls` picks the type style in explainer.css (b-t, b-s, lbl, cap, ttl, hd, statv). */
export function T({ x, y, cls, a = 'start', children }: { x: number; y: number; cls?: string; a?: Anchor; children: ReactNode }) {
  return (
    <text x={x} y={y} className={cls} textAnchor={a}>
      {children}
    </text>
  )
}

/** The RISEx wordmark inside a figure, `h` tall, its caps centred on `y`, placed from `x` by `a` like text. */
export function RisexMark({ x, y, h = 13, a = 'middle' }: { x: number; y: number; h?: number; a?: Anchor }) {
  const w = (h * 762) / 182
  const x0 = a === 'start' ? x : a === 'end' ? x - w : x - w / 2
  return (
    <svg className="rx" x={r1(x0)} y={r1(y - h / 2)} width={r1(w)} height={h} viewBox={RISEX_VIEWBOX} aria-hidden="true">
      {RISEX_PATHS.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}

/** Anything that fades in at `d`. */
export function Fd({ d, children }: { d?: number; children: ReactNode }) {
  return (
    <g className="fd" style={sd(d)}>
      {children}
    </g>
  )
}

/** A dashed area with a title and an optional letter tag. `logo` draws the RISEx wordmark as the title. `cls`: hot, after. */
export function Zone({ x, y, w, h, t, tag, logo, cls, d }: { x: number; y: number; w: number; h: number; t?: string; tag?: string; logo?: boolean; cls?: string; d?: number }) {
  return (
    <g className={cx('z', cls)} style={sd(d)}>
      <rect className="z-r" x={x} y={y} width={w} height={h} rx={18} />
      {tag ? (
        <>
          <circle className="z-tag" cx={x + 24} cy={y + 24} r={11} />
          <text className="z-tagt" x={x + 24} y={y + 28.5} textAnchor="middle">
            {tag}
          </text>
        </>
      ) : null}
      {logo ? (
        <RisexMark x={x + (tag ? 44 : 18)} y={y + 24.5} h={11} a="start" />
      ) : t ? (
        <T x={x + (tag ? 44 : 18)} y={y + 29} cls="z-t">
          {t}
        </T>
      ) : null}
    </g>
  )
}

/** A box: title plus up to two sub lines, centred (or start-aligned, or top-aligned). `logo` draws the RISEx wordmark as the title. `cls`: key, row, note, pill, chk, dead. */
export function Box({
  x,
  y,
  w,
  h,
  t,
  s,
  s2,
  logo,
  align,
  top,
  actor,
  cls,
  d,
  children,
}: {
  x: number
  y: number
  w: number
  h: number
  t?: ReactNode
  s?: ReactNode
  s2?: ReactNode
  logo?: boolean
  align?: 'start'
  top?: boolean
  actor?: boolean
  cls?: string
  d?: number
  children?: ReactNode
}) {
  const lines = (
    [
      [logo ? 'RISEx' : t, logo ? 'logo' : 'b-t'],
      [s, 'b-s'],
      [s2, 'b-s'],
    ] as [ReactNode, string][]
  ).filter((l) => l[0])
  const start = align === 'start'
  const tx0 = start ? x + 16 : x + w / 2
  const first = top ? y + 30 : y + h / 2 - ((lines.length - 1) * 18) / 2 + 5
  return (
    <g className={cx('b', actor && 'actor', cls)} style={sd(d)}>
      <rect className="b-r" x={x} y={y} width={w} height={h} rx={actor ? h / 2 : undefined} />
      {lines.map(([txt, c], i) =>
        c === 'logo' ? (
          <RisexMark key={i} x={tx0} y={first + i * 18 - 6} a={start ? 'start' : 'middle'} />
        ) : (
          <T key={i} x={tx0} y={first + i * 18} cls={c} a={start ? 'start' : 'middle'}>
            {txt}
          </T>
        ),
      )}
      {children}
    </g>
  )
}

type Lbl = [number, number, ReactNode, Anchor?, string?]
/** A line with an arrowhead. `cls` takes key, key2, big, dash, bad. `lbl` places labels that fade in after it draws. */
export function Ln({ pts, cls = '', head = true, r = 10, lbl, d }: { pts: Pt[]; cls?: string; head?: boolean; r?: number; lbl?: Lbl[]; d?: number }) {
  const [ux, uy] = unit(pts)
  const cut = head ? 5 : 0
  const p = pts.map((q, i): Pt => (i === pts.length - 1 ? [q[0] - ux * cut, q[1] - uy * cut] : q))
  const dash = cls.split(' ').includes('dash')
  return (
    <g className={cx('l', cls)} style={sd(d)}>
      <path className="ln" pathLength={dash ? undefined : 1} d={rpath(p, r)} />
      {head ? <path className="ah" d={headPath(pts)} /> : null}
      {(lbl ?? []).map(([x, y, s, a, c], i) => (
        <T key={i} x={x} y={y} cls={cx('lbl', c)} a={a ?? 'middle'}>
          {s}
        </T>
      ))}
    </g>
  )
}

/** The one pulse that travels the key path after it draws. */
export function Pulse({ pts, d }: { pts: Pt[]; d?: number }) {
  return <path className="pulse" pathLength={1} style={sd(d)} d={rpath(pts, 12)} />
}

/** A round step marker. `cls`: key, big, bad, opt, alt. */
export function Badge({ x, y, n, r = 11, cls, d }: { x: number; y: number; n: ReactNode; r?: number; cls?: string; d?: number }) {
  return (
    <g className={cx('bd', cls)} style={sd(d)}>
      <circle cx={x} cy={y} r={r} />
      <text x={x} y={y + 4.3} textAnchor="middle">
        {n}
      </text>
    </g>
  )
}

/** A tick mark. */
export function Check({ x, y }: { x: number; y: number }) {
  return <path className="ck" d={`M${x},${y - 4}l3.4,3.6l6.6,-7.2`} />
}

/** A cross mark. */
export function Cross({ x, y }: { x: number; y: number }) {
  return <path className="cr" d={`M${x},${y - 5}l8,8M${x + 8},${y - 5}l-8,8`} />
}

/** The drawing surface: `w` (wide) or `n` (narrow). */
export function Svg({ kind, w, h, title, children }: { kind: 'w' | 'n'; w: number; h: number; title: string; children: ReactNode }) {
  return (
    <svg className={kind} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={title}>
      <title>{title}</title>
      {children}
    </svg>
  )
}

/** True once the element has been about a tenth visible. Without IntersectionObserver it is true at once. */
export function useFirstView<E extends Element>(threshold = 0.12) {
  const ref = useRef<E>(null)
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (!('IntersectionObserver' in window)) {
      setSeen(true)
      return
    }
    const io = new IntersectionObserver(
      (es) => {
        if (es.some((e) => e.isIntersecting)) {
          setSeen(true)
          io.disconnect()
        }
      },
      { rootMargin: '0px 0px -12% 0px', threshold },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [threshold])
  return [ref, seen] as const
}

const ReplayIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <path d="M3 8a5 5 0 1 0 1.6-3.7M3 2.5v2.8h2.8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

/** A numbered figure plate: header with a Replay button, both drawings, and a caption. */
export function Plate({ n, title, wide, narrow, caption }: { n: number; title: string; wide: ReactNode; narrow: ReactNode; caption?: ReactNode }) {
  const [ref, seen] = useFirstView<HTMLElement>()
  const [run, setRun] = useState(0)
  return (
    <figure ref={ref} className={cx('xp-plate', seen && 'is-in')}>
      <header className="xp-plate__head">
        <span className="xp-figno">Fig. {n}</span>
        <span className="xp-figt">{title}</span>
        <button type="button" className="xp-replay" aria-label={`Replay figure ${n}`} onClick={() => setRun((k) => k + 1)}>
          <ReplayIcon />
          <span>Replay</span>
        </button>
      </header>
      {/* a new key remounts the drawing, which restarts every animation in it */}
      <div className="xp-fig" key={run}>
        {wide}
        {narrow}
      </div>
      {caption ? <figcaption>{caption}</figcaption> : null}
    </figure>
  )
}

/** A drawing with the same draw-in as a Plate but no frame, header or caption: for a hero. */
export function Figure({ wide, narrow, className }: { wide: ReactNode; narrow?: ReactNode; className?: string }) {
  const [ref, seen] = useFirstView<HTMLDivElement>()
  return (
    <div ref={ref} className={cx('xp-plate xp-plate--bare', !narrow && 'xp-plate--one', seen && 'is-in', className)}>
      <div className="xp-fig">
        {wide}
        {narrow}
      </div>
    </div>
  )
}
