/**
 * The synthetic ticket's pre-trade preview and the queue panel's capacity meter, kept free of React so the numbers
 * are tested on their own. Both read the same book state and limits the ticket already uses (`planOpen`, `openRoom`).
 */
import { openRoom, planOpen, type BookState, type OpenPlan, type SizeRules, type TraderState } from './book'

export type OpenPreview = {
  size: number
  /** Matched now against waiting traders on the other side, at the RISEx mid. */
  match: number
  /** Left in the queue after the match. */
  wait: number
  /** The waiting part becomes a RISEx order (at least the minimum order); otherwise it waits for a trader. */
  rests: boolean
  price?: number
  fee: number
  liquidation?: number
  /** The trader's margin is known (a wallet is connected and read), so no liquidation price means none at this margin. */
  hasMargin: boolean
  /** "shorts" for a long, "longs" for a short: who the order matches. */
  other: 'shorts' | 'longs'
  /** The contract's reason it would refuse, as the button says it. Without a wallet the margin reason is left out. */
  refusal?: string
}

/** What an open of `size` would do now, for the bar under the size field. */
export function openPreview(b: BookState, t: TraderState | undefined, long: boolean, size: number, rules: SizeRules, connected: boolean): OpenPreview | undefined {
  if (!(size > 0)) return undefined
  const plan = planOpen(b, t, long, size, rules)
  const marginOnly = plan.refusal === 'Not enough margin: deposit first'
  return {
    size,
    match: plan.match,
    wait: plan.wait,
    rests: plan.rests,
    price: plan.price,
    fee: plan.fee,
    liquidation: plan.liquidation,
    hasMargin: connected && !!t,
    other: long ? 'shorts' : 'longs',
    refusal: !connected && marginOnly ? undefined : plan.refusal,
  }
}

export type SideCapacity = {
  long: boolean
  /** Open interest on the side, RISEx fills not yet settled counted in. */
  open: number
  /** Waiting in the queue on the side. */
  waiting: number
  cap: number
  /** The most a new order on this side can be now. */
  room: number
  /** The limit that sets `room`. */
  by: 'side cap' | 'pool cover'
}

export type Capacity = {
  sides: [SideCapacity, SideCapacity]
  /** The largest side the pool can back: pool value ÷ (mark × cover ratio). Infinity when the book sets no cover. */
  coverMax: number
  /** The bars' full width: the tighter limit with some air (both limits when they are close), never less than what is drawn. */
  scale: number
  /** The pool cover is tighter than the side cap on both sides. */
  coverBinds: boolean
  /** The pool already backs less than the larger side: no new position can open. */
  short: boolean
  /** Below this pool value the cover becomes the tighter limit. */
  coverTakesOverBelow: number
  /** Why no bars: new positions are paused, or RISEx's price is too far from mark. */
  halted?: string
}

const round = (n: number) => Math.round(n * 1e9) / 1e9

/** Both sides' room on the book, drawn against the tighter of the side cap and the pool cover. */
export function capacityView(b: BookState, rules: SizeRules): Capacity {
  const side = (long: boolean): SideCapacity => {
    const sign = long ? 1 : -1
    const r = openRoom(b, long, rules)
    return {
      long,
      open: round((long ? b.longOI : b.shortOI) + (b.queueSide === sign ? b.unsettled : 0)),
      waiting: b.queueSide === sign ? b.waiting : 0,
      cap: r.sideCap,
      room: Math.min(r.sideRoom, r.coverRoom),
      by: r.coverRoom < r.sideRoom ? 'pool cover' : 'side cap',
    }
  }
  const sides: [SideCapacity, SideCapacity] = [side(true), side(false)]
  const coverMax = b.mark > 0 && b.poolCover > 0 ? b.poolValue / (b.mark * b.poolCover) : Infinity
  const capMax = Math.max(b.maxLongOI, b.maxShortOI)
  const tighter = Math.min(capMax, coverMax)
  const looser = Math.max(capMax, coverMax)
  const drawn = Math.max(...sides.map((s) => s.open + s.waiting))
  const larger = Math.max(sides[0].open, sides[1].open)
  const far = b.mid !== undefined && b.mark > 0 && Math.abs(b.mid - b.mark) / b.mark > b.maxMidMark
  return {
    sides,
    coverMax,
    // Both limits on the scale when the looser one is close (20 ETH cap, 28.8 ETH cover: 0–30); else the tighter.
    scale: Math.max(tighter * 1.2, Number.isFinite(looser) && looser <= tighter * 1.6 ? looser * 1.05 : 0, drawn, rules.minOrder),
    coverBinds: coverMax < capMax,
    short: larger > coverMax + 1e-12,
    coverTakesOverBelow: capMax * b.mark * b.poolCover,
    halted: b.opensPaused ? 'New positions are paused on this book.' : far ? 'RISEx’s price is too far from mark: new orders wait until it comes back.' : undefined,
  }
}

/** Percent of `scale`, clamped to the bar. */
export const pctOf = (v: number, scale: number) => (scale > 0 && Number.isFinite(v) ? Math.min(100, Math.max(0, (v / scale) * 100)) : 0)

export type LiqLine = { price: number; label: string; tone: 'liq' }

/**
 * The chart's liquidation lines: the open position's always, and the typed order's only when the book would accept
 * it (a refused order, such as a short typed against a long, has no liquidation price to show).
 */
export function liqLines(positionLiq: number | undefined, plan: OpenPlan | undefined): LiqLine[] {
  const preview = plan && !plan.refusal ? plan.liquidation : undefined
  return [
    ...(positionLiq ? [{ price: positionLiq, label: 'Liq', tone: 'liq' as const }] : []),
    ...(preview && Math.abs(preview - (positionLiq ?? 0)) > 1e-9 ? [{ price: preview, label: 'Liq (preview)', tone: 'liq' as const }] : []),
  ]
}
