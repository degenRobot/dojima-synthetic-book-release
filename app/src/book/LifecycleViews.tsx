import { useState } from 'react'
import { useBookHistory } from './bookHistory'
import { explorerTestnetTx } from '../kit/onchain'
import { bookSourceWords } from '../kit/backendCache'
import { Empty, Rows, Skel } from '../kit/ui'
import type { BookHistory } from './bookHistory'
import { STATE, blocksAgo, buildHistory, lastLiquidation, orderSteps, type HistoryCtx, type HistoryRow, type Liquidation } from './lifecycle'
import { SynPnlCard } from './LivePnl'
import { closedPositionCard } from './synCard'
import { dollars } from './sizing'
import type { SyntheticDesk } from './synthetic'

const usd = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })
const signed = (n: number) => `${n >= 0 ? '+' : '−'}${usd(Math.abs(n))}`

/** What the history read knows, for the maths that depends on it (margin replay, the liquidation's fee). */
export const historyCtx = (d: SyntheticDesk, h: BookHistory): HistoryCtx => ({ tradeFee: d.b?.tradeFee ?? 0, complete: h.complete, position: d.t?.size })

/** Pill colour by state: done and good, waiting, or bad. */
function tone(state: string) {
  if (state === STATE.liquidated || state === 'Liquidation queued') return 'bad'
  if (state === STATE.matched || state === STATE.open || state === STATE.closed) return 'good'
  if (state === STATE.cancelled || state === 'Margin in' || state === 'Margin out') return 'quiet'
  return 'wait'
}
export function StatePill({ state }: { state: string }) {
  return <span className={`t-state ${tone(state)}`}>{state}</span>
}

/**
 * The live order with its steps: Matched → On RISEx → Filling → Settled, with the numbers for each and the state
 * name from the wireframes' table. A close a liquidator queued says so.
 */
export function OrderStepper({ d }: { d: SyntheticDesk }) {
  const { t, b } = d
  const h = useBookHistory(d.address, d.spec?.address).data
  if (!t || !b) return null
  const s = orderSteps({ waiting: t.waiting, unsettled: t.filled, position: t.size, minOrder: d.rules.minOrder, items: h?.items ?? [], trader: d.address!, fmt: d.fmt })
  const steps: { label: string; value: string; done: boolean; active?: boolean; skipped?: boolean }[] = [
    { label: 'Matched', value: s.matched > 0 ? d.plain(s.matched) : '—', done: s.matched > 0, skipped: s.matched === 0 },
    { label: s.rests ? 'On RISEx' : 'Waiting', value: d.plain(s.queued), done: s.rests, active: !s.rests },
    { label: 'Filling', value: `${d.plain(s.filled) || '0'} / ${d.plain(s.queued)}`, done: false, active: true },
    { label: 'Settled', value: s.filled - s.unsettled > 0 ? d.plain(s.filled - s.unsettled) : '—', done: false, active: s.unsettled > 0 },
  ]
  return (
    <div className="t-stepper-card" data-testid="order-stepper">
      <div className="t-stepper-head">
        <strong>{s.title}</strong>
        <StatePill state={s.state} />
      </div>
      <ol className="t-stepper">
        {steps.map((x) => (
          <li key={x.label} className={x.done ? 'done' : x.skipped ? 'skipped' : x.active ? 'active' : ''}>
            <span className="t-step-dot" aria-hidden="true" />
            <span className="t-step-label">{x.label}</span>
            <span className="t-step-val">{x.value}</span>
          </li>
        ))}
      </ol>
      <p className="t-stepper-note">
        {s.byLiquidator
          ? 'Your position fell below maintenance and a liquidator placed this close at the front of the queue. You cannot cancel it while below maintenance.'
          : s.unsettled > 0
            ? `${d.fmt(s.unsettled)} filled on RISEx; a keeper settles it into your position at the next book update.`
            : s.rests
              ? `${d.fmt(Math.abs(t.waiting))} resting on RISEx${b.restingPrice ? ` at ${usd(b.restingPrice)}` : ''}; it fills when RISEx trades at that price.`
              : `${d.fmt(Math.abs(t.waiting))} waits for a trader on the other side (under the ${d.rules.minOrder} ${d.rules.base} RISEx minimum).`}
      </p>
    </div>
  )
}

function HistoryLine({ r, head, onCard }: { r: HistoryRow; head?: number; onCard?: () => void }) {
  return (
    <li className="t-hist-row" data-state={r.state}>
      <span className="t-hist-when">{blocksAgo(r.block, head) ?? `#${r.block.toLocaleString('en-US')}`}</span>
      <StatePill state={r.state} />
      <span className="t-hist-text">{r.text}</span>
      <span className="t-hist-money">
        {r.pnl !== undefined && <span className={r.pnl >= 0 ? 'up' : 'down'}>P&amp;L {signed(r.pnl)}</span>}
        {r.fee ? <span className="fine"> fee {usd(r.fee)}</span> : null}
      </span>
      <span className="t-hist-acts">
        {onCard && (
          <button type="button" className="p-btn-sm" onClick={onCard} data-testid="history-card">
            Card
          </button>
        )}
        <a className="mono t-hist-tx" href={explorerTestnetTx(r.tx)} target="_blank" rel="noreferrer" aria-label="Transaction">
          tx ↗
        </a>
      </span>
    </li>
  )
}

/** The History tab: every event for the trader's orders, down to Closed or Liquidated, newest first. */
export function SyntheticHistory({ d }: { d: SyntheticDesk }) {
  const q = useBookHistory(d.address, d.spec?.address)
  const [card, setCard] = useState<HistoryRow>()
  if (q.isLoading) return <Rows rows={[['History', <Skel />]]} />
  if (q.isError && !q.data)
    return (
      <div className="notice notice-bad">
        Could not read your history.{' '}
        <button type="button" className="p-btn-sm" onClick={() => void q.refetch()}>
          Retry
        </button>
      </div>
    )
  const rows = q.data ? buildHistory(q.data.items, d.address!, { size: d.fmt, price: (n) => usd(n), minOrder: d.rules.minOrder }, historyCtx(d, q.data)) : []
  return (
    <div data-testid="book-history">
      {!rows.length ? (
        <Empty title="Nothing here yet">Your orders show here as they move: matched, resting on RISEx, filled and settled, then closed or liquidated, with the fees and P&amp;L.</Empty>
      ) : (
        <ol className="t-hist">
          {rows.slice(0, 60).map((r) => (
            <HistoryLine key={r.id} r={r} head={q.data?.head} onCard={r.state === STATE.closed || r.state === STATE.liquidated ? () => setCard(r) : undefined} />
          ))}
        </ol>
      )}
      {card &&
        q.data &&
        (() => {
          const model = closedPositionCard({
            asset: d.market.base,
            priceDecimals: d.market.base === 'BTC' ? 1 : 2,
            items: q.data.items,
            tx: card.tx,
            liquidated: card.state === STATE.liquidated,
            complete: q.data.complete,
            tradeFee: d.b?.tradeFee ?? 0,
            winFee: d.b?.winFee ?? 0,
          })
          return model ? (
            <SynPnlCard base={model} marketId={d.market.id} book={d.spec?.address} onClose={() => setCard(undefined)} />
          ) : (
            <p className="notice" role="status">
              The fills that opened this position are older than the history read here, so there is no card for it.{' '}
              <button type="button" className="p-btn-sm" onClick={() => setCard(undefined)}>
                OK
              </button>
            </p>
          )
        })()}
      <p className="labs-note" data-testid="history-source">
        {q.data?.source === 'chain'
          ? `${bookSourceWords(q.data, '')} Margin on cards needs the full history, so it is left out.`
          : q.data?.complete
            ? bookSourceWords(q.data, 'Full history from the Dojima indexer. Times are approximate (about one block a second).')
            : bookSourceWords(
                q.data,
                `Your latest ${q.data?.cap ?? 500} events from the Dojima indexer${
                  q.data?.oldestBlock !== undefined && blocksAgo(q.data.oldestBlock, q.data.head) ? `, back to ${blocksAgo(q.data.oldestBlock, q.data.head)}` : ''
                }; older history is not shown. Margin on cards needs the full history, so it is left out.`,
              )}
      </p>
    </div>
  )
}

const SEEN = 'dojima.trade.liquidationSeen'
/** Which liquidation the trader has seen (dismissed here or in focus mode), remembered in this browser. */
export function useDismissed(): [string | undefined, (id: string) => void] {
  const [v, setV] = useState<string | undefined>(() => {
    try {
      return localStorage.getItem(SEEN) ?? undefined
    } catch {
      return undefined
    }
  })
  return [
    v,
    (id) => {
      setV(id)
      try {
        localStorage.setItem(SEEN, id)
      } catch {
        /* storage blocked: hidden for this visit only */
      }
    },
  ]
}

/** Plain words for a liquidation: what closed, at what price, what it cost and what margin is left. */
export function liquidationText(l: Liquidation, base: string, fmt: (n: number) => string, margin?: number) {
  const parts = [
    `Your ${l.long ? 'long' : 'short'} ${fmt(l.size)} on the ${base} synthetic book was liquidated${l.price ? ` at ${usd(l.price)}` : ''}.`,
    `Mark reached your liquidation price, so the book closed the position${l.queued ? ' through the queue' : ' on RISEx at market'}.`,
    `Your margin paid ${dollars(l.lost)}: the loss on the position ${usd(Math.max(0, -l.pnl))}${l.badDebt > 0 ? ` less ${usd(l.badDebt)} the pool covered when the margin ran out` : ''}${l.reward > 0 ? `, the liquidator's reward ${usd(l.reward)}` : ''}${l.fee > 0 ? `, the fee on order size ${usd(l.fee)}` : ''}.`,
    l.marginBefore !== undefined && l.marginAfter !== undefined ? `Margin went from ${dollars(l.marginBefore)} to ${dollars(l.marginAfter)}.` : '',
    l.sizeAfter ? (l.queued ? `${fmt(l.sizeAfter)} is still open and waits at the front of the queue to close.` : `RISEx filled only part: ${fmt(l.sizeAfter)} is still open.`) : '',
    margin !== undefined ? `Margin in the book now: ${dollars(margin)}.` : '',
  ]
  return parts.filter(Boolean).join(' ')
}

/**
 * A notice that stays until dismissed when the connected wallet's position was liquidated: read from history, so it
 * also shows to a trader who was away when it happened.
 */
export function LiquidationNotice({ d }: { d: SyntheticDesk }) {
  const q = useBookHistory(d.address, d.spec?.address)
  const [seen, dismiss] = useDismissed()
  const l = q.data && d.address ? lastLiquidation(q.data.items, d.address, historyCtx(d, q.data)) : undefined
  if (!l || seen === l.id) return null
  const when = blocksAgo(l.block, q.data?.head)
  return (
    <div className="t-liq-notice" role="alert" data-testid="liquidation-notice">
      <div>
        <strong>
          Liquidated{when ? `, ${when}` : ''}: {l.long ? 'long' : 'short'} {d.fmt(l.size)}
        </strong>
        <p>{liquidationText(l, d.market.base, d.fmt, d.t?.collateral)}</p>
      </div>
      <div className="t-liq-actions">
        <a className="p-btn-sm" href={explorerTestnetTx(l.tx)} target="_blank" rel="noreferrer">
          Transaction ↗
        </a>
        <button type="button" className="p-btn-sm" onClick={() => dismiss(l.id)} data-testid="liquidation-dismiss">
          Dismiss
        </button>
      </div>
    </div>
  )
}
