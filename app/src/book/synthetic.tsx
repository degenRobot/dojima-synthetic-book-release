import { useMemo, useState } from 'react'
import { parseUnits, type Address } from 'viem'
import { useAccount } from 'wagmi'
import type { BookSpec, TradeMarket } from '../config/tradeMarkets'
import { shortAddr } from '../lib/format'
import {
  FILL_SOURCE,
  bookCall,
  liquidationPrice,
  coverMessage,
  openRoom,
  sideCapMessage,
  needsTend,
  parseSize,
  placeInQueue,
  planClose,
  planCloseAtMarket,
  planOpen,
  traderView,
  useBook,
  useFills,
  useQueue,
  useTrader,
  withoutOwnOrder,
  worstPrice,
  type BookState,
  type Level,
  type SizeRules,
  type TraderState,
} from './book'
import { USDC_DECIMALS, amount } from '../kit/fields'
import { approveUsdc } from '../kit/market'
import { explorerTestnetTx } from '../kit/onchain'
import { ActionCard, type ReviewLine } from '../kit/ticket'
import { Bare, Empty, Positions, Rows, Skel, type TicketTab } from '../kit/ui'
import { useVenueBook } from '../market/venue'
import { isSim, useSimWallets } from './sim'
import { bookSourceWords } from '../kit/backendCache'
import { BookTradeRows } from './bookTrades'
import { DepositToggle, FundedCard } from './deposit'
import { OrderStepper } from './LifecycleViews'
import { CapacityMeter, OpenPreviewBar } from './MeterViews'
import { openPreview } from './meters'
import { SizeSlider } from './SizeSlider'
import { SLIDER_HEADROOM, bindingLimit, dollars, positionValue, signedDollars, capNote, effectiveLeverage, fillGap, fmtCap, fmtLeverage, leverageAfter, liqDistance, liqWarning, maxByMargin, sideBlock, spreadNote, tradeFeeLine } from './sizing'

export const money = (n: number | undefined, frac = 2) =>
  n === undefined || !Number.isFinite(n) ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: frac, minimumFractionDigits: frac })
const sideWord = (s: number, cap = true) => (s > 0 ? (cap ? 'Long' : 'long') : cap ? 'Short' : 'short')
const SLIPPAGES = [0.001, 0.005, 0.01]

function amountOf(base: string, step: number) {
  const d = Math.max(0, Math.round(-Math.log10(step)))
  return {
    /** Decimals of the market's size step: 3 for ETH, 6 for BTC. */
    digits: d,
    fmt: (n: number) => `${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: d })} ${base}`,
    plain: (n: number) => Math.abs(n).toFixed(d).replace(/\.?0+$/, ''),
  }
}

/** RISEx's book for the market from the hosted API, with the synthetic book's own resting order taken out, and the mid without it. */
function useVenueWithoutBook(marketId: number, b: BookState | undefined) {
  const q = useVenueBook(marketId, 20).data
  return useMemo(() => {
    if (!q) return undefined
    const lv = (rows: { price: string; quantity: string }[]): Level[] => rows.map((r) => [Number(r.price), Number(r.quantity)])
    let bids = lv(q.bids ?? [])
    let asks = lv(q.asks ?? [])
    if (b?.restingPrice && b.waiting > 0) {
      if (b.queueSide > 0) bids = withoutOwnOrder(bids, b.restingPrice, b.waiting)
      else asks = withoutOwnOrder(asks, b.restingPrice, b.waiting)
    }
    const bid = bids[0]?.[0]
    const ask = asks[0]?.[0]
    return { bids, asks, bid, ask, mid: bid && ask ? (bid + ask) / 2 : undefined }
  }, [q, b?.restingPrice, b?.waiting, b?.queueSide])
}

/**
 * Everything the Trade page shows about one market's synthetic book: the book, the connected trader, the queue,
 * RISEx's levels without the book's own order, and the figures derived from them. Idle when the market has no book.
 */
export function useSyntheticDesk(market: TradeMarket) {
  const spec = market.book
  const on = !!spec
  const { address } = useAccount()
  const bookQ = useBook(spec?.address, on)
  const b = on ? bookQ.data : undefined
  const rawMe = useTrader(address, spec?.address, on).data
  const t: TraderState | undefined = rawMe && b ? traderView(rawMe, b) : undefined
  const queueQ = useQueue(on && !!b && b.queueSide !== 0, spec?.address)
  const queue = queueQ.data
  const venue = useVenueWithoutBook(market.id, b)
  const rules: SizeRules = spec ? { step: spec.step, minOrder: spec.minOrder, base: spec.base } : { step: 0.001, minOrder: 0.1, base: market.base }
  const hasPosition = !!t && t.size !== 0
  const hasOrder = !!t && t.waiting !== 0
  const place = hasOrder && queue ? placeInQueue(queue.entries, address, b?.unsettled ?? 0) : undefined
  const sharePrice = b && b.totalShares > 0 ? b.poolValue / b.totalShares : 1
  const tend = b ? needsTend(b, venue?.mid, 0.0005, Date.now() / 1000, rules) : undefined
  const tradersNet = b ? b.netSize + b.queueSide * b.unsettled : 0
  const exposure = t ? Math.abs(t.size) + (hasOrder && Math.sign(t.waiting) === Math.sign(t.size || t.waiting) ? Math.abs(t.waiting) : 0) : 0
  const freeMargin = t && b ? Math.max(0, t.equity - (exposure * b.mark) / b.maxLeverage) : 0
  const liq = t && b && hasPosition ? liquidationPrice(t.size, t.entry, t.collateral, b.maintenance) : undefined
  return { spec, market, address, bookQ, b, rawMe, t, queueQ, queue, venue, rules, hasPosition, hasOrder, place, sharePrice, tend, tradersNet, exposure, freeMargin, liq, ...amountOf(rules.base, rules.step) }
}
export type SyntheticDesk = ReturnType<typeof useSyntheticDesk>

/** Ticket state the page shares with the positions table (its Close buttons prefill the ticket). */
export type SynTicketState = {
  tab: string
  setTab: (t: string) => void
  closeMode: 'queue' | 'market'
  setCloseMode: (m: 'queue' | 'market') => void
  closeVals: Record<string, string>
  setCloseVals: (v: Record<string, string>) => void
  openVals: Record<string, string>
  setOpenVals: (v: Record<string, string>) => void
}

export function useSynTicketState(): SynTicketState {
  const [tab, setTab] = useState('trade')
  const [closeMode, setCloseMode] = useState<'queue' | 'market'>('queue')
  const [closeVals, setCloseVals] = useState<Record<string, string>>({ size: '' })
  const [openVals, setOpenVals] = useState<Record<string, string>>({ side: 'buy', size: '' })
  return { tab, setTab, closeMode, setCloseMode, closeVals, setCloseVals, openVals, setOpenVals }
}

/** Minutes and seconds until a unix time, or undefined when it has passed or is unset. */
function untilLabel(sec: number, now = Date.now() / 1000) {
  const left = Math.round(sec - now)
  if (!sec || left <= 0) return undefined
  return left >= 120 ? `${Math.round(left / 60)} min` : `${left} s`
}

/**
 * The synthetic book's queue, above RISEx's order book: who is waiting, in order, the one resting RISEx order that
 * mirrors them, RISEx's prices, and whether traders' net equals the pool's RISEx position. `onHide` closes it.
 */
export function QueuePanel({ d, onHide }: { d: SyntheticDesk; onHide: () => void }) {
  const b = d.b
  const flat = b ? Math.abs(d.tradersNet - b.venueSize) < 1e-9 : true
  const me = d.address?.toLowerCase()
  const sims = useSimWallets()
  const entries = d.queue?.entries ?? []
  const head = (
    <div className="t-syn-head">
      <h2>
        The queue <span className="t-syn-market">{d.market.base} synthetic book</span>
      </h2>
      <button type="button" className="t-syn-hide" onClick={onHide} data-testid="queue-toggle" aria-label="Hide the queue">
        Hide
      </button>
    </div>
  )
  if (!d.spec)
    return (
      <section className="surface t-syn" data-testid="book-state" aria-label="Synthetic queue">
        {head}
        <p className="fine">{d.market.bookPending}</p>
      </section>
    )
  let left = b?.unsettled ?? 0
  return (
    <section className="surface t-syn" data-testid="book-state" aria-label="Synthetic queue">
      {head}
      {!b ? (
        <Rows rows={[['Queue', <Skel />]]} />
      ) : b.queueSide === 0 ? (
        <p className="t-queue-empty">Nobody waiting. An order that finds no match rests here, mirrored by one order on RISEx.</p>
      ) : (
        <ol className="t-queue" data-testid="queue-list" aria-label={`${entries.length} orders waiting`}>
          {entries.slice(0, 6).map((e, i) => {
            const filled = Math.min(left, e.size)
            left -= filled
            const mine = !!me && e.trader.toLowerCase() === me
            return (
              <li key={e.index} className={mine ? 'mine' : ''}>
                <span>
                  {i + 1} · {mine ? 'you' : shortAddr(e.trader)}
                  {!mine && isSim(sims, e.trader) && (
                    <em className="t-sim" title="A simulated trader the Dojima backend runs on testnet so the queue has company">
                      simulated
                    </em>
                  )}
                </span>
                <span className={b.queueSide > 0 ? 'up' : 'down'}>
                  {d.fmt(e.size - filled)} {sideWord(b.queueSide, false)}
                </span>
              </li>
            )
          })}
          {(entries.length > 6 || d.queue?.more) && <li className="t-queue-more">and more</li>}
          {!d.queue && <li><Skel /></li>}
        </ol>
      )}
      {b && <CapacityMeter b={b} rules={d.rules} plain={d.plain} />}
      <Rows
        rows={[
          ['Resting order on RISEx', b ? (b.restingPrice && b.waiting > 0 ? `${b.queueSide > 0 ? 'buy' : 'sell'} ${d.plain(b.waiting)} at ${money(b.restingPrice)}` : 'None') : <Skel />],
          ['Bid / mid / ask', d.venue ? <span className="t-bma">{money(d.venue.bid)} / {money(d.venue.mid)} / {money(d.venue.ask)}</span> : <Skel />],
          ...(b && b.restingPrice && b.waiting > 0 ? ([['Order expires in', untilLabel(b.restingExpiry) ?? 'Expired: update the book']] as [string, string][]) : []),
          [
            'Traders’ net = RISEx',
            b ? (
              <span className={flat ? '' : 'warn'} title={flat ? 'The pool holds no position' : 'Out of step until the book is updated'}>
                {d.plain(d.tradersNet) || '0'} {flat ? '=' : '≠'} {d.plain(b.venueSize) || '0'} {d.rules.base}
              </span>
            ) : (
              <Skel />
            ),
          ],
        ]}
      />
      {d.tend && (
        <div className="q-tend" data-testid="book-tend">
          <p>
            {d.tend === 'fill'
              ? `RISEx filled ${d.fmt(b!.unsettled)} of the resting order. Update the book to settle it into positions.`
              : d.tend === 'expired'
                ? 'The resting order has expired on RISEx and can no longer fill. Update the book to place a fresh one.'
                : 'The resting order is away from RISEx’s mid. Update the book to move it back.'}
          </p>
          <Bare>
            <ActionCard title="Update the book" testid="book-tend-action" submit="Update the book" fields={[]} build={() => [bookCall('Update the book', 'tendOrder', [], d.spec!.address)]} />
          </Bare>
        </div>
      )}
      {d.spec.note && <p className="t-syn-note">{d.spec.note}</p>}
      <p className="labs-note">
        How matching and the queue work: <a href="#/how/queue">How it works</a>. Resting RISEx fills settle on the next trade or when anyone clicks Update the book.
      </p>
    </section>
  )
}

/** Ticket tabs for synthetic mode: open (or the waiting order), close, and margin. */
export function syntheticTabs(d: SyntheticDesk, st: SynTicketState): TicketTab[] {
  const { b, t, rawMe, rules } = d
  const spec = d.spec as BookSpec
  const call = (label: string, fn: string, args: readonly unknown[]) => bookCall(label, fn, args, spec.address)

  function openPlan(v: Record<string, string>) {
    const size = parseSize(v.size ?? '', rules)
    if (!b || typeof size === 'string') return { size, plan: undefined }
    return { size, plan: planOpen(b, t, v.side !== 'sell', Number(size) / 1e18, rules) }
  }
  function closePlan(v: Record<string, string>) {
    const size = parseSize(v.size ?? '', rules)
    if (!b || typeof size === 'string') return { size, plan: undefined }
    const n = Number(size) / 1e18
    return { size, plan: st.closeMode === 'queue' ? planClose(b, t, n, rules) : planCloseAtMarket(b, t, n, d.venue?.bids ?? [], d.venue?.asks ?? [], rules) }
  }
  /** "Fee 0.05% of order value · about 1.84 USDC", or nothing when the book charges no fee on order size. */
  const feeRow = (value: number): ReviewLine[] => {
    const line = b ? tradeFeeLine(b.tradeFee, value) : undefined
    return line ? [['Fee', line]] : []
  }
  const openReview = (v: Record<string, string>): ReviewLine[] | null => {
    const { plan } = openPlan(v)
    if (!plan || !b) return null
    const long = v.side !== 'sell'
    return [
      ['Matches now', plan.match > 0 ? `${d.fmt(plan.match)} with waiting ${long ? 'shorts' : 'longs'}, at the mid` : `Nothing: no ${long ? 'shorts' : 'longs'} waiting`],
      ['Waits in the queue', plan.wait <= 0 ? 'Nothing' : plan.rests ? `${d.fmt(plan.wait)}, resting on RISEx at the mid` : `${d.fmt(plan.wait)}, for a trader on the other side (no RISEx order under ${rules.minOrder} ${rules.base})`],
      ['Estimated price', plan.price ? `${dollars(plan.price)} (RISEx mid)` : '—'],
      ['Value', `${dollars(plan.notional)}`],
      ['Margin required', `${dollars(plan.requiredMargin)}${plan.fee > 0 ? ' with the fee' : ''} (you have ${dollars(t?.equity ?? 0)})`],
      ...feeRow(plan.notional),
      ['Position once filled', plan.sizeAfter === 0 ? 'Flat' : `${sideWord(plan.sizeAfter)} ${d.fmt(plan.sizeAfter)}`],
      ['Liquidation price', plan.liquidation ? `${dollars(plan.liquidation)} (${liqDistance(plan.liquidation, b.mark)} from mark)` : 'None at this margin'],
      ...((): ReviewLine[] => {
        const lev = t && t.equity > 0 ? (Math.abs(plan.sizeAfter) * b.mark) / t.equity : undefined
        const warn = liqWarning(plan.liquidation, b.mark, lev)
        return warn ? [['High leverage', <span className="t-warn">{warn}</span>]] : []
      })(),
    ]
  }
  const closeReview = (v: Record<string, string>): ReviewLine[] | null => {
    const { plan, size } = closePlan(v)
    if (!plan || !b || !t || typeof size === 'string') return null
    const n = Number(size) / 1e18
    const fee = plan.pnl && plan.pnl > 0 ? plan.pnl * b.winFee : 0
    const pnl: ReviewLine = ['Estimated P&L', plan.pnl === undefined ? '—' : `${signedDollars(plan.pnl - fee)}${fee ? ` after the ${b.winFee * 100}% win fee` : ''}`]
    // The fee on order size is paid on what closes, at the fill price, from the margin left after the P&L.
    const closing = st.closeMode === 'queue' ? n : (plan.closes ?? n)
    const feeRows = feeRow(closing * (plan.price ?? b.mark))
    if (st.closeMode === 'queue')
      return [
        ['Matches now', plan.match > 0 ? `${d.fmt(plan.match)} at the mid` : `Nothing: no ${t.size > 0 ? 'longs' : 'shorts'} waiting`],
        ['Waits in the queue', plan.rest <= 0 ? 'Nothing' : plan.rests ? `${d.fmt(plan.rest)}, resting on RISEx at the mid` : `${d.fmt(plan.rest)}, for a trader on the other side`],
        ['Price', plan.price ? `${dollars(plan.price)} (mid), no slippage` : '—'],
        ...feeRows,
        pnl,
      ]
    return [
      ...(d.hasOrder ? ([['Waiting order', 'Cancelled first']] as ReviewLine[]) : []),
      ['Estimated price', plan.price ? `${dollars(plan.price)}` : '—'],
      ['Against mark', plan.cost === undefined ? '—' : `${plan.cost >= 0 ? `${dollars(plan.cost)} worse` : `${dollars(-plan.cost)} better`}, plus RISEx’s taker fee`],
      ['Worst price', plan.price ? `${dollars(Number(worstPrice(plan.price, t.size > 0, slipOf(st))) / 1e18)} (${slipOf(st) * 100}% slippage)` : '—'],
      ['Closes now', plan.closes !== undefined && plan.closes < n - 1e-9 ? `${d.fmt(plan.closes)} of ${d.fmt(n)}: RISEx has too little within ${b.marketSlippage * 100}% of mark, the rest stays open` : d.fmt(n)],
      ...feeRows,
      pnl,
    ]
  }

  // What a deposit can reach once the fee on order size comes out of it: 500× with a 0.05% fee is 400×.
  const maxLev = b ? effectiveLeverage(b.maxLeverage, b.tradeFee) : 0
  const deposit = (first: boolean) => (
    <FundedCard
      title={first ? 'Deposit margin to trade' : 'Deposit margin'}
      heading
      testid="book-deposit"
      description={
        first
          ? `You have no margin in this book yet${b ? `; a deposit reaches up to ${fmtCap(maxLev)} leverage${b.tradeFee > 0 ? ` (the book’s ${fmtCap(b.maxLeverage)} less the fee on order size)` : ''}` : ''}. One button gets test USDC if your wallet has none and deposits it.`
          : b
            ? `Margin backs your position: at least its value ÷ ${b.maxLeverage}, held for a waiting order too.`
            : undefined
      }
      submit="Deposit"
      review={(v) =>
        Number(v.amount) > 0 && b
          ? [
              ['Margin after', `${dollars((t?.collateral ?? 0) + Number(v.amount))}`],
              ['Opens up to', `${money((((t?.equity ?? 0) + Number(v.amount)) * maxLev) / b.mark, 3)} ${rules.base} at ${fmtCap(maxLev)}${b.tradeFee > 0 ? ' after the fee' : ''}`],
            ]
          : null
      }
      target={(a) => [approveUsdc(d.address!, spec.address, a, 'margin'), call('Deposit margin', 'depositMargin', [a])]}
    />
  )
  const noMargin = !!d.address && !!rawMe && rawMe.collateral === 0n && !d.hasPosition && !d.hasOrder
  const openLong = st.openVals.side !== 'sell'
  const room = b ? openRoom(b, openLong, rules) : undefined
  const sideWordPl = openLong ? 'longs' : 'shorts'
  // The slider's far end: the smallest of what the margin opens, the side's cap room and what the pool can back now.
  // Margin: counted after a match at mid (worse than mark for the side, as the contract counts it), with headroom.
  const byMargin = b && t ? maxByMargin(t.equity, b.maxLeverage, b.mark, Math.abs(t.size), fillGap(openLong, b.mid, b.mark), b.tradeFee) * SLIDER_HEADROOM : 0
  // Short names for the chip under the slider ("Up to 7.6 ETH · longs cap"); the queue panel's meter draws both limits.
  const capLabel = `${sideWordPl} cap`
  const coverLabel = 'pool cover (adding liquidity raises it)'
  const limit = bindingLimit(
    b && t && room
      ? [
          [byMargin, `your margin at ${fmtCap(maxLev)}`],
          [room.sideRoom, capLabel],
          [room.coverRoom, coverLabel],
        ]
      : [],
  )
  const maxOpen = limit.max
  // With no room under the cap or the pool, depositing does not help: say which limit, as the refusal would.
  const emptyNote = b && room && maxOpen < rules.minOrder ? (limit.by === capLabel ? sideCapMessage(room, rules) : limit.by === coverLabel ? coverMessage(b, room, rules) : undefined) : undefined

  // RISEx's spread, with a thin-market note when it is wide: shown before a deposit too, since it is a reason not to.
  const sp = spreadNote(d.venue?.bid, d.venue?.ask)
  const spreadLine = sp ? (
    <p className={`t-spread${sp.wide ? ' wide' : ''}`} data-testid="ticket-spread">
      {sp.text}
    </p>
  ) : null

  // The live split under the size field: matched now versus waiting, with the fee and liquidation price.
  const typed = parseSize(st.openVals.size ?? '', rules)
  const preview = b && typeof typed !== 'string' ? openPreview(b, t, openLong, Number(typed) / 1e18, rules, !!d.address) : undefined

  const trade: TicketTab = {
    id: 'trade',
    label: 'Open',
    content: noMargin ? (
      <>
        {deposit(true)}
        {sp?.wide && spreadLine}
      </>
    ) : d.hasOrder ? (
      <div className="p-action">
        <h3 className="p-action-title">Order waiting</h3>
        <p className="p-action-desc">
          {d.fmt(t!.waiting)} {sideWord(t!.waiting, false)} is waiting in the queue. One waiting order per trader: wait for it to fill or cancel it to place another.
        </p>
        <Bare>
          <ActionCard title="Cancel order" testid="book-cancel-ticket" submit="Cancel waiting order" fields={[]} build={() => [call('Cancel waiting order', 'cancelQueued', [])]} />
        </Bare>
      </div>
    ) : (
      <>
      <ActionCard
        title="Open position"
        testid="book-trade"
        connect
        submit={st.openVals.side === 'sell' ? `Short ${rules.base}` : `Long ${rules.base}`}
        values={st.openVals}
        onValues={st.setOpenVals}
        fields={[
          { name: 'side', label: 'Side', kind: 'side' },
          {
            name: 'size',
            label: 'Size',
            kind: 'amount',
            token: rules.base,
            decimals: 18,
            placeholder: String(rules.minOrder),
            hint:
              b && t
                ? `Margin ${dollars(t.equity)} · up to ${money(maxByMargin(t.equity, b.maxLeverage, b.mark, Math.abs(t.size), 0, b.tradeFee), 3)} ${rules.base} at ${fmtCap(maxLev)}`
                : `At least ${rules.minOrder} ${rules.base}, in steps of ${rules.step}`,
          },
        ]}
        check={(v) => {
          if (!b) return 'Loading the book…'
          const { size, plan } = openPlan(v)
          if (typeof size === 'string') return v.size ? size : undefined
          return plan?.refusal
        }}
        review={openReview}
        reviewSummary={(v) => {
          const { plan } = openPlan(v)
          if (!plan || !b) return 'the full review'
          const lev = t && t.equity > 0 ? (Math.abs(plan.sizeAfter) * b.mark) / t.equity : undefined
          return [`margin ${money(plan.requiredMargin)}`, lev ? fmtLeverage(lev) : undefined, 'position after'].filter(Boolean).join(', ')
        }}
        build={(v) => {
          const size = parseSize(v.size ?? '', rules)
          if (typeof size === 'string') return size
          return [call(`${v.side === 'sell' ? 'Short' : 'Long'} ${v.size} ${rules.base}`, 'open', [v.side !== 'sell', size])]
        }}
      >
        <SizeSlider
          size={st.openVals.size ?? ''}
          max={maxOpen}
          rule={rules}
          base={rules.base}
          onSize={(size) => st.setOpenVals({ ...st.openVals, size })}
          leverage={b ? { max: maxLev, note: capNote(b.maxLeverage, b.tradeFee), at: (n) => leverageAfter(n, b.mark, t?.equity, Math.abs(t?.size ?? 0) * b.mark) } : undefined}
          blocked={sideBlock(t?.size ?? 0, st.openVals.side !== 'sell')}
          limitBy={limit.by}
          emptyNote={emptyNote}
        />
        {preview && b && <OpenPreviewBar p={preview} mark={b.mark} fmt={d.fmt} long={openLong} />}
        {spreadLine}
      </ActionCard>
      {d.address && <DepositToggle label="Deposit margin">{deposit(false)}</DepositToggle>}
      </>
    ),
  }

  const close: TicketTab = {
    id: 'close',
    label: 'Close',
    content: !d.hasPosition ? (
      <div className="p-action">
        <h3 className="p-action-title">No position</h3>
        <p className="p-action-desc">Closing appears here once an order fills. Matched orders fill at once; queued ones fill when a trader or RISEx takes them.</p>
      </div>
    ) : (
      <>
        <div className="q-close-mode">
          <div className="p-scope" role="radiogroup" aria-label="How to close">
            {(
              [
                ['queue', 'Through the queue'],
                ['market', 'Now, at market'],
              ] as const
            ).map(([m, l]) => (
              <button key={m} type="button" role="radio" aria-checked={st.closeMode === m} className={st.closeMode === m ? 'active' : ''} onClick={() => st.setCloseMode(m)}>
                {l}
              </button>
            ))}
          </div>
          {st.closeMode === 'market' && (
            <div className="p-scope" role="radiogroup" aria-label="Slippage">
              {SLIPPAGES.map((s) => (
                <button key={s} type="button" role="radio" aria-checked={slipOf(st) === s} className={slipOf(st) === s ? 'active' : ''} onClick={() => st.setCloseVals({ ...st.closeVals, slip: String(s) })}>
                  {s * 100}%
                </button>
              ))}
            </div>
          )}
        </div>
        <ActionCard
          title={st.closeMode === 'queue' ? 'Close through the queue' : 'Close now'}
          testid="book-close"
          submit={st.closeMode === 'queue' ? 'Close' : 'Close now'}
          values={st.closeVals}
          onValues={st.setCloseVals}
          description={
            st.closeMode === 'queue'
              ? 'No slippage: matches waiting traders at the mid, and the rest waits on RISEx at the mid.'
              : 'Right now: trades on RISEx at the best price there. You pay the spread and the taker fee.'
          }
          fields={[
            {
              name: 'size',
              label: 'Size',
              kind: 'amount',
              token: rules.base,
              decimals: 18,
              balance: { value: parseUnits(d.plain(t!.size) || '0', 18), decimals: 18, label: 'Position' },
              over: 'More than your position',
            },
          ]}
          check={(v) => {
            const { size, plan } = closePlan(v)
            if (typeof size === 'string') return v.size ? size : undefined
            return plan?.refusal
          }}
          review={closeReview}
          build={(v) => {
            const { size, plan } = closePlan(v)
            if (typeof size === 'string') return size
            if (!plan || plan.refusal) return plan?.refusal ?? 'Loading the book…'
            if (st.closeMode === 'queue') return [call(`Close ${v.size} ${rules.base}`, 'close', [size])]
            if (!plan.price) return 'No price from RISEx yet.'
            return [call(`Close ${v.size} ${rules.base} now`, 'closeAtMarket', [size, worstPrice(plan.price, t!.size > 0, slipOf(st))])]
          }}
        />
      </>
    ),
  }

  const margin: TicketTab = {
    id: 'margin',
    label: 'Margin',
    content: (
      <>
        {deposit(false)}
        <ActionCard
          title="Withdraw margin"
          heading
          testid="book-withdraw"
          description="With a position or a waiting order, margin must stay above its value ÷ max leverage."
          submit="Withdraw"
          blocked={!t || t.collateral === 0 ? 'No margin to withdraw' : undefined}
          fields={[
            {
              name: 'amount',
              label: 'Amount',
              kind: 'amount',
              token: 'USDC',
              decimals: 6,
              balance: {
                value: rawMe ? (d.exposure > 0 ? parseUnits((Math.floor(Math.min(d.freeMargin, t!.collateral) * 1e6) / 1e6).toFixed(6), 6) : rawMe.collateral / 10n ** 12n) : undefined,
                decimals: 6,
                label: d.exposure > 0 ? 'Free' : 'Margin',
              },
              over: 'More than your free margin',
            },
          ]}
          build={(v) => {
            const a = amount(v.amount, USDC_DECIMALS, 'Amount')
            if (typeof a === 'string') return a
            return [call('Withdraw margin', 'withdrawMargin', [a])]
          }}
        />
      </>
    ),
  }
  return [trade, close, margin]
}

const slipOf = (st: SynTicketState) => Number(st.closeVals.slip ?? 0.005)

/** Position rows for the synthetic book, with Close and Close now that prefill the ticket. */
export function SyntheticPositions({ d, st }: { d: SyntheticDesk; st: SynTicketState }) {
  const { t, b } = d
  const prefill = (mode: 'queue' | 'market') => {
    st.setCloseMode(mode)
    st.setCloseVals({ ...st.closeVals, size: d.plain(t!.size) })
    st.setTab('close')
  }
  const rows =
    d.hasPosition && b && t
      ? [
          {
            key: d.market.slug,
            market: `${d.market.base} · synthetic`,
            long: t.size > 0,
            size: d.fmt(t.size),
            entry: money(t.entry),
            mark: money(b.mark),
            pnl: t.size * (b.mark - t.entry),
            extra: [positionValue(t.size, b.mark, t.equity, b.maxLeverage), d.liq ? `liq. ${money(d.liq)} (${liqDistance(d.liq, b?.mark)} away)` : 'no liquidation at this margin', t.filled !== 0 ? `${d.fmt(t.filled)} just filled on RISEx` : undefined].filter(Boolean).join(' · '),
            action: (
              <span className="t-row-actions">
                <button className="p-btn-sm" onClick={() => prefill('queue')}>
                  Close
                </button>
                <button className="p-btn-sm" onClick={() => prefill('market')}>
                  Close now
                </button>
              </span>
            ),
          },
        ]
      : []
  return <Positions testid="book-position" empty={!d.address ? 'Your synthetic book position shows here once a wallet is connected.' : d.hasOrder ? 'No position yet: your order is waiting.' : 'No open position in the synthetic book.'} rows={rows} />
}

/** The waiting order, with its place in the queue and a cancel. */
export function SyntheticOrders({ d }: { d: SyntheticDesk }) {
  const { t, b, queue, place } = d
  if (!d.hasOrder || !t || !b) return <p className="p-none" data-testid="book-order">{d.address ? 'No waiting order.' : 'Your waiting order shows here once a wallet is connected.'}</p>
  return (
    <div className="t-order" data-testid="book-order">
      <OrderStepper d={d} />
      <Rows
        rows={[
          ['Place in queue', place ? (place.position === 1 ? 'Front: fills first' : `#${place.position}, ${d.fmt(place.ahead)} ahead of you`) : queue ? `Beyond #${queue.entries.length}` : d.queueQ.isError ? '—' : <Skel />],
          ['Resting price', b.restingPrice ? `${dollars(b.restingPrice)}` : 'No RISEx order: waits for a trader on the other side'],
        ]}
      />
      <Bare>
        <ActionCard title="Cancel order" testid="book-cancel" submit="Cancel waiting order" fields={[]} build={() => [bookCall('Cancel waiting order', 'cancelQueued', [], d.spec!.address)]} />
      </Bare>
    </div>
  )
}

/**
 * The book's own recent fills as a narrow list for the order book's Trades tab: every trader's, newest first, with the
 * block each landed in (these fills happen on the synthetic book, not on RISEx's feed). A queue match is one row, a
 * simulated trader's fill is marked, so the list neither doubles trades nor passes bot trades off as other people's.
 */
export function BookTrades({ d }: { d: SyntheticDesk }) {
  const sims = useSimWallets()
  const q = useFills(undefined, d.spec?.address, 40)
  const items = q.data?.items ?? []
  return (
    <div data-testid="book-trades">
      <div className="book-row book-columns">
        <span>Price</span>
        <span>Size {d.spec?.base ?? ''}</span>
        <span>Block</span>
      </div>
      {q.isLoading ? (
        <p className="chart-empty" role="status">
          Loading the book’s fills…
        </p>
      ) : q.isError && !items.length ? (
        <p className="chart-empty" role="status">
          Could not read the book’s fills.{' '}
          <button type="button" className="p-btn-sm" onClick={() => void q.refetch()}>
            Retry
          </button>
        </p>
      ) : !items.length ? (
        <p className="chart-empty" role="status">
          No fills on this book yet.
        </p>
      ) : (
        <BookTradeRows items={items} sims={sims} digits={d.digits} />
      )}
      <p className="labs-note" data-testid="book-trades-source">
        {bookSourceWords(q.data, 'Fills on the synthetic book, from the Dojima indexer.')}
      </p>
    </div>
  )
}

/** Recent fills: the trader's own once connected, how each filled (matched, RISEx, at market). */
export function SyntheticFills({ d }: { d: SyntheticDesk }) {
  const me = d.address
  const sims = useSimWallets()
  const q = useFills(me, d.spec?.address)
  const items = q.data?.items ?? []
  return (
    <div data-testid="book-fills">
      {q.isLoading ? (
        <Rows rows={[['Fills', <Skel />]]} />
      ) : q.isError && !items.length ? (
        <div className="notice notice-bad">
          Could not read fills.{' '}
          <button type="button" className="p-btn-sm" onClick={() => void q.refetch()}>
            Retry
          </button>
        </div>
      ) : !items.length ? (
        <div data-testid="fills-empty">
          <Empty title={q.data?.source === 'chain' ? `No fills ${me ? 'from your wallet ' : ''}in the last 80 minutes` : me ? 'No fills from your wallet yet' : 'No fills on this book yet'}>
            {me
              ? 'A fill shows here when your order matches a waiting trader, RISEx fills the resting order, or you close at market: its price, how it filled, the P&L on a close and the fees.'
              : 'Connect a wallet to see only your own fills.'}
          </Empty>
        </div>
      ) : (
        <div className="p-table-wrap">
          <table className="p-table">
            <thead>
              <tr>
                <th>Fill</th>
                <th>Price</th>
                <th>How</th>
                <th>P&amp;L</th>
                <th title="Fee on order size, plus the win fee on a closing gain">Fees</th>
                <th aria-label="Transaction" />
              </tr>
            </thead>
            <tbody>
              {items.map((i) => {
                const delta = Number(i.fill.sizeDelta) / 1e18
                const pnl = Number(i.fill.realizedPnl) / 1e18
                const fee = Number(i.fill.fee) / 1e18
                const closing = Number(i.fill.newSize) === 0 || Math.sign(Number(i.fill.newSize)) !== Math.sign(delta)
                return (
                  <tr key={i.id}>
                    <td>
                      <span className={`p-sidetag ${delta > 0 ? 'long' : 'short'}`}>{delta > 0 ? 'Buy' : 'Sell'}</span> {d.fmt(delta)}
                      {!me && i.account && (
                        <div className="p-sub mono">
                          {shortAddr(i.account as Address)}
                          {isSim(sims, i.account) && <em className="t-sim">simulated</em>}
                        </div>
                      )}
                    </td>
                    <td>{money(Number(i.fill.price) / 1e18)}</td>
                    <td>{FILL_SOURCE[i.fill.source] ?? i.fill.source}</td>
                    <td className={closing ? (pnl >= 0 ? 'up' : 'down') : ''}>{closing ? `${pnl >= 0 ? '+' : ''}${money(pnl)}` : '—'}</td>
                    <td>{fee > 0 ? money(fee) : '—'}</td>
                    <td className="p-act">
                      <a className="mono" href={explorerTestnetTx(i.tx)} target="_blank" rel="noreferrer">
                        #{i.block.toLocaleString('en-US')} ↗
                      </a>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="labs-note" data-testid="fills-source">
        {bookSourceWords(q.data, 'Full history from the Dojima indexer.')}
      </p>
    </div>
  )
}
