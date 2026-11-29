import type { BookState, SizeRules } from './book'
import { capacityView, pctOf, type OpenPreview } from './meters'
import { dollars, liqDistance } from './sizing'

const one = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 1 })
const num = (n: number, frac = 2) => n.toLocaleString('en-US', { maximumFractionDigits: frac, minimumFractionDigits: frac })

/**
 * The bar under the size field: what matches now (solid) and what waits in the queue (hatched), then the fee and the
 * liquidation price. It moves with the size, so the split is visible before any click; the full review stays behind
 * Details. Refusals replace the costs, in the contract's words.
 */
export function OpenPreviewBar({ p, mark, fmt, long }: { p: OpenPreview; mark: number; fmt: (n: number) => string; long: boolean }) {
  const now = pctOf(p.match, p.size)
  return (
    <div className="t-preview" data-testid="open-preview">
      <div className="t-preview-bar" role="img" aria-label={`${fmt(p.match)} matches now, ${fmt(p.wait)} waits in the queue`}>
        {p.match > 0 && <span className={`now ${long ? 'long' : 'short'}`} style={{ width: `${now}%` }} />}
        {p.wait > 0 && <span className="wait" style={{ width: `${100 - now}%` }} />}
      </div>
      <div className="t-preview-legend">
        <span>
          <i className={`dot now ${long ? 'long' : 'short'}`} />
          {p.match > 0 ? `${fmt(p.match)} matches now` : 'Nothing matches now'}
        </span>
        {p.wait > 0 && (
          <span>
            <i className="dot wait" />
            {fmt(p.wait)} waits
          </span>
        )}
      </div>
      <p className="t-preview-sub" data-testid="preview-how">
        {p.match > 0 ? `At the RISEx mid${p.price ? ` ${num(p.price)}` : ''}, with waiting ${p.other}.` : `No ${p.other} waiting.`}{' '}
        {p.wait <= 0
          ? ''
          : p.rests
            ? `The rest rests as a ${long ? 'buy' : 'sell'} on RISEx at the mid; when it fills, a keeper settles it into your position.`
            : `${fmt(p.wait)} waits for a trader on the other side (too small for a RISEx order).`}
      </p>
      {p.refusal ? (
        <p className="t-preview-refusal" role="status">
          {p.refusal}
        </p>
      ) : (
        <dl className="t-preview-costs">
          <div>
            <dt>Fee</dt>
            <dd>{p.fee > 0 ? dollars(p.fee) : 'None'}</dd>
          </div>
          <div>
            <dt>Liquidation</dt>
            <dd data-testid="preview-liq">{p.liquidation ? `${num(p.liquidation)} · ${liqDistance(p.liquidation, mark)} away` : p.hasMargin ? 'None at this margin' : 'Depends on your margin'}</dd>
          </div>
        </dl>
      )}
    </div>
  )
}

/**
 * Room on the book for each side: open (solid) and waiting (hatched) against the side cap and the pool cover, drawn
 * to whichever limit is tighter so a nearly full side never looks empty. Each side names its binding limit.
 */
export function CapacityMeter({ b, rules, plain }: { b: BookState; rules: SizeRules; plain: (n: number) => string }) {
  const c = capacityView(b, rules)
  const u = rules.base
  if (c.halted)
    return (
      <div className="t-cap" data-testid="capacity">
        <p className="t-cap-halt">{c.halted}</p>
      </div>
    )
  const coverOn = Number.isFinite(c.coverMax) && c.coverMax <= c.scale
  const pool = b.poolValue.toLocaleString('en-US', { maximumFractionDigits: 0 })
  return (
    <div className={`t-cap${c.coverBinds ? ' cover' : ''}${c.short ? ' short' : ''}`} data-testid="capacity">
      <div className="t-cap-head">
        <span>Room on the book</span>
        <span className="fine">
          scale 0–{one(c.scale)} {u}
        </span>
      </div>
      {c.sides.map((s) => (
        <div key={String(s.long)} className="t-cap-row">
          <span className="t-cap-name">{s.long ? 'Longs' : 'Shorts'}</span>
          <div className="t-cap-bar" role="img" aria-label={`${s.long ? 'Longs' : 'Shorts'}: ${plain(s.open) || '0'} ${u} open, ${plain(s.waiting) || '0'} waiting, cap ${plain(s.cap)}`}>
            <span className={`open ${s.long ? 'long' : 'short'}`} style={{ width: `${pctOf(s.open, c.scale)}%` }} />
            <span className="wait" style={{ width: `${pctOf(s.waiting, c.scale)}%` }} />
            <i className="tick cap" style={{ left: `${pctOf(s.cap, c.scale)}%` }} title={`Side cap ${plain(s.cap)} ${u}`} />
            {coverOn && <i className="tick cover" style={{ left: `${pctOf(c.coverMax, c.scale)}%` }} title={`Pool cover ${plain(c.coverMax)} ${u}`} />}
          </div>
          <span className="t-cap-val">
            {plain(s.open) || '0'}
            {s.waiting > 0 ? ` + ${plain(s.waiting)}` : ''}
          </span>
        </div>
      ))}
      <p className="t-cap-legend fine">
        <i className="tick cap" /> side cap {plain(Math.max(b.maxLongOI, b.maxShortOI))} {u} · <i className="tick cover" /> pool cover{' '}
        {Number.isFinite(c.coverMax) ? `${one(c.coverMax)} ${u}` : 'none'} (${pool} pool{coverOn ? '' : ', off the scale'}) · hatched is waiting
      </p>
      {c.short ? (
        <p className="t-cap-note bad">The pool backs less than the larger side now: no new positions until liquidity is added or positions close.</p>
      ) : (
        <ul className="t-cap-room">
          {c.sides.map((s) => (
            <li key={String(s.long)}>
              New {s.long ? 'long' : 'short'} up to <strong>{plain(s.room) || '0'} {u}</strong> · {s.by === 'side cap' ? `${s.long ? 'longs' : 'shorts'} cap` : 'pool cover'}
            </li>
          ))}
        </ul>
      )}
      {!c.short && (
        <p className={`t-cap-note${c.coverBinds ? ' warn' : ''}`}>
          {c.coverBinds
            ? `The pool cover is the tighter limit now; adding liquidity raises it.`
            : `The pool cover takes over below a ${dollars(c.coverTakesOverBelow, 0)} pool.`}
        </p>
      )}
    </div>
  )
}
