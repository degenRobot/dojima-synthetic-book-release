import type { Activity } from '@dojima/book-sdk'
import { useEffect, useRef, useState } from 'react'
import type { Address } from 'viem'
import { PnlCard } from '../pnl/PnlCard'
import type { CardModel } from '../pnl/pnlCardDraw'
import { useCardWithPath } from './cardPathData'
import { useBookHistory } from './bookHistory'
import { liquidationPrice } from './book'
import { liveStatus, useLiveMark } from './liveMark'
import { liqDistance, positionValue, signedDollars } from './sizing'
import { openPositionCard } from './synCard'
import type { SyntheticDesk } from './synthetic'

const usd = (n: number, frac = 2) => n.toLocaleString('en-US', { maximumFractionDigits: frac, minimumFractionDigits: frac })

/** Block of the fill that opened the current position: the first fill after the position was last flat. */
function openedAt(items: Activity[]) {
  const fills = items.filter((i) => i.event === 'Filled' && i.fill).sort((a, b) => a.block - b.block || a.logIndex - b.logIndex)
  let start: number | undefined
  for (const f of fills) {
    if (start === undefined) start = f.block
    if (BigInt(f.fill!.newSize) === 0n) start = undefined
  }
  return start
}

/**
 * While the trader holds a position on the synthetic book: unrealised P&L in dollars and as a share of margin, mark,
 * entry, liquidation price and the distance to it, updated within a fraction of a second from RISE's shreds
 * websocket (see liveMark.ts, a temporary workaround), with polling as the fallback. Share opens the P&L card.
 */
export function LivePnlBox({ d }: { d: SyntheticDesk }) {
  const { t, b } = d
  const live = useLiveMark(d.spec?.address, d.market.id, d.address, d.hasPosition)
  const history = useBookHistory(d.address, d.spec?.address).data
  const [card, setCard] = useState(false)
  const prev = useRef<number>()
  const [tick, setTick] = useState<'up' | 'down' | ''>('')
  const status = liveStatus(live)
  const fresh = status.fresh
  const mark = fresh ? live.mark! : b?.mark
  useEffect(() => {
    if (mark === undefined) return
    if (prev.current !== undefined && mark !== prev.current) setTick(mark > prev.current ? 'up' : 'down')
    prev.current = mark
    const id = window.setTimeout(() => setTick(''), 400)
    return () => window.clearTimeout(id)
  }, [mark])
  if (!d.hasPosition || !t || !b || mark === undefined) return null
  const long = t.size > 0
  const pnl = t.size * (mark - t.entry)
  const pct = t.collateral > 0 ? pnl / t.collateral : undefined
  const liq = liquidationPrice(t.size, t.entry, t.collateral, b.maintenance)
  const dist = liqDistance(liq, mark)
  const near = liq !== undefined && Math.abs(mark - liq) / mark < 0.005
  const opened = history ? openedAt(history.items) : undefined
  const held = opened !== undefined && history?.head ? history.head - opened : undefined
  return (
    <section className={`t-live surface${near ? ' near' : ''}`} data-testid="live-pnl" aria-label="Live P&L">
      <div className="t-live-head">
        <span>
          {/* Shown in credit mode too, so it says which position it is. */}
          <strong className="t-live-title" data-testid="live-title">
            Synthetic book · {d.market.base}
          </strong>{' '}
          <span className={`p-sidetag ${long ? 'long' : 'short'}`}>{long ? 'Long' : 'Short'}</span> {d.fmt(t.size)} ·{' '}
          <span data-testid="live-value">{positionValue(t.size, mark, t.collateral + pnl, b.maxLeverage)}</span>
        </span>
        {/* Says what is actually feeding the box: the last successful read decides, not whether events arrive. */}
        <LiveTag status={status} />
      </div>
      <div className="t-live-main">
        <strong className={`t-live-pnl ${pnl >= 0 ? 'up' : 'down'}`} data-testid="live-pnl-usd">
          {signedDollars(pnl)}
        </strong>
        {pct !== undefined && (
          <span className={`t-live-pct ${pnl >= 0 ? 'up' : 'down'}`}>
            {pct >= 0 ? '+' : '−'}
            {Math.abs(pct * 100).toFixed(2)}% of margin
          </span>
        )}
      </div>
      <dl className="t-live-grid">
        <div>
          <dt>Mark</dt>
          <dd className={`t-live-mark ${tick}`} data-testid="live-mark">
            {usd(mark)}
          </dd>
        </div>
        <div>
          <dt>Entry</dt>
          <dd>{usd(t.entry)}</dd>
        </div>
        <div>
          <dt>Liquidation</dt>
          <dd className={near ? 'down' : undefined}>{liq ? usd(liq) : 'None'}</dd>
        </div>
        <div>
          <dt>Distance</dt>
          <dd className={near ? 'down' : undefined}>{dist ? `${dist} away` : '—'}</dd>
        </div>
      </dl>
      <div className="t-live-foot">
        <span className="fine">Unrealised{b.tradeFee > 0 || b.winFee > 0 ? ', before' : ''}
          {b.tradeFee > 0 ? ` the ${Number((b.tradeFee * 100).toFixed(4))}% fee to close` : ''}
          {b.tradeFee > 0 && b.winFee > 0 ? ' and' : ''}
          {b.winFee > 0 ? ` ${Number((b.winFee * 100).toFixed(4))}% of any profit` : ''}.</span>
        <button type="button" className="p-btn-sm" onClick={() => setCard(true)} data-testid="live-pnl-card">
          Share P&amp;L card
        </button>
      </div>
      {card && (
        <SynPnlCard
          marketId={d.market.id}
          book={d.spec?.address}
          base={openPositionCard({
            asset: d.market.base,
            priceDecimals: d.market.base === 'BTC' ? 1 : 2,
            long,
            size: t.size,
            entry: t.entry,
            mark,
            margin: t.collateral,
            tradeFee: b.tradeFee,
            winFee: b.winFee,
            liquidation: liq,
            heldSeconds: held,
            openBlock: opened,
          })}
          onClose={() => setCard(false)}
        />
      )}
    </section>
  )
}

/** "Live", "Every 5 s" or "Every 20 s", with what it means on hover. */
export function LiveTag({ status }: { status: ReturnType<typeof liveStatus> }) {
  return (
    <span className="t-live-via" data-testid="live-via" title={status.title}>
      <span className={`live-dot ${status.live ? 'open' : 'polling'}`} aria-hidden="true" />
      {status.label}
    </span>
  )
}

/** The P&L card for a synthetic position, with the real price path once it has loaded (see cardPath.ts). */
export function SynPnlCard({ base, marketId, book, onClose, extra }: { base: CardModel; marketId: number; book?: Address; onClose: () => void; extra?: React.ReactNode }) {
  const { model } = useCardWithPath(base, marketId, book)
  return <PnlCard model={model ?? base} onClose={onClose} extra={extra} />
}
