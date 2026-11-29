import type { CSSProperties } from 'react'

const d = (ms: number) => ({ '--d': `${ms}ms` }) as CSSProperties

/**
 * The small matching figure on the home page and the How hero: longs and shorts meet at the RISEx mid, the leftover
 * waits in the queue, and one resting order carries it to RISEx. Draws in once on load; reduced motion shows it
 * drawn (styles in labs-home.css, `.ms-*`). Sizes are illustrative.
 */
export function MatchSketch({ className }: { className?: string }) {
  const longs: [number, number, string][] = [
    [64, 132, '0.3'],
    [112, 96, '0.2'],
    [160, 156, '0.4'],
  ]
  const shorts: [number, number, string][] = [
    [64, 132, '0.3'],
    [112, 96, '0.2'],
  ]
  return (
    <svg className={`ms ${className ?? ''}`} viewBox="0 0 480 300" role="img" aria-label="Longs and shorts match at the RISEx mid; the 0.4 ETH left over waits in the queue and rests on RISEx as one order">
      <text className="ms-hd" x="100" y="36" textAnchor="middle">
        Longs
      </text>
      <text className="ms-hd" x="380" y="36" textAnchor="middle">
        Shorts
      </text>
      <line className="ms-mid" x1="240" x2="240" y1="44" y2="204" />
      <text className="ms-mid-t" x="240" y="222" textAnchor="middle">
        RISEx mid
      </text>
      {longs.map(([y, w, s], i) => (
        <g key={`l${i}`} className={i === 2 ? 'ms-chip ms-left' : 'ms-chip'} style={d(120 + i * 90)}>
          <rect x={196 - w} y={y} width={w} height="30" rx="15" />
          <text x={196 - w / 2} y={y + 20} textAnchor="middle">
            {s} long
          </text>
        </g>
      ))}
      {shorts.map(([y, w, s], i) => (
        <g key={`s${i}`} className="ms-chip" style={d(180 + i * 90)}>
          <rect x="284" y={y} width={w} height="30" rx="15" />
          <text x={284 + w / 2} y={y + 20} textAnchor="middle">
            {s} short
          </text>
        </g>
      ))}
      {shorts.map(([y], i) => (
        <path key={`m${i}`} className="ms-match" pathLength={1} style={d(560 + i * 120)} d={`M196,${y + 15}H284`} />
      ))}
      <path className="ms-flow" pathLength={1} style={d(860)} d="M118,190V252H300" />
      <g className="ms-chip ms-rest" style={d(1080)}>
        <rect x="300" y="234" width="168" height="36" rx="18" />
        <text x="384" y="257" textAnchor="middle">
          RISEx · 1 resting order
        </text>
      </g>
      <text className="ms-q" x="128" y="276">
        queue: 0.4 ETH long
      </text>
    </svg>
  )
}
