/**
 * The ticket's size slider and its deposit path, kept free of React so the rules are tested on their own.
 * Sizes are counted in whole steps so a slider position never produces a size the venue would round or refuse.
 */

export type SizeRule = { step: number; minOrder: number }

const EPS = 1e-9

/** Decimals a step needs ("0.0001" → 4). */
export function stepDecimals(step: number) {
  return Math.max(0, Math.round(-Math.log10(step)))
}

/** Whole steps in `size`, rounded down (a hair of float noise is not a step short). */
export function stepsIn(size: number, step: number) {
  return size > 0 && step > 0 ? Math.floor(size / step + EPS) : 0
}

/** `n` steps as the string the size field holds, without trailing zeros. */
export function formatSteps(n: number, step: number) {
  return (n * step).toFixed(stepDecimals(step)).replace(/\.?0+$/, '') || '0'
}

/**
 * The size at `pct` (0–100) of `max`, in whole steps and never below the minimum order. Empty when the slider is at
 * zero or when even the minimum order does not fit in `max`.
 */
export function sizeAtPercent(pct: number, max: number, rule: SizeRule): string {
  const maxN = stepsIn(max, rule.step)
  const minN = Math.ceil(rule.minOrder / rule.step - EPS)
  if (pct <= 0 || maxN < minN) return ''
  const n = Math.max(minN, Math.min(maxN, Math.floor((maxN * Math.min(pct, 100)) / 100 + EPS)))
  return formatSteps(n, rule.step)
}

/** Where the slider sits for a typed size: 0–100, clamped; 0 when there is no room or the size is not a number. */
export function percentOfMax(size: string, max: number): number {
  const n = Number(size)
  if (!(max > 0) || !Number.isFinite(n) || n <= 0) return 0
  return Math.min(100, Math.round((n / max) * 100))
}

/**
 * Largest size a margin balance opens: equity must cover (open + order) × price ÷ leverage after the order. `gap` is
 * what each unit loses at once when it fills at a worse price than mark (a long matched at a mid above mark), which
 * the contract counts before it checks margin. `fee` is the fee on order size as a share of value, paid from the
 * same margin. Clamped at zero.
 */
export function maxByMargin(margin: number, leverage: number, price: number, used = 0, gap = 0, fee = 0) {
  if (!(price > 0) || !(leverage > 0) || !(margin > 0)) return 0
  return Math.max(0, (margin - (used * price) / leverage) / (price / leverage + Math.max(0, gap) + price * Math.max(0, fee)))
}

/**
 * The leverage a deposit can reach once the fee on order size is paid from it: an open needs value ÷ leverage plus
 * value × fee, so 500× with a 0.05% fee is 1 ÷ (0.2% + 0.05%) = 400×. Equal to `leverage` when there is no fee.
 */
export function effectiveLeverage(leverage: number, fee = 0) {
  if (!(leverage > 0)) return leverage
  return fee > 0 ? 1 / (1 / leverage + fee) : leverage
}

/** The review line for the fee on order size, or undefined when the book charges none: "0.05% of order value · about $1.84". */
export function tradeFeeLine(rate: number, value: number) {
  if (!(rate > 0)) return undefined
  const pct = `${Number((rate * 100).toFixed(4))}%`
  return `${pct} of order value · about $${(value * rate).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** What a unit of an open loses at once against mark when it matches at mid: mid above mark for a long, below for a short. */
export function fillGap(long: boolean, mid: number | undefined, mark: number) {
  if (mid === undefined) return 0
  return Math.max(0, long ? mid - mark : mark - mid)
}

/** The top of the slider stays this share below the predicted maximum, so a move between reading and signing does not refuse it. */
export const SLIDER_HEADROOM = 0.98

/**
 * At high leverage, one plain line on how close liquidation is: the distance from mark in USD and percent. Undefined
 * at or below `from` (50×) or without a liquidation price.
 */
export function liqWarning(liq: number | undefined, mark: number, leverage: number | undefined, from = 50) {
  if (!liq || !(mark > 0) || leverage === undefined || leverage <= from) return undefined
  const usd = Math.abs(mark - liq)
  const pct = (usd / mark) * 100
  return `Mark is $${usd.toLocaleString('en-US', { maximumFractionDigits: 2 })} (${pct < 1 ? pct.toFixed(2) : pct.toFixed(1)}%) from liquidation. At ${Math.round(leverage)}× a normal few-minute move can liquidate this position.`
}

/**
 * Largest new order a credit account can place: gross notional may reach eligible equity × the position multiplier,
 * and RISEx itself allows free collateral × its max leverage. The smaller of the two, in base units.
 */
export function creditMaxSize(a: { eligible?: number; gross?: number; free?: number }, positionMultiplierBps: number | undefined, venueMaxLeverage: number, price: number) {
  if (!(price > 0)) return 0
  const byPolicy = a.eligible !== undefined && positionMultiplierBps ? Math.max(0, (a.eligible * positionMultiplierBps) / 10_000 - (a.gross ?? 0)) : Infinity
  const byVenue = a.free !== undefined && venueMaxLeverage > 0 ? Math.max(0, a.free * venueMaxLeverage) : Infinity
  const notional = Math.min(byPolicy, byVenue)
  return Number.isFinite(notional) ? notional / price : 0
}

/** The RISEx testnet faucet credits this much, once per wallet, to the wallet's RISEx balance. */
export const FAUCET_USDC = 1_000_000_000n

export type FundingPlan = {
  /** Claim from the RISEx faucet first. */
  claim: boolean
  /** USDC (6 decimals) to move from the wallet's RISEx balance into the wallet. */
  withdraw: bigint
}

export const RISEX_UNREAD = 'Could not read your RISEx balance: try again in a moment'

/**
 * How to have `amount` USDC in the wallet: use the wallet first, then the wallet's RISEx balance, then the faucet.
 * A string when even the faucet would not cover it, or when the RISEx balance is unknown and the wallet is short. `faucetUsed` drops the faucet once a claim was refused.
 */
export function fundingPlan(amount: bigint, wallet: bigint, risexFree: bigint | undefined, faucetUsed = false): FundingPlan | string {
  if (amount <= wallet) return { claim: false, withdraw: 0n }
  // Unknown (the read failed): never plan a claim off it.
  if (risexFree === undefined) return RISEX_UNREAD
  const need = amount - wallet
  if (need <= risexFree) return { claim: false, withdraw: need }
  if (!faucetUsed && need <= risexFree + FAUCET_USDC) return { claim: true, withdraw: need }
  const most = wallet + risexFree + (faucetUsed ? 0n : FAUCET_USDC)
  return `At most ${(Number(most) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })} USDC: wallet, RISEx balance${faucetUsed ? '' : ' and the faucet'}`
}

/** USDC (6 decimals) from a RISEx free-collateral figure, rounded down so a withdraw never asks for a cent too many. */
export function usdcUnits(n: number | undefined) {
  return n && n > 0 ? BigInt(Math.floor(n * 1e6)) : 0n
}

/**
 * Leverage once an order of `size` fills: (notional already open + the order's notional) ÷ equity. Undefined
 * without equity, so the ticket shows "—" rather than infinity.
 */
export function leverageAfter(size: number, price: number, equity: number | undefined, openNotional = 0) {
  if (!(equity && equity > 0) || !(price > 0)) return undefined
  return (openNotional + Math.max(0, size) * price) / equity
}

/** "7.5×" with one decimal under 10×, whole numbers above. */
export function fmtLeverage(x: number | undefined) {
  if (x === undefined || !Number.isFinite(x)) return '—'
  return `${x < 10 ? (Math.round(x * 10) / 10).toString() : Math.round(x).toString()}×`
}

/**
 * A leverage cap, never rounded up: two decimals under 10× (the BTC book's 10× less its 0.05% fee is 9.95×, not
 * 10×), whole numbers above (500× less the fee is 400×). The small allowance absorbs float error in 1 ÷ (…).
 */
export function fmtCap(x: number | undefined) {
  if (x === undefined || !Number.isFinite(x)) return '—'
  const v = x < 10 ? Math.floor(x * 100 + 1e-6) / 100 : Math.floor(x + 1e-6)
  return `${v.toString()}×`
}

/**
 * The visible line under a fee-adjusted cap: the book's own limit and why a deposit reaches less. Undefined when
 * the book charges no fee on size (the cap is the book's limit).
 */
export function capNote(bookMax: number, fee: number) {
  if (!(fee > 0) || !(bookMax > 0)) return undefined
  return `The book allows ${fmtCap(bookMax)}. The ${Number((fee * 100).toFixed(4))}% fee on order size comes out of the same margin, so a deposit reaches ${fmtCap(effectiveLeverage(bookMax, fee))}.`
}

/** Why the slider offers nothing on this side: a position on the other side must be closed first (no flips). */
export function sideBlock(position: number, long: boolean): string | undefined {
  if (position === 0 || Math.sign(position) === (long ? 1 : -1)) return undefined
  return `Close your ${position > 0 ? 'long' : 'short'} first: the book does not flip a position`
}

/** The smallest of several size limits, and the name of the one that binds (the first on a tie). */
export function bindingLimit(limits: [number, string][]): { max: number; by?: string } {
  let best: [number, string] | undefined
  for (const l of limits) if (!best || l[0] < best[0]) best = l
  return best ? { max: Math.max(0, best[0]), by: best[1] } : { max: 0 }
}

/** How far a liquidation price sits from mark, as "0.10%"; undefined without both. */
export function liqDistance(liq: number | undefined, mark: number | undefined) {
  if (!liq || !mark) return undefined
  const d = (Math.abs(mark - liq) / mark) * 100
  return `${d < 1 ? d.toFixed(2) : d.toFixed(1)}%`
}

/** At or above this spread (bps of mid) the ticket calls RISEx thin. */
export const WIDE_SPREAD_BPS = 25

/**
 * RISEx's spread for the ticket, from its best bid and ask (the book's own order taken out): "RISEx spread 4.2 bps",
 * or with a thin-market note when it is wide. Undefined when one side is empty.
 */
export function spreadNote(bid: number | undefined, ask: number | undefined): { text: string; wide: boolean } | undefined {
  if (!(bid! > 0) || !(ask! > bid!)) return undefined
  const bps = ((ask! - bid!) / ((ask! + bid!) / 2)) * 10_000
  const shown = bps >= 100 ? Math.round(bps).toString() : bps.toFixed(1)
  const wide = bps >= WIDE_SPREAD_BPS
  return {
    wide,
    text: wide
      ? `RISEx spread ${shown} bps: a thin market. Matched orders fill at the mid, which can jump when a level is taken, and a close at market can cost much more than on a deep book.`
      : `RISEx spread ${shown} bps`,
  }
}

/** A dollar amount the way the Trade and Portfolio pages show it: "$1,234.56"; "—" when not a number. */
export function dollars(n: number | undefined, frac = 2) {
  if (n === undefined || !Number.isFinite(n)) return '—'
  return `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: frac, maximumFractionDigits: frac })}`
}
/** A P&L amount with its sign: "+$1.23", "−$0.40". */
export function signedDollars(n: number | undefined, frac = 2) {
  if (n === undefined || !Number.isFinite(n)) return '—'
  return `${n >= 0 ? '+' : '−'}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: frac, maximumFractionDigits: frac })}`
}

/**
 * The one leverage every page shows for an open position: its value at mark ÷ equity at mark (margin plus open P&L),
 * as the ticket's review counts it. Above the book's max leverage it reads ">500×" (equity nearly gone makes the
 * plain ratio absurd); with no equity left, or none read, it is left out.
 */
export function positionLeverage(value: number, equity: number | undefined, maxLeverage?: number) {
  if (!(value > 0) || equity === undefined || !(equity > 0)) return undefined
  const x = value / equity
  return maxLeverage && x > maxLeverage ? `>${fmtLeverage(maxLeverage)}` : fmtLeverage(x)
}

/**
 * A position's dollar value and leverage, next to its size: "$35,530 · 412×". `equity` is at the same mark; leverage
 * comes from `positionLeverage`.
 */
export function positionValue(size: number, mark: number | undefined, equity: number | undefined, maxLeverage?: number) {
  if (!mark || !size) return undefined
  const value = Math.abs(size) * mark
  const lev = positionLeverage(value, equity, maxLeverage)
  return `${dollars(value, value >= 1000 ? 0 : 2)}${lev ? ` · ${lev}` : ''}`
}
