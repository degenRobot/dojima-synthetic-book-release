/**
 * Focus mode for the synthetic book: the live mark fills the page as a tick-by-tick line, with the open position's
 * entry, liquidation price, the mark with the P&L if it closed now, and the price where P&L reaches +100% of margin.
 * A compact ticket sits at the bottom when there is no position; with one, a single bar shows the live P&L and a Close
 * button. Every figure comes from the same reads as the normal Trade page; nothing is shown that the chain or the
 * backend did not return. Sends go through the usual action cards, so the local key's confirm step applies.
 */
import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { openWalletPicker } from '../components/Wallet'
import { useSize } from '../market/useSize'
import { useBookHistory } from './bookHistory'
import { bookCall, liquidationPrice, planCloseAtMarket, planOpen, worstPrice, type TraderState } from './book'
import { approveUsdc } from '../kit/market'
import { explorerTestnetTx } from '../kit/onchain'
import { ActionCard, Review, type ReviewLine } from '../kit/ticket'
import { Bare } from '../kit/ui'
import { historyCtx, useDismissed } from './LifecycleViews'
import { STATE, blocksAgo, buildHistory, lastLiquidation } from './lifecycle'
import { recentChainMarks } from './cardPathData'
import { SynPnlCard } from './LivePnl'
import { liveStatus, markSamples, useLiveMark } from './liveMark'
import { chartRange, depositFor, netPnlAt, placeLines, sizeFor, targetPrice, type FocusLine } from './focusMath'
import { closedPositionCard } from './synCard'
import { dollars, effectiveLeverage, fmtLeverage, leverageAfter, signedDollars } from './sizing'
import type { SyntheticDesk } from './synthetic'

const FOCUS_KEY = 'dojima:trade:focus'
/** Focus is opt-in and remembered in this browser. */
export function useFocus(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(FOCUS_KEY) === '1'
    } catch {
      return false
    }
  })
  return [
    on,
    (v) => {
      setOn(v)
      try {
        localStorage.setItem(FOCUS_KEY, v ? '1' : '0')
      } catch {
        /* storage blocked: focus lasts for this visit */
      }
    },
  ]
}

const price = (n: number | undefined, d = 2) => (n === undefined ? '—' : n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }))
const WINDOW_S = 15 * 60

type Pt = { t: number; v: number }

/**
 * The live mark as a series: this visit's samples for the book, then one point per fresh read. `seed` is the book's
 * mark over the 15 minutes before, read at past blocks every 15 s or so, so a fresh visit draws a line rather than a
 * few seconds of noise; it is drawn apart from the live ticks.
 */
function useMarkSeries(d: SyntheticDesk) {
  const book = d.spec?.address
  const seedQ = useQuery({
    enabled: !!book,
    queryKey: ['labs', 'focus-seed', book],
    queryFn: () => recentChainMarks(book!, WINDOW_S, 60),
    staleTime: Infinity,
    gcTime: 5 * 60_000,
    retry: 1,
  })
  const live = useLiveMark(d.spec?.address, d.market.id, d.address, true)
  const [series, setSeries] = useState<{ t: number; v: number }[]>(() => markSamples(d.spec?.address).slice(-2000).map((p) => ({ t: p.time, v: p.value })))
  useEffect(() => {
    if (live.mark === undefined || live.at === undefined) return
    const t = live.at / 1000
    setSeries((s) => {
      const last = s[s.length - 1]
      if (last && last.t >= t) return s
      const next = [...s, { t, v: live.mark! }]
      const cut = t - WINDOW_S
      return next[0].t < cut ? next.filter((p) => p.t >= cut) : next
    })
  }, [live.mark, live.at])
  const first = series[0]?.t ?? Date.now() / 1000
  const seed: Pt[] = (seedQ.data ?? []).filter((p) => p.time < first).map((p) => ({ t: p.time, v: p.value }))
  return { live, series, seed }
}

export function FocusDesk({ d, onExit }: { d: SyntheticDesk; onExit: () => void }) {
  const { t, b } = d
  const { live, series, seed } = useMarkSeries(d)
  const [dock, dockDims] = useSize<HTMLDivElement>()
  const status = liveStatus(live)
  const mark = status.fresh ? live.mark : b?.mark
  const decimals = d.market.base === 'BTC' ? 1 : 2

  // When the position opened in this visit: the marker on the line, and a short note over the chart.
  const [openedAt, setOpenedAt] = useState<number>()
  const [opened, setOpened] = useState<string>()
  const had = useRef(d.hasPosition)
  const [closedAt, setClosedAt] = useState<number>()
  // The position as last seen open in focus: entry and liquidation price for the liquidated card.
  const lastPos = useRef<{ entry: number; liq?: number; size: number }>(undefined)
  useEffect(() => {
    if (d.hasPosition && !had.current && t) {
      setOpenedAt(Date.now() / 1000)
      setOpened(`${t.size > 0 ? 'Long' : 'Short'} ${d.fmt(t.size)} opened at ${price(t.entry, decimals)}`)
      const id = window.setTimeout(() => setOpened(undefined), 1600)
      had.current = true
      return () => window.clearTimeout(id)
    }
    if (!d.hasPosition && had.current) {
      had.current = false
      setOpenedAt(undefined)
      setClosedAt(Date.now() / 1000)
    }
  }, [d.hasPosition, t, d, decimals])

  const pnl = t && d.hasPosition && mark !== undefined && b ? netPnlAt(t.size, t.entry, mark, b.tradeFee, b.winFee) : undefined
  const pct = pnl !== undefined && t && t.collateral > 0 ? pnl / t.collateral : undefined
  const lines: FocusLine[] = []
  if (t && b && d.hasPosition && mark !== undefined) {
    lines.push({ key: 'entry', price: t.entry, label: `Entry ${price(t.entry, decimals)}`, tone: 'entry' })
    const liq = liquidationPrice(t.size, t.entry, t.collateral, b.maintenance)
    if (liq) lines.push({ key: 'liq', price: liq, label: `Liquidation ${price(liq, decimals)}`, tone: 'liq' })
    lastPos.current = { entry: t.entry, liq, size: t.size }
    const target = targetPrice(t.size, t.entry, t.collateral, b.tradeFee, b.winFee)
    if (target) lines.push({ key: 'target', price: target, label: `+100% of margin ${price(target, decimals)}`, tone: 'target' })
    lines.push({ key: 'mark', price: mark, label: `Close now ${signedDollars(pnl)}`, tone: 'mark' })
  }

  return (
    <div className="f-desk" data-testid="focus-desk">
      <div className="f-top">
        <span className="f-market">
          <strong>{d.market.base}-PERP</strong> <span className="fine">synthetic</span>
        </span>
        <strong className="f-price" data-testid="focus-mark">
          {price(mark, decimals)}
        </strong>
        <span className={`f-live ${status.live ? 'on' : ''}`} title={status.title}>
          {status.label}
        </span>
        <span className="f-fig">
          <span className="fine">Equity</span> {t ? dollars(t.equity) : '—'}
        </span>
        <span className="f-fig">
          <span className="fine">Available</span> {t ? dollars(d.freeMargin) : '—'}
        </span>
        <button type="button" className="p-btn-sm f-exit" onClick={onExit} data-testid="focus-exit">
          Exit focus
        </button>
      </div>
      <FocusChart series={series} seed={seed} lines={lines} mark={mark} openedAt={openedAt} entry={t?.entry} decimals={decimals} inset={dockDims.height ? dockDims.height + 20 : 0} />
      {opened && (
        <div className="f-opened" role="status" data-testid="focus-opened">
          {opened}
        </div>
      )}
      <div className="f-dock" ref={dock}>
        {d.hasPosition && t ? <PositionBar d={d} pnl={pnl} pct={pct} /> : <FocusLiquidated d={d} last={lastPos.current} decimals={decimals} fallback={<CompactTicket d={d} mark={mark} />} />}
      </div>
      {closedAt !== undefined && <ClosedCard d={d} since={closedAt} onDone={() => setClosedAt(undefined)} />}
    </div>
  )
}

/** The mark as a line over the last minutes, the position's lines across it, and the opened marker. */
function FocusChart({
  series,
  seed,
  lines,
  mark,
  openedAt,
  entry,
  decimals,
  inset,
}: {
  series: Pt[]
  seed: Pt[]
  lines: FocusLine[]
  mark?: number
  openedAt?: number
  entry?: number
  decimals: number
  /** Height the dock covers at the bottom: the line is drawn above it, so the newest point is never hidden. */
  inset: number
}) {
  const [box, dims] = useSize<HTMLDivElement>()
  const AXIS = 76
  const w = Math.max(0, dims.width - AXIS)
  const h = Math.max(0, dims.height)
  const pts = series.length ? series : mark !== undefined ? [{ t: Date.now() / 1000, v: mark }] : []
  const view = useMemo(() => (mark === undefined ? undefined : chartRange([...seed, ...pts].map((p) => p.v), lines, mark)), [seed, pts, lines, mark])
  if (!view || !pts.length) return <div ref={box} className="f-chart" data-testid="focus-chart" />
  const { lo, hi } = view
  const t1 = pts[pts.length - 1].t
  const t0 = Math.min(seed[0]?.t ?? pts[0].t, pts[0].t, t1 - 60)
  // The newest point sits a little in from the right edge, so the mark's label has room.
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * (w * 0.86)
  // Leave the dock's height clear at the bottom, but keep at least half the chart for the line.
  const bottom = Math.min(inset, h * 0.6)
  const plot = Math.max(40, h - bottom)
  const y = (v: number) => 8 + ((hi - v) / (hi - lo)) * (plot - 16)
  const line = (ps: Pt[]) => ps.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ')
  const path = line(pts)
  // The seed runs into the first live point, so the two lines join.
  const seedPath = seed.length ? line([...seed, pts[0]]) : ''
  // The fill runs under the whole line, seed included, down to the bottom of the plot.
  const all = seed.length ? [...seed, ...pts] : pts
  const area = `${line(all)} L${x(t1).toFixed(1)},${plot} L${x(all[0].t).toFixed(1)},${plot} Z`
  const pinTop = seed.length ? 38 : 20
  const placed = placeLines(lines, lo, hi)
  const ticks = Array.from({ length: 5 }, (_, i) => lo + ((hi - lo) * (i + 0.5)) / 5)
  return (
    <div ref={box} className="f-chart" data-testid="focus-chart">
      {dims.width > 0 && (
        <svg width={dims.width} height={h} role="img" aria-label={`Live mark ${price(mark, decimals)}`}>
          {ticks.map((v) => (
            <text key={v} className="chart-tick" x={w + 10} y={y(v) + 4}>
              {price(v, decimals)}
            </text>
          ))}
          {seedPath && <path d={seedPath} className="f-line-seed" fill="none" data-testid="focus-seed" />}
          <path d={area} className="f-area" />
          <path d={path} className="f-line" fill="none" />
          {seed.length > 0 && (
            <text className="f-legend" x={10} y={18}>
              Dotted: the book’s mark read from chain every ~15 s · solid: live
            </text>
          )}
          {placed
            .filter((l) => !l.pinned)
            .map((l) => (
              <g key={l.key} className={`f-hl f-hl-${l.tone}`} data-testid={`focus-line-${l.key}`}>
                <line x1={0} x2={w} y1={y(l.price)} y2={y(l.price)} />
                <text x={l.tone === 'mark' ? w - 8 : 10} y={y(l.price) + (l.tone === 'mark' ? 18 : -6)} textAnchor={l.tone === 'mark' ? 'end' : 'start'}>
                  {l.label}
                </text>
              </g>
            ))}
          {placed
            .filter((l) => l.pinned)
            .map((l, i) => (
              <text key={l.key} className={`f-pin f-hl-${l.tone}`} x={10} y={l.pinned === 'top' ? pinTop + i * 16 : plot - 10 - i * 16} data-testid={`focus-line-${l.key}`}>
                {l.pinned === 'top' ? '↑' : '↓'} {l.label}
              </text>
            ))}
          {mark !== undefined && <circle className="f-dot" cx={x(t1)} cy={y(mark)} r={4} />}
          {openedAt !== undefined && entry !== undefined && openedAt >= t0 && (
            <g className="f-opened-mark" data-testid="focus-opened-mark">
              <line x1={x(openedAt)} x2={x(openedAt)} y1={0} y2={h} />
              <circle cx={x(openedAt)} cy={y(entry)} r={6} />
            </g>
          )}
        </svg>
      )}
    </div>
  )
}

const PRESETS = [1, 5, 10, 25]

/** No position: margin presets, a leverage slider to the book's maximum, and Long / Short. */
function CompactTicket({ d, mark }: { d: SyntheticDesk; mark?: number }) {
  const { b, t, rules, spec } = d
  const maxLev = b ? Math.floor(effectiveLeverage(b.maxLeverage, b.tradeFee)) : 0
  const [margin, setMargin] = useState(5)
  const [lev, setLev] = useState<number>()
  const leverage = Math.min(lev ?? maxLev, maxLev)
  const size = mark && b ? sizeFor(margin, leverage, mark, rules.step, rules.minOrder) : undefined
  const deposit = depositFor(margin, d.freeMargin)
  const equityAfter = (t?.equity ?? 0) + deposit
  const levAfter = size && mark ? leverageAfter(size, mark, equityAfter) : undefined
  // The normal ticket's plan, for the trader as they will be after the deposit: price, matching, liquidation, refusal.
  const after: TraderState = t
    ? { ...t, equity: t.equity + deposit, collateral: t.collateral + deposit }
    : ({ size: 0, entry: 0, collateral: deposit, equity: deposit, waiting: 0, filled: 0, shares: 0, settledSize: 0 } as TraderState)
  const plan = (long: boolean) => (b && size ? planOpen(b, after, long, size, rules) : undefined)
  // One review for both sides: what is the same once, what differs (fills, price, liquidation) per side.
  const review = (): ReviewLine[] | null => {
    const pl = plan(true)
    const ps = plan(false)
    if (!pl || !ps || !size || !mark || !b) return null
    const fills = (p: NonNullable<typeof pl>) =>
      p.match > 0 ? `${d.fmt(p.match)} now with waiting traders${p.wait > 0 ? `, ${d.fmt(p.wait)} rests on RISEx at the mid` : ''}` : 'rests on RISEx at the mid until it fills'
    const dp = d.market.base === 'BTC' ? 1 : 2
    return [
      ['Order', `${d.fmt(size)} · ${dollars(size * mark)}`],
      ...(deposit > 0 ? ([['Deposits first', `${dollars(deposit)} of margin from your wallet`]] as ReviewLine[]) : []),
      ['Leverage', `${fmtLeverage(levAfter)} (position value ÷ equity)`],
      ['Long', `${fills(pl)} · about ${pl.price ? dollars(pl.price) : '—'} · liquidation ${price(pl.liquidation, dp)}`],
      ['Short', `${fills(ps)} · about ${ps.price ? dollars(ps.price) : '—'} · liquidation ${price(ps.liquidation, dp)}`],
      ['Fee', `${Number((b.tradeFee * 100).toFixed(4))}% of order value · about ${dollars(pl.fee)}`],
    ]
  }
  const lines = review()
  const summary = () => (size ? `${d.fmt(size)}, ${fmtLeverage(levAfter)}${deposit > 0 ? `, deposits ${dollars(deposit)}` : ''}` : 'details')
  const build = (long: boolean) => () => {
    if (!spec || !d.address) return 'Connect a wallet first.'
    if (!size) return `Under the ${rules.minOrder} ${rules.base} minimum: more margin or leverage`
    const steps = []
    if (deposit > 0) {
      const units = BigInt(Math.round(deposit * 1e6))
      steps.push(approveUsdc(d.address, spec.address, units, 'margin'), bookCall('Deposit margin', 'depositMargin', [units], spec.address))
    }
    steps.push(bookCall(`${long ? 'Long' : 'Short'} ${d.fmt(size)}`, 'open', [long, BigInt(Math.round(size / rules.step)) * BigInt(Math.round(rules.step * 1e18))], spec.address))
    return steps
  }
  return (
    <div className="f-ticket" data-testid="focus-ticket">
      <div className="f-ticket-row">
        <div className="f-group" role="radiogroup" aria-label="Margin">
          <span className="fine">Margin</span>
          <button type="button" onClick={() => setMargin((m) => Math.max(1, Math.round(m / 2)))} aria-label="Half the margin">
            ½
          </button>
          {PRESETS.map((m) => (
            <button key={m} type="button" role="radio" aria-checked={margin === m} className={margin === m ? 'active' : ''} onClick={() => setMargin(m)}>
              ${m}
            </button>
          ))}
          <button type="button" onClick={() => setMargin((m) => m * 2)} aria-label="Double the margin">
            ×2
          </button>
          <strong className="f-amount" data-testid="focus-margin">
            {dollars(margin, margin < 10 ? 2 : 0)}
          </strong>
        </div>
        <label className="f-group f-lev">
          <span className="fine">Leverage</span>
          <input type="range" min={1} max={Math.max(1, maxLev)} value={leverage} onChange={(e) => setLev(Number(e.target.value))} aria-label="Leverage" />
          <strong className="f-amount" data-testid="focus-leverage">
            {leverage}×
          </strong>
        </label>
      </div>
      <p className="fine f-ticket-note">
        {size && mark ? `${d.fmt(size)} · ${dollars(size * mark)} at the mark${deposit > 0 ? ` · deposits ${dollars(deposit)} first` : ''}` : `Under the ${rules.minOrder} ${rules.base} minimum order`}
      </p>
      {lines && (
        <details className="p-review-fold f-details" data-testid="focus-details">
          <summary>Details · {summary()}</summary>
          <Review lines={lines} />
        </details>
      )}
      {!d.address ? (
        // No wallet: the two sides as labels, and one way to connect.
        <>
          <div className="f-sides">
            <button type="button" className="btn btn-primary f-side-btn f-long" disabled data-testid="focus-long">
              Long {rules.base}
            </button>
            <button type="button" className="btn btn-primary f-side-btn f-short" disabled data-testid="focus-short">
              Short {rules.base}
            </button>
          </div>
          <button type="button" className="p-btn-sm f-connect" onClick={() => openWalletPicker()} data-testid="focus-connect">
            Connect a wallet to trade
          </button>
        </>
      ) : (
        <div className="f-sides">
          <div className="f-side f-long">
            <Bare>
              <ActionCard title={`Long ${rules.base}`} testid="focus-long" submit={`Long ${rules.base}`} fields={[]} blocked={!size ? 'Too small' : plan(true)?.refusal} build={build(true)} />
            </Bare>
          </div>
          <div className="f-side f-short">
            <Bare>
              <ActionCard title={`Short ${rules.base}`} testid="focus-short" submit={`Short ${rules.base}`} fields={[]} blocked={!size ? 'Too small' : plan(false)?.refusal} build={build(false)} />
            </Bare>
          </div>
        </div>
      )}
    </div>
  )
}

/** A position is open: its live P&L after fees, in dollars and as a share of margin, and a Close button. */
function PositionBar({ d, pnl, pct }: { d: SyntheticDesk; pnl?: number; pct?: number }) {
  const { t, b, spec, rules } = d
  if (!t || !b || !spec) return null
  const size = Math.abs(t.size)
  const plan = planCloseAtMarket(b, t, size, d.venue?.bids ?? [], d.venue?.asks ?? [], rules)
  const units = BigInt(Math.round(size / rules.step)) * BigInt(Math.round(rules.step * 1e18))
  return (
    <div className="f-bar" data-testid="focus-position">
      <span className="fine">Estimated P&amp;L</span>
      <strong className={`f-pnl ${pnl !== undefined && pnl >= 0 ? 'up' : 'down'}`} data-testid="focus-pnl">
        {signedDollars(pnl)}
      </strong>
      {pct !== undefined && (
        <span className={pct >= 0 ? 'up' : 'down'}>
          ({pct >= 0 ? '+' : '−'}
          {Math.abs(pct * 100).toFixed(1)}%)
        </span>
      )}
      <Bare>
      <ActionCard
        title="Close"
        testid="focus-close"
        submit="Close"
        fields={[]}
        blocked={plan.refusal}
        review={() => [
          ['Closes', `${d.fmt(t.size)} at market on RISEx`],
          ['Estimated price', plan.price ? dollars(plan.price) : '—'],
        ]}
        reviewSummary={() => `${d.fmt(t.size)} at market`}
        build={() => (plan.price ? [bookCall(`Close ${d.fmt(t.size)} now`, 'closeAtMarket', [units, worstPrice(plan.price, t.size > 0, 0.005)], spec.address)] : 'No price from RISEx yet.')}
      />
      </Bare>
    </div>
  )
}

/** After a close: the P&L card for it, from the book's history once it lands, with Trade again. */
function ClosedCard({ d, since, onDone }: { d: SyntheticDesk; since: number; onDone: () => void }) {
  const q = useBookHistory(d.address, d.spec?.address)
  const data = q.data
  // History refreshes on its own; ask again a few times so the card follows the close quickly.
  useEffect(() => {
    const id = window.setInterval(() => void q.refetch(), 3000)
    const stop = window.setTimeout(() => window.clearInterval(id), 45_000)
    return () => (window.clearInterval(id), window.clearTimeout(stop))
  }, [q])
  if (!data || !d.address) return null
  const rows = buildHistory(data.items, d.address, { size: d.fmt, price: (n) => price(n), minOrder: d.rules.minOrder }, historyCtx(d, data))
  const row = rows.find((r) => r.state === STATE.closed || r.state === STATE.liquidated)
  // A liquidation shows in the dock instead (FocusLiquidated), from the same data as the book's liquidation notice.
  if (!row || row.state === STATE.liquidated || (data.head && since && data.head - row.block > 120)) return null
  const model = closedPositionCard({
    asset: d.market.base,
    priceDecimals: d.market.base === 'BTC' ? 1 : 2,
    items: data.items,
    tx: row.tx,
    liquidated: false,
    complete: data.complete,
    tradeFee: d.b?.tradeFee ?? 0,
    winFee: d.b?.winFee ?? 0,
  })
  if (!model) return null
  return (
    <SynPnlCard
      base={model}
      marketId={d.market.id}
      book={d.spec?.address}
      onClose={onDone}
      extra={
        <button type="button" className="btn btn-primary" onClick={onDone} data-testid="focus-trade-again">
          Trade again
        </button>
      }
    />
  )
}

/**
 * The position was liquidated: in place of the ticket, what happened, from the same history data as the normal page's
 * liquidation notice (side, size, price, what the margin paid, what is left), with the entry and liquidation price,
 * the P&L card when the history holds the whole round trip, and Trade again. It shows once per liquidation: Trade
 * again marks it seen here and on the normal page, as the notice's Dismiss does.
 */
function FocusLiquidated({ d, last, decimals, fallback }: { d: SyntheticDesk; last?: { entry: number; liq?: number; size: number }; decimals: number; fallback: ReactNode }) {
  const q = useBookHistory(d.address, d.spec?.address)
  const [seen, dismiss] = useDismissed()
  const [card, setCard] = useState(false)
  const data = q.data
  const l = data && d.address ? lastLiquidation(data.items, d.address, historyCtx(d, data)) : undefined
  if (!l || seen === l.id || !data) return <>{fallback}</>
  const model = closedPositionCard({
    asset: d.market.base,
    priceDecimals: decimals,
    items: data.items,
    tx: l.tx,
    liquidated: true,
    complete: data.complete,
    tradeFee: d.b?.tradeFee ?? 0,
    winFee: d.b?.winFee ?? 0,
  })
  // The position seen open in focus is this one when side and size agree.
  const same = last && last.size > 0 === l.long && Math.abs(Math.abs(last.size) - l.size) < 1e-9 ? last : undefined
  const entry = model?.entryPrice ?? same?.entry
  const left = l.marginAfter ?? d.t?.collateral
  const when = blocksAgo(l.block, data.head)
  const rows: ReviewLine[] = [
    ...(entry !== undefined ? ([['Entry', price(entry, decimals)]] as ReviewLine[]) : []),
    ...(same?.liq !== undefined ? ([['Liquidation price', price(same.liq, decimals)]] as ReviewLine[]) : []),
    ...(l.price !== undefined ? ([['Closed at', price(l.price, decimals)]] as ReviewLine[]) : []),
    ['Margin lost', `${dollars(l.lost)}${l.reward > 0 ? ` (liquidator reward ${dollars(l.reward)} included)` : ''}`],
    ...(l.badDebt > 0 ? ([['Covered by the pool', dollars(l.badDebt)]] as ReviewLine[]) : []),
    ...(left !== undefined ? ([['Left in the book', dollars(left)]] as ReviewLine[]) : []),
  ]
  return (
    <div className="f-bar f-liquidated" role="alert" data-testid="focus-liquidated">
      <div className="f-liq-head">
        <strong className="down">
          Liquidated{when ? `, ${when}` : ''}: {l.long ? 'long' : 'short'} {d.fmt(l.size)}
        </strong>
        <span className="fine">Mark reached the liquidation price, so the book closed the position{l.queued ? ' through the queue' : ' on RISEx at market'}.</span>
      </div>
      <Review lines={rows} />
      <div className="f-liq-actions">
        <a className="p-btn-sm" href={explorerTestnetTx(l.tx)} target="_blank" rel="noreferrer">
          Transaction ↗
        </a>
        {model && (
          <button type="button" className="p-btn-sm" onClick={() => setCard(true)} data-testid="focus-liq-card">
            P&amp;L card
          </button>
        )}
        <button type="button" className="btn btn-primary" onClick={() => dismiss(l.id)} data-testid="focus-trade-again">
          Trade again
        </button>
      </div>
      {card && model && <SynPnlCard base={model} marketId={d.market.id} book={d.spec?.address} onClose={() => setCard(false)} />}
    </div>
  )
}
