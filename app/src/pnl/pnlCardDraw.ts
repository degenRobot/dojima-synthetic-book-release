import type { SeriesPoint } from '@dojima/risex'
export type PnlSummary = {
  gross: number
  fees: number
  builderFee: number
  venueFee: number
  interest?: number
  funding?: number
  net: number
  /** Net P&L on own capital at entry; undefined when own capital is unknown or not positive. */
  returnOnCapital?: number
  leverage?: number
  venueLeverage?: number
  creditMultiple?: number
  ownCapital?: number
  margin?: number
}

/** Pixel sizes of the PNG: the common link-preview ratio and a square for feeds. */
export const CARD_SIZES = {
  wide: { width: 1200, height: 630, label: '1200 × 630' },
  square: { width: 1080, height: 1080, label: 'Square' },
} as const
export type CardSize = keyof typeof CARD_SIZES

export type CardModel = {
  asset: string
  side: 'long' | 'short'
  entryPrice: number
  exitPrice: number
  held: string
  /** Decimals of the market's price step. */
  priceDecimals: number
  closedAt: number
  /** Price across the hold, from the opening fill to the flattening fill. */
  series: SeriesPoint[]
  /** Candle closes around the hold, drawn faintly before the entry and after the exit. */
  context: SeriesPoint[]
  summary: PnlSummary
  /** A card for another product than a credit account (the synthetic book): its own unit, labels and tag. */
  variant?: CardVariant
}

export type CardVariant = {
  /** The P&L's unit: "USDC" on testnet (credit accounts use USDC.e). */
  unit: string
  /** Shown after the market in the head, e.g. "TESTNET · SYNTHETIC". */
  tag: string
  /** Still open: the exit price is the mark now. */
  open: boolean
  /** The fourth footer figure, in place of venue leverage and credit multiple. */
  lastStat: [string, string]
  /** The blocks the hold runs between (a synthetic book position); no end block while it is open. */
  span?: { openBlock: number; endBlock?: number }
  /** The dialog's figures: label, value, what it means. */
  figures: [string, string, string][]
  notes: string[]
}

const unitOf = (model: CardModel) => model.variant?.unit ?? 'USDC.e'

export type CardPalette = {
  bg: string
  surface: string
  text: string
  muted: string
  faint: string
  border: string
  borderStrong: string
  grid: string
  accent: string
  up: string
  down: string
  upSoft: string
  downSoft: string
  sans: string
  mono: string
}

/** The card takes its colours and fonts from the theme tokens, so it follows the app's mode. */
export function cardPalette(root: Element = document.documentElement): CardPalette {
  const style = getComputedStyle(root)
  const token = (name: string) => style.getPropertyValue(name).trim()
  return {
    bg: token('--bg'),
    surface: token('--surface'),
    text: token('--text'),
    muted: token('--muted'),
    faint: token('--faint'),
    border: token('--border'),
    borderStrong: token('--border-strong'),
    grid: token('--grid'),
    accent: token('--accent'),
    up: token('--up'),
    down: token('--down'),
    upSoft: token('--up-soft'),
    downSoft: token('--down-soft'),
    sans: token('--sans'),
    mono: token('--mono'),
  }
}

const MINUS = '−'
const sign = (value: number) => (value < 0 ? MINUS : '+')

export function signedPercent(fraction: number) {
  const percent = Math.abs(fraction) * 100
  const digits = percent >= 1000 ? 0 : percent >= 100 ? 1 : 2
  return `${sign(fraction)}${percent.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`
}

export function signedUsd(value: number) {
  const amount = Math.abs(value).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: Math.abs(value) < 1 ? 4 : 2,
  })
  return `${sign(value)}${amount}`
}

export function multiple(value: number) {
  return `${value.toLocaleString('en-US', { maximumFractionDigits: value < 10 ? 1 : 0 })}×`
}

export function priceText(value: number, decimals: number) {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`
}

/** The P&L the card headlines: on own capital when that is known, otherwise in dollars. */
export const headline = ({ net, returnOnCapital }: PnlSummary) =>
  returnOnCapital === undefined ? signedUsd(net) : signedPercent(returnOnCapital)

/** Says what the net figure took off, so the image does not claim more than was read. */
export function netBasis({ interest, funding }: PnlSummary) {
  const parts = ['fees', ...(interest === undefined ? [] : ['interest']), ...(funding === undefined ? [] : ['funding'])]
  return `Net of ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]}`
}

export const cardTitle = (model: CardModel) =>
  [
    model.asset,
    model.summary.leverage === undefined ? undefined : multiple(model.summary.leverage),
    model.side.toUpperCase(),
  ]
    .filter(Boolean)
    .join(' ')

export type Box = { x: number; y: number; width: number; height: number }

/**
 * Maps the hold and its surrounding candles into `box` on one time and price scale, with the entry level
 * always in range. Without context the hold's two ends sit on the box's edges.
 */
export function sparkGeometry(series: SeriesPoint[], entry: number, box: Box, context: SeriesPoint[] = []) {
  const all = [...context, ...series]
  const values = [entry, ...all.map((p) => p.value)]
  const lo = Math.min(...values),
    hi = Math.max(...values)
  const pad = (hi - lo || hi * 0.001 || 1) * 0.08
  const times = all.map((p) => p.time)
  const start = times.length ? Math.min(...times) : 0
  const span = (times.length ? Math.max(...times) : 0) - start
  const x = (time: number) => box.x + (span > 0 ? ((time - start) / span) * box.width : box.width / 2)
  const y = (value: number) => box.y + ((hi + pad - value) / (hi - lo + 2 * pad)) * box.height
  const at = (p: SeriesPoint) => ({ x: x(p.time), y: y(p.value) })
  const first = series[0],
    last = series.at(-1)
  return {
    points: series.map(at),
    before: first ? [...context.filter((p) => p.time < first.time), first].map(at) : [],
    after: last ? [last, ...context.filter((p) => p.time > last.time)].map(at) : [],
    entryY: y(entry),
  }
}

type Draw = {
  ctx: CanvasRenderingContext2D
  model: CardModel
  p: CardPalette
  width: number
  height: number
  square: boolean
  tone: string
}

function fitted(ctx: CanvasRenderingContext2D, text: string, font: (px: number) => string, max: number, width: number) {
  ctx.font = font(max)
  const measured = ctx.measureText(text).width
  return measured > width ? Math.floor((max * width) / measured) : max
}

function put(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  font: string,
  color: string,
  align: CanvasTextAlign = 'left',
  tracking = 0,
) {
  ctx.font = font
  ctx.fillStyle = color
  ctx.textAlign = align
  ctx.textBaseline = 'alphabetic'
  ctx.letterSpacing = `${tracking}px`
  ctx.fillText(text, x, y)
  const width = ctx.measureText(text).width
  ctx.letterSpacing = '0px'
  return width
}

function rule(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, color: string, width = 1) {
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.beginPath()
  ctx.moveTo(x1, y1)
  ctx.lineTo(x2, y2)
  ctx.stroke()
}

/** Straight segments with mitred corners: the line reads as data, not as a drawn curve. */
function priceLine(ctx: CanvasRenderingContext2D, points: { x: number; y: number }[], color: string, width: number) {
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.lineJoin = 'miter'
  ctx.miterLimit = 2
  ctx.lineCap = 'butt'
  ctx.beginPath()
  points.forEach((point, i) => (i ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y)))
  ctx.stroke()
}

/** The small vermilion seal that stands for the brand, with the wordmark beside it. */
function brandMark(d: Draw, x: number, y: number, color: string, align: 'left' | 'right', px = 22) {
  const { ctx, p } = d
  const size = Math.round(px * 0.9)
  ctx.font = `600 ${px}px ${p.sans}`
  const text = 'dojima finance'
  const textWidth = ctx.measureText(text).width
  const left = align === 'left' ? x : x - textWidth - size - 10
  ctx.fillStyle = p.accent
  ctx.fillRect(left, y - size + 2, size, size)
  put(ctx, text, left + size + 10, y, `600 ${px}px ${p.sans}`, color)
}


/** A round badge on a fill: B for a buy, S for a sell, in the colour of that side. */
function badge(d: Draw, point: { x: number; y: number }, side: 'buy' | 'sell', radius: number) {
  const { ctx, p } = d
  ctx.beginPath()
  ctx.arc(point.x, point.y, radius + 3, 0, Math.PI * 2)
  ctx.fillStyle = p.bg
  ctx.fill()
  ctx.beginPath()
  ctx.arc(point.x, point.y, radius, 0, Math.PI * 2)
  ctx.fillStyle = side === 'buy' ? p.up : p.down
  ctx.fill()
  ctx.font = `700 ${Math.round(radius * 1.05)}px ${p.sans}`
  ctx.fillStyle = p.bg
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(side === 'buy' ? 'B' : 'S', point.x, point.y + 1)
  ctx.textBaseline = 'alphabetic'
}

/** An open position's end of the line: a ring with a dot, for the mark now (nothing has been sold yet). */
function nowMarker(d: Draw, point: { x: number; y: number }, radius: number) {
  const { ctx, p } = d
  ctx.beginPath()
  ctx.arc(point.x, point.y, radius * 0.8, 0, Math.PI * 2)
  ctx.fillStyle = p.bg
  ctx.fill()
  ctx.lineWidth = 3
  ctx.strokeStyle = p.text
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(point.x, point.y, radius * 0.32, 0, Math.PI * 2)
  ctx.fillStyle = p.text
  ctx.fill()
}

function drawChart(d: Draw, box: Box) {
  const { ctx, model, p } = d
  const { points, before, after, entryY } = sparkGeometry(model.series, model.entryPrice, box, model.context)
  if (!points.length) return
  const first = points[0],
    last = points[points.length - 1]
  // Between the entry level and the price: green while the position was in profit, red while it was not.
  const area = new Path2D()
  points.forEach((point, i) => (i ? area.lineTo(point.x, point.y) : area.moveTo(point.x, point.y)))
  area.lineTo(last.x, entryY)
  area.lineTo(first.x, entryY)
  area.closePath()
  const above = model.side === 'long' ? p.up : p.down,
    below = model.side === 'long' ? p.down : p.up
  for (const [top, bottom, fill] of [
    [box.y - 40, entryY, above],
    [entryY, box.y + box.height + 40, below],
  ] as const) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(box.x - 40, top, box.width + 80, bottom - top)
    ctx.clip()
    ctx.globalAlpha = 0.16
    ctx.fillStyle = fill
    ctx.fill(area)
    ctx.restore()
  }
  ctx.setLineDash([3, 6])
  rule(ctx, box.x, entryY, box.x + box.width, entryY, p.faint, 1.5)
  ctx.setLineDash([])
  priceLine(ctx, before, p.faint, 1.5)
  priceLine(ctx, after, p.faint, 1.5)
  priceLine(ctx, points, p.text, 2.5)
  const radius = d.square ? 19 : 17
  badge(d, first, model.side === 'long' ? 'buy' : 'sell', radius)
  if (model.variant?.open) nowMarker(d, last, radius)
  else badge(d, last, model.side === 'long' ? 'sell' : 'buy', radius)
}

// Ledger: paper, ink and hairlines; colour only where the result is.
function drawLedger(d: Draw) {
  const { ctx, model, p, width, height, square, tone } = d
  const pad = square ? 72 : 60
  ctx.fillStyle = p.bg
  ctx.fillRect(0, 0, width, height)

  const headY = pad + 20
  const head = [model.asset, model.side.toUpperCase(), ...(model.summary.leverage === undefined ? [] : [multiple(model.summary.leverage)]), ...(model.variant ? [model.variant.tag] : [])]
  put(ctx, head.join('  ·  '), pad, headY, `600 22px ${p.sans}`, p.text, 'left', 1.5)
  brandMark(d, width - pad, headY, p.muted, 'right', 20)
  rule(ctx, pad, headY + 26, width - pad, headY + 26, p.borderStrong)

  const big = headline(model.summary)
  const column = square ? width - pad * 2 : width * 0.46 - pad
  const px = fitted(ctx, big, (n) => `600 ${n}px ${p.sans}`, square ? 176 : 118, column)
  const bigY = headY + 50 + px * 0.82
  put(ctx, big, pad - px * 0.04, bigY, `600 ${px}px ${p.sans}`, p.text, 'left', -px * 0.035)
  if (model.summary.returnOnCapital !== undefined)
    put(ctx, `${signedUsd(model.summary.net)} ${unitOf(model)}`, pad, bigY + 54, `500 30px ${p.sans}`, tone)

  const footerTop = height - pad - (square ? 76 : 70)
  drawChart(
    d,
    square
      ? { x: pad + 24, y: bigY + 130, width: width - 2 * pad - 48, height: footerTop - bigY - 180 }
      : { x: width * 0.47, y: headY + 70, width: width * 0.53 - pad - 22, height: footerTop - headY - 102 },
  )

  rule(ctx, pad, footerTop, width - pad, footerTop, p.borderStrong)
  const { venueLeverage, creditMultiple } = model.summary
  const stats: [string, string][] = [
    ['ENTRY', priceText(model.entryPrice, model.priceDecimals)],
    [model.variant?.open ? 'MARK' : 'EXIT', priceText(model.exitPrice, model.priceDecimals)],
    ['HELD', model.held],
    model.variant?.lastStat ?? ['VENUE · CREDIT', venueLeverage === undefined ? '—' : `${multiple(venueLeverage)} · ${creditMultiple === undefined ? '—' : multiple(creditMultiple)}`],
  ]
  const step = (width - pad * 2) / stats.length
  stats.forEach(([label, value], i) => {
    const x = pad + i * step
    if (i) rule(ctx, x - 16, footerTop + 18, x - 16, footerTop + 76, p.border)
    put(ctx, label, x, footerTop + 38, `15px ${p.mono}`, p.muted, 'left', 1)
    put(ctx, value, x, footerTop + 74, `500 28px ${p.sans}`, p.text)
  })
}

/** Draws the whole card. One renderer serves the preview and the export, so they cannot drift apart. */
export function drawCard(ctx: CanvasRenderingContext2D, model: CardModel, size: CardSize, p: CardPalette) {
  const { width, height } = CARD_SIZES[size]
  const tone = model.summary.net >= 0 ? p.up : p.down
  ctx.save()
  drawLedger({ ctx, model, p, width, height, square: size === 'square', tone })
  ctx.restore()
}

/** Text alternative for the drawn card, which screen readers cannot see into. */
export function cardDescription(model: CardModel) {
  const { summary } = model
  return [
    `${cardTitle(model)} ${model.variant?.open ? 'open at' : 'closed at'} ${headline(summary)}`,
    model.variant?.tag.toLowerCase() ?? '',
    summary.returnOnCapital === undefined ? '' : `${signedUsd(summary.net)} ${unitOf(model)}`,
    netBasis(summary).toLowerCase(),
    `entry ${priceText(model.entryPrice, model.priceDecimals)}`,
    `${model.variant?.open ? 'mark' : 'exit'} ${priceText(model.exitPrice, model.priceDecimals)}`,
    `held ${model.held}`,
  ]
    .filter(Boolean)
    .join(', ')
}
