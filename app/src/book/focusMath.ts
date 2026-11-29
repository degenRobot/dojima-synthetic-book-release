/**
 * The numbers behind the Trade page's focus mode, free of React so they are tested. Same definitions as the rest of
 * the page: P&L after the book's fee on order size and its fee on profit (as the P&L card counts them), leverage as
 * position value over equity, the liquidation price from the book's maintenance (experiments/book.ts).
 */

/**
 * P&L if the position closed at `price`: the move, less the fee on order size at that price, less the fee on a
 * profit. `size` is signed (long positive).
 */
export function netPnlAt(size: number, entry: number, price: number, tradeFee: number, winFee: number) {
  const gross = size * (price - entry)
  return gross - Math.abs(size) * price * tradeFee - (gross > 0 ? gross * winFee : 0)
}

/**
 * The price at which closing would return `multiple` × margin after fees (1 is "+100% of margin"), or undefined when
 * no positive price does. Solves netPnlAt(size, entry, P) = multiple × margin on the profit side.
 */
export function targetPrice(size: number, entry: number, margin: number, tradeFee: number, winFee: number, multiple = 1) {
  if (size === 0 || !(margin > 0)) return undefined
  const s = Math.abs(size)
  const want = margin * multiple
  const keep = 1 - winFee
  // Long: s(P − E)(1 − w) − sPf = M → P = (M + sE(1 − w)) / (s(1 − w − f)).
  // Short: s(E − P)(1 − w) − sPf = M → P = (sE(1 − w) − M) / (s(1 − w + f)).
  const p = size > 0 ? (want + s * entry * keep) / (s * (keep - tradeFee)) : (s * entry * keep - want) / (s * (keep + tradeFee))
  return Number.isFinite(p) && p > 0 ? p : undefined
}

/** Size, in whole steps of the market, that `margin` at `leverage` opens at `mark`; undefined under the minimum. */
export function sizeFor(margin: number, leverage: number, mark: number, step: number, minOrder: number) {
  if (!(margin > 0) || !(leverage > 0) || !(mark > 0)) return undefined
  const raw = (margin * leverage) / mark
  const steps = Math.floor(raw / step + 1e-9)
  const size = Number((steps * step).toFixed(10))
  return size >= minOrder ? size : undefined
}

/** USDC to deposit so the book holds at least `margin` of free margin, rounded up to the cent; 0 when it already does. */
export function depositFor(margin: number, freeMargin: number) {
  const short = margin - freeMargin
  return short > 0 ? Math.ceil(short * 100) / 100 : 0
}

export type FocusLine = { key: string; price: number; label: string; tone: 'entry' | 'liq' | 'mark' | 'target' }

/**
 * Which of the position's lines to draw across the chart and which to pin to its top or bottom edge with an arrow:
 * the chart's price range follows the live mark (with `pad` around it), and a line outside it is pinned instead of
 * squashing the mark's movement flat.
 */
export function placeLines(lines: FocusLine[], lo: number, hi: number) {
  return lines.map((l) => ({ ...l, pinned: l.price > hi ? ('top' as const) : l.price < lo ? ('bottom' as const) : undefined }))
}

/**
 * The chart's price range: the mark's recent values, widened to include the entry and any other line within
 * `reach` (a share of the mark) so nearby lines sit in view, never narrower than `minShare` of the mark (so a few
 * cents of noise on a fresh page draw as a few cents, not a full-height spike), with a little padding.
 */
export function chartRange(values: number[], lines: FocusLine[], mark: number, reach = 0.006, minShare = 0.001) {
  const near = lines.filter((l) => Math.abs(l.price - mark) <= mark * reach || l.tone === 'entry').map((l) => l.price)
  const all = [...values, mark, ...near].filter((v) => Number.isFinite(v) && v > 0)
  let lo = Math.min(...all)
  let hi = Math.max(...all)
  const min = mark * minShare
  if (hi - lo < min) {
    const mid = (hi + lo) / 2
    lo = mid - min / 2
    hi = mid + min / 2
  }
  const span = hi - lo
  lo -= span * 0.12
  hi += span * 0.12
  return { lo, hi }
}
