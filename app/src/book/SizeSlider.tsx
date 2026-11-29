import { fmtCap, fmtLeverage, percentOfMax, sizeAtPercent, type SizeRule } from './sizing'

const MARKS = [0, 25, 50, 75, 100]

/** How the slider reads in leverage terms: the cap, and the leverage a size would leave. */
export type LeverageScale = { max: number; at: (size: number) => number | undefined; /** Why the cap is what it is (a fee taking it below the book's limit), shown under the head. */ note?: string }

/**
 * 0–100% of the largest size the balance allows (the far end is max leverage), kept in step with the size field:
 * moving it writes a whole-step size (never below the minimum order), typing a size moves it. With `leverage` it
 * reads in leverage terms and always shows the cap.
 */
export function SizeSlider({
  size,
  max,
  rule,
  base,
  onSize,
  leverage,
  blocked,
  limitBy,
  emptyNote,
}: { size: string; max: number; rule: SizeRule; base: string; onSize: (s: string) => void; leverage?: LeverageScale; /** Why no size can be opened now (shown, slider disabled). */ blocked?: string
  /** Which limit sets the far end, named in the foot. */ limitBy?: string
  /** Shown when nothing fits and depositing would not help (a cap or the pool binds). */ emptyNote?: string
}) {
  const room = blocked ? '' : sizeAtPercent(100, max, rule)
  const pct = percentOfMax(size, max)
  const now = leverage && Number(size) > 0 ? leverage.at(Number(size)) : undefined
  const markLabel = (m: number) => {
    if (!leverage || !room) return `${m}%`
    if (m === 0) return '0'
    const at = sizeAtPercent(m, max, rule)
    return at ? fmtLeverage(leverage.at(Number(at))) : `${m}%`
  }
  return (
    <div className="t-slider" data-testid="size-slider">
      {leverage && (
        <div className="t-slider-head" data-testid="leverage">
          <span>
            Leverage <strong>{now === undefined ? '—' : fmtLeverage(now)}</strong>
            {now !== undefined && ` of ${fmtCap(leverage.max)} max`}
          </span>
          <span className="t-lev-max" data-testid="leverage-max">
            Max {fmtCap(leverage.max)}
          </span>
        </div>
      )}
      {leverage?.note && (
        <p className="t-lev-note" data-testid="leverage-note">
          {leverage.note}
        </p>
      )}
      <input
        type="range"
        min={0}
        max={100}
        step={1}
        value={room ? pct : 0}
        disabled={!room}
        aria-label="Share of the most you can open"
        aria-valuetext={room ? `${pct}%: ${size || 0} ${base}${now !== undefined ? `, ${fmtLeverage(now)} leverage` : ''}` : 'Nothing to open with'}
        onChange={(e) => onSize(sizeAtPercent(Number(e.target.value), max, rule))}
        style={{ ['--pct' as string]: `${room ? pct : 0}%` }}
      />
      <div className="t-slider-marks">
        {MARKS.map((m) => (
          <button key={m} type="button" disabled={!room} aria-label={`${m}%`} className={room && pct === m ? 'active' : ''} onClick={() => onSize(sizeAtPercent(m, max, rule))}>
            {markLabel(m)}
          </button>
        ))}
      </div>
      <div className="t-slider-foot" data-testid="size-chip">{blocked ? blocked : room ? `Up to ${room} ${base}${limitBy ? ` · ${limitBy}` : leverage ? ` at ${fmtCap(leverage.max)}` : ''}` : emptyNote ? emptyNote : leverage ? `Deposit to open ${rule.minOrder} ${base} or more` : `Not enough to open ${rule.minOrder} ${base}`}</div>
    </div>
  )
}
