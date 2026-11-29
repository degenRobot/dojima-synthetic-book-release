// Pure decisions for the simulated traders: what each wallet does this round, what the funder sends, and the hard
// limits both are checked against before anything is signed. No I/O here; main.ts reads the chain and sends.
import { ConfigError, type Env } from '../shared/runtime'

const WAD = 10n ** 18n
/** 1e18 USD → 1e6 USDC */
const WAD_PER_USDC = 10n ** 12n
const USDC = 10n ** 6n

/**
 * What differs between books: the open size (1e18 of the market's asset, rounded down to the market step and raised
 * to RISEx's minimum order) and the leverage. `highLeverage` is drawn with probability `highLeverageChance` so some
 * traders get liquidated. Every leverage is capped at 90% of the book's own maximum, read from the chain.
 */
export type MarketSettings = { minSize: bigint; maxSize: bigint; minLeverage: number; maxLeverage: number; highLeverage: number }

export const MARKET_DEFAULTS: Record<string, MarketSettings> = {
  // ETH book: 500x maximum, RISEx minimum 0.1 ETH on testnet, so opens are 0.1 to 0.3 ETH
  ETH: { minSize: 10n ** 16n, maxSize: 3n * 10n ** 17n, minLeverage: 5, maxLeverage: 100, highLeverage: 400 },
  // BTC book: 10x maximum and 5% maintenance, RISEx minimum 0.0001 BTC; 0.001 to 0.02 BTC is $65 to $1,300 at $65,000
  BTC: { minSize: 10n ** 15n, maxSize: 2n * 10n ** 16n, minLeverage: 2, maxLeverage: 8, highLeverage: 10 },
}
/** Hard ceiling on one open, per market */
const SIZE_CEILING: Record<string, bigint> = { ETH: 5n * 10n ** 18n, BTC: 5n * 10n ** 17n }

export type SimConfig = MarketSettings & {
  /** Wallets the lane generates and trades with */
  wallets: number
  /** Markets traded, by name */
  markets: string[]
  /** Size and leverage per market; the top-level fields are the first market's, and `forMarket` swaps them in */
  perMarket: Record<string, MarketSettings>
  /** Set by `forMarket`: the market being planned, and the USDC a wallet trades with on it (its USDC split evenly over the books) */
  market?: string
  marketUsdc?: bigint
  highLeverageChance: number
  /** Chance that a flat wallet opens when its turn comes (otherwise it sits out the round) */
  openChance: number
  /** Time between one wallet's turns, random in this range */
  roundMinMs: number
  roundMaxMs: number
  /** How long a position is held before the wallet considers closing it */
  holdMinMs: number
  holdMaxMs: number
  /** When a hold ends: chance of closing at market, and of closing through the queue; otherwise it holds longer */
  marketCloseChance: number
  queueCloseChance: number
  /** A waiting order older than this may be cancelled */
  cancelAfterMs: number
  /** Worst price for a market close, in bps from the mid */
  closeSlippageBps: number
  /** Most of each side's open-interest cap the simulated traders will fill, in bps of the cap */
  sideCapBps: number
  /** USDC (6 decimals) the funder tops a wallet up to; a wallet never holds more from the funder than this */
  walletUsdc: bigint
  /** A flat wallet holding less than this (wallet plus margin) is topped up */
  lowUsdc: bigint
  /** Most USDC the funder hands out per UTC day, over all wallets */
  dailyUsdc: bigint
  /** Gas (wei): top a wallet up to `walletGas` when it falls under `lowGas`, at most `dailyGas` a day in all */
  walletGas: bigint
  lowGas: bigint
  dailyGas: bigint
  /** How often the lane reads the chain and runs due wallets */
  tickMs: number
}

export const DEFAULT_SIM: SimConfig = {
  wallets: 10,
  markets: ['ETH', 'BTC'],
  ...MARKET_DEFAULTS.ETH,
  perMarket: { ETH: MARKET_DEFAULTS.ETH, BTC: MARKET_DEFAULTS.BTC },
  highLeverageChance: 0.1,
  openChance: 0.6,
  roundMinMs: 30_000,
  roundMaxMs: 120_000,
  holdMinMs: 60_000,
  holdMaxMs: 900_000,
  marketCloseChance: 0.45,
  queueCloseChance: 0.35,
  cancelAfterMs: 300_000,
  closeSlippageBps: 100,
  sideCapBps: 5_000,
  walletUsdc: 200n * USDC,
  lowUsdc: 50n * USDC,
  dailyUsdc: 3_000n * USDC, // wallets × wallet USDC × 1.5
  walletGas: 10n ** 15n, // 0.001 ETH: about 9,000 book calls at testnet's gas price on 15 Nov 2026
  lowGas: 2n * 10n ** 14n,
  dailyGas: 15n * 10n ** 15n, // wallets × wallet gas × 1.5
  tickMs: 5_000,
}

/** Markets the lane knows a book for. Either book refuses opens while RISEx's mid is too far from the mark (PriceGate). */
export const KNOWN_MARKETS = ['ETH', 'BTC'] as const

/** Reads SIM_* settings; every problem at once, as ConfigError. */
export function simSettings(env: Env): SimConfig {
  const problems: string[] = []
  const num = (name: string, fallback: number, min: number, max: number, integer = true) => {
    const raw = env[name]
    if (raw === undefined || raw === '') return fallback
    const v = Number(raw)
    if (!Number.isFinite(v) || (integer && !Number.isSafeInteger(v)) || v < min || v > max) problems.push(`${name}="${raw}" must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}`)
    return v
  }
  /** A decimal amount with `decimals` places, e.g. SIM_MAX_SIZE_ETH=0.3 */
  const amount = (name: string, fallback: bigint, decimals: number, max: bigint) => {
    const raw = env[name]
    if (raw === undefined || raw === '') return fallback
    const m = /^(\d+)(?:\.(\d+))?$/.exec(raw)
    if (!m || (m[2]?.length ?? 0) > decimals) {
      problems.push(`${name}="${raw}" must be a decimal amount with at most ${decimals} places`)
      return fallback
    }
    const v = BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((m[2] ?? '').padEnd(decimals, '0') || '0')
    if (v > max) problems.push(`${name}="${raw}" is above the hard ceiling`)
    return v
  }
  const markets = (env.SIM_MARKETS ?? DEFAULT_SIM.markets.join(',')).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
  for (const m of markets) if (!(KNOWN_MARKETS as readonly string[]).includes(m)) problems.push(`SIM_MARKETS has "${m}"; known markets are ${KNOWN_MARKETS.join(', ')}`)
  // Per market: SIM_MIN_SIZE_<M>, SIM_MAX_SIZE_<M>, SIM_MIN_LEVERAGE_<M>, SIM_MAX_LEVERAGE_<M>, SIM_HIGH_LEVERAGE_<M>.
  // The bare SIM_MIN_LEVERAGE, SIM_MAX_LEVERAGE and SIM_HIGH_LEVERAGE are still read for ETH.
  const perMarket: Record<string, MarketSettings> = {}
  for (const m of KNOWN_MARKETS) {
    const d = MARKET_DEFAULTS[m]
    const lev = (kind: 'MIN' | 'MAX' | 'HIGH', fallback: number) => {
      const bare = m === 'ETH' ? num(`SIM_${kind}_LEVERAGE`, fallback, 1, 500) : fallback
      return num(`SIM_${kind}_LEVERAGE_${m}`, bare, 1, 1_000)
    }
    const ms: MarketSettings = {
      minSize: amount(`SIM_MIN_SIZE_${m}`, d.minSize, 18, SIZE_CEILING[m]),
      maxSize: amount(`SIM_MAX_SIZE_${m}`, d.maxSize, 18, SIZE_CEILING[m]),
      minLeverage: lev('MIN', d.minLeverage),
      maxLeverage: lev('MAX', d.maxLeverage),
      highLeverage: lev('HIGH', d.highLeverage),
    }
    if (ms.minSize > ms.maxSize) problems.push(`SIM_MIN_SIZE_${m} is above SIM_MAX_SIZE_${m}`)
    if (ms.minLeverage > ms.maxLeverage) problems.push(m === 'ETH' ? 'SIM_MIN_LEVERAGE is above SIM_MAX_LEVERAGE' : `SIM_MIN_LEVERAGE_${m} is above SIM_MAX_LEVERAGE_${m}`)
    perMarket[m] = ms
  }
  const wallets = num('SIM_WALLETS', DEFAULT_SIM.wallets, 1, 16)
  const walletUsdc = amount('SIM_WALLET_USDC', DEFAULT_SIM.walletUsdc, 6, 10_000n * USDC)
  const walletGas = amount('SIM_WALLET_GAS_ETH', DEFAULT_SIM.walletGas, 18, WAD)
  // The daily budgets follow the wallet count unless set: wallets × per-wallet amount × 1.5
  const scaled = (perWallet: bigint, ceiling: bigint) => {
    const v = (BigInt(wallets) * perWallet * 3n) / 2n
    return v > ceiling ? ceiling : v
  }
  const cfg: SimConfig = {
    wallets,
    markets,
    ...perMarket[markets[0] ?? 'ETH'],
    perMarket,
    highLeverageChance: num('SIM_HIGH_LEVERAGE_CHANCE', DEFAULT_SIM.highLeverageChance, 0, 1, false),
    openChance: num('SIM_OPEN_CHANCE', DEFAULT_SIM.openChance, 0, 1, false),
    roundMinMs: num('SIM_ROUND_MIN_MS', DEFAULT_SIM.roundMinMs, 1_000, 86_400_000),
    roundMaxMs: num('SIM_ROUND_MAX_MS', DEFAULT_SIM.roundMaxMs, 1_000, 86_400_000),
    holdMinMs: num('SIM_HOLD_MIN_MS', DEFAULT_SIM.holdMinMs, 0, 86_400_000),
    holdMaxMs: num('SIM_HOLD_MAX_MS', DEFAULT_SIM.holdMaxMs, 0, 86_400_000),
    marketCloseChance: num('SIM_MARKET_CLOSE_CHANCE', DEFAULT_SIM.marketCloseChance, 0, 1, false),
    queueCloseChance: num('SIM_QUEUE_CLOSE_CHANCE', DEFAULT_SIM.queueCloseChance, 0, 1, false),
    cancelAfterMs: num('SIM_CANCEL_AFTER_MS', DEFAULT_SIM.cancelAfterMs, 0, 86_400_000),
    closeSlippageBps: num('SIM_CLOSE_SLIPPAGE_BPS', DEFAULT_SIM.closeSlippageBps, 1, 1_000),
    sideCapBps: num('SIM_SIDE_CAP_BPS', DEFAULT_SIM.sideCapBps, 0, 10_000),
    walletUsdc,
    lowUsdc: amount('SIM_LOW_USDC', DEFAULT_SIM.lowUsdc, 6, 10_000n * USDC),
    dailyUsdc: amount('SIM_DAILY_USDC', scaled(walletUsdc, 100_000n * USDC), 6, 100_000n * USDC),
    walletGas,
    lowGas: amount('SIM_LOW_GAS_ETH', DEFAULT_SIM.lowGas, 18, WAD),
    dailyGas: amount('SIM_DAILY_GAS_ETH', scaled(walletGas, WAD), 18, WAD),
    tickMs: num('SIM_TICK_MS', DEFAULT_SIM.tickMs, 1_000, 600_000),
  }
  if (markets.length === 0) problems.push('SIM_MARKETS names no market')
  if (cfg.roundMinMs > cfg.roundMaxMs) problems.push('SIM_ROUND_MIN_MS is above SIM_ROUND_MAX_MS')
  if (cfg.holdMinMs > cfg.holdMaxMs) problems.push('SIM_HOLD_MIN_MS is above SIM_HOLD_MAX_MS')
  if (cfg.marketCloseChance + cfg.queueCloseChance > 1) problems.push('SIM_MARKET_CLOSE_CHANCE plus SIM_QUEUE_CLOSE_CHANCE is above 1')
  if (cfg.lowUsdc > cfg.walletUsdc) problems.push('SIM_LOW_USDC is above SIM_WALLET_USDC')
  if (cfg.lowGas > cfg.walletGas) problems.push('SIM_LOW_GAS_ETH is above SIM_WALLET_GAS_ETH')
  if (problems.length) throw new ConfigError(problems)
  return cfg
}

/**
 * The config one market is planned with: its size and leverage in the top-level fields, and the wallet's USDC split
 * evenly over the books traded, so a wallet can hold a position on each.
 */
export function forMarket(cfg: SimConfig, market: string): SimConfig {
  const ms = cfg.perMarket[market]
  if (!ms) throw Error(`no settings for market ${market}`)
  return { ...cfg, ...ms, market, marketUsdc: cfg.walletUsdc / BigInt(Math.max(1, cfg.markets.length)) }
}

/** A seeded source in [0, 1) (mulberry32), so tests replay a plan exactly. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const between = (rng: () => number, lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1))
const bigBetween = (rng: () => number, lo: bigint, hi: bigint) => lo + (BigInt(Math.floor(rng() * 1_000_000)) * (hi - lo)) / 1_000_000n

/** One book as the planner needs it. Sizes and prices 1e18. */
export type MarketView = {
  mark: bigint
  mid: bigint | null
  stepSize: bigint
  minOrderSize: bigint
  maxLeverage: number
  tradeFeeBps: number
  longOI: bigint
  shortOI: bigint
  maxLongOI: bigint
  maxShortOI: bigint
  queueSide: number
  queueTotal: bigint
  opensPaused: boolean
}

/** One wallet as read this tick. `usdc` and `allowance` 1e6; `collateral` and `equity` 1e18 USD; sizes 1e18 ETH signed. */
export type WalletView = {
  address: string
  usdc: bigint
  gas: bigint
  allowance: bigint
  size: bigint
  collateral: bigint
  equity: bigint | null
  /** Signed size still waiting in the queue (an open or a close); 0 when none */
  waiting: bigint
}

/** What the lane remembers per wallet between rounds (kept in the journal). */
export type WalletMemo = { nextActAt: number; holdUntil: number | null; pendingSince: number | null }
export const freshMemo = (): WalletMemo => ({ nextActAt: 0, holdUntil: null, pendingSince: null })

export type Step =
  | { kind: 'approve'; usdc: bigint }
  | { kind: 'deposit'; usdc: bigint }
  | { kind: 'withdraw'; usdc: bigint }
  | { kind: 'open'; long: boolean; size: bigint; leverage: number }
  | { kind: 'close'; size: bigint }
  | { kind: 'closeAtMarket'; size: bigint; worstPrice: bigint }
  | { kind: 'cancel' }

export type Plan = { why: string; steps: Step[]; memo: WalletMemo }

const abs = (v: bigint) => (v < 0n ? -v : v)
const floorTo = (v: bigint, step: bigint) => (v / step) * step
const usdcOf = (wad: bigint) => (wad > 0n ? wad / WAD_PER_USDC : 0n)
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b

/**
 * Chance of going long: 0.5 when both sides carry the same load (open interest plus a queue on that side), leaning
 * up to 0.85 toward the lighter side so the book stays roughly balanced and traders often match each other.
 */
export function longChance(m: Pick<MarketView, 'longOI' | 'shortOI' | 'queueSide' | 'queueTotal'>): number {
  const long = m.longOI + (m.queueSide > 0 ? m.queueTotal : 0n)
  const short = m.shortOI + (m.queueSide < 0 ? m.queueTotal : 0n)
  const total = long + short
  if (total === 0n) return 0.5
  const tilt = Number(((short - long) * 10_000n) / total) / 10_000
  return Math.min(0.85, Math.max(0.15, 0.5 + 0.35 * tilt))
}

/** Room left on one side for the simulated traders: `sideCapBps` of the cap, minus what that side already carries. */
export function sideRoom(m: MarketView, long: boolean, sideCapBps: number): bigint {
  const cap = ((long ? m.maxLongOI : m.maxShortOI) * BigInt(sideCapBps)) / 10_000n
  const used = (long ? m.longOI : m.shortOI) + ((m.queueSide > 0) === long && m.queueSide !== 0 ? m.queueTotal : 0n)
  return cap > used ? cap - used : 0n
}

/**
 * The book after an open of `size` on `long`, as far as the planner cares: it matches whatever waits on the other
 * side (both sides' open interest grows by the match) and the rest joins the queue. Lets later wallets in the same
 * tick see the earlier ones' orders and lean the other way.
 */
export function afterOpen(m: MarketView, long: boolean, size: bigint): MarketView {
  const opposite = m.queueSide !== 0 && m.queueSide > 0 !== long
  const matched = opposite ? minBig(size, m.queueTotal) : 0n
  const left = size - matched
  let queueTotal = opposite ? m.queueTotal - matched : m.queueTotal
  let queueSide = queueTotal === 0n ? 0 : m.queueSide
  if (left > 0n) {
    queueSide = long ? 1 : -1
    queueTotal += left
  }
  return { ...m, longOI: m.longOI + matched, shortOI: m.shortOI + matched, queueSide, queueTotal }
}

/** USDC (1e6) a position of `size` needs at `leverage`, plus the fee on the way in and on the way out. */
export function marginFor(size: bigint, mark: bigint, leverage: number, feeBps: number): bigint {
  const notional = (size * mark) / WAD / WAD_PER_USDC
  return ceilDiv(notional, BigInt(leverage)) + (2n * notional * BigInt(feeBps)) / 10_000n + 1n
}

/**
 * One wallet's turn. Nothing happens before `memo.nextActAt`. A wallet with a waiting order may cancel it once it
 * is old; one holding a position closes it at market or through the queue after a random hold, or holds on; a flat
 * wallet may open on the lighter side at a random size and leverage, depositing only what its margin on the book
 * does not already cover. Money it does not have shrinks the size; under RISEx's minimum it sits out until the funder tops it up.
 */
export function planRound(w: WalletView, memo: WalletMemo, m: MarketView, cfg: SimConfig, rng: () => number, now: number): Plan {
  if (now < memo.nextActAt) return { why: 'not_due', steps: [], memo }
  const next: WalletMemo = { ...memo, nextActAt: now + between(rng, cfg.roundMinMs, cfg.roundMaxMs) }

  if (w.waiting !== 0n) {
    const since = memo.pendingSince ?? now
    next.pendingSince = since
    if (now - since >= cfg.cancelAfterMs && rng() < 0.5) return { why: 'cancel_stale_order', steps: [{ kind: 'cancel' }], memo: { ...next, pendingSince: null } }
    return { why: 'order_waiting', steps: [], memo: next }
  }
  next.pendingSince = null

  if (w.size !== 0n) {
    const holdUntil = memo.holdUntil ?? now + between(rng, cfg.holdMinMs, cfg.holdMaxMs)
    next.holdUntil = holdUntil
    if (now < holdUntil) return { why: 'holding', steps: [], memo: next }
    const size = abs(w.size)
    const r = rng()
    if (r < cfg.marketCloseChance) {
      const base = m.mid ?? m.mark
      const worstPrice = w.size > 0n ? (base * BigInt(10_000 - cfg.closeSlippageBps)) / 10_000n : (base * BigInt(10_000 + cfg.closeSlippageBps)) / 10_000n
      return { why: 'close_at_market', steps: [{ kind: 'closeAtMarket', size, worstPrice }], memo: { ...next, holdUntil: null } }
    }
    if (r < cfg.marketCloseChance + cfg.queueCloseChance) return { why: 'close_through_queue', steps: [{ kind: 'close', size }], memo: { ...next, holdUntil: null } }
    return { why: 'hold_longer', steps: [], memo: { ...next, holdUntil: now + between(rng, cfg.holdMinMs, cfg.holdMaxMs) } }
  }
  next.holdUntil = null

  if (m.opensPaused) return { why: 'opens_paused', steps: [], memo: next }
  if (rng() >= cfg.openChance) return { why: 'stay_flat', steps: [], memo: next }

  let long = rng() < longChance(m)
  let room = sideRoom(m, long, cfg.sideCapBps)
  if (room < m.minOrderSize) {
    long = !long
    room = sideRoom(m, long, cfg.sideCapBps)
    if (room < m.minOrderSize) return { why: 'sides_full', steps: [], memo: next }
  }

  const ceiling = Math.max(1, Math.floor(m.maxLeverage * 0.9))
  const wanted = rng() < cfg.highLeverageChance ? cfg.highLeverage : between(rng, cfg.minLeverage, cfg.maxLeverage)
  const leverage = Math.min(wanted, ceiling)

  const lo = cfg.minSize > m.minOrderSize ? cfg.minSize : m.minOrderSize
  const hi = cfg.maxSize < room ? cfg.maxSize : room
  if (hi < lo) return { why: 'size_out_of_range', steps: [], memo: next }
  let size = floorTo(bigBetween(rng, lo, hi), m.stepSize)
  if (size < lo) size = ceilDiv(lo, m.stepSize) * m.stepSize

  const held = usdcOf(w.collateral)
  // A wallet that has won keeps its winnings but trades with no more than SIM_WALLET_USDC
  const budget = minBig(w.usdc + held, cfg.marketUsdc ?? cfg.walletUsdc)
  let need = marginFor(size, m.mark, leverage, m.tradeFeeBps)
  if (need > budget) {
    size = floorTo((size * budget) / need, m.stepSize)
    if (size < m.minOrderSize) return { why: 'short_of_usdc', steps: [], memo: next }
    need = marginFor(size, m.mark, leverage, m.tradeFeeBps)
    if (need > budget) return { why: 'short_of_usdc', steps: [], memo: next }
  }

  // Margin already on the book is used first: when it carries more than this size needs, the size grows to what it
  // carries at the drawn leverage (within the size cap and the side's room). A round that deposited and then failed
  // to open is not followed by a withdrawal and a second deposit.
  if (held > need) {
    let grown = floorTo((size * held) / need, m.stepSize)
    if (grown > hi) grown = floorTo(hi, m.stepSize)
    while (grown > size && marginFor(grown, m.mark, leverage, m.tradeFeeBps) > held) grown -= m.stepSize
    if (grown > size) {
      size = grown
      need = marginFor(size, m.mark, leverage, m.tradeFeeBps)
    }
  }

  const steps: Step[] = []
  if (need > held) {
    const add = need - held
    if (w.allowance < add) steps.push({ kind: 'approve', usdc: cfg.walletUsdc })
    steps.push({ kind: 'deposit', usdc: add })
  }
  steps.push({ kind: 'open', long, size, leverage })
  return { why: long ? 'open_long' : 'open_short', steps, memo: { ...next, holdUntil: now + between(rng, cfg.holdMinMs, cfg.holdMaxMs) } }
}

/** What the funder has handed out today (UTC), kept in the journal. */
export type FundingLedger = { day: string; usdcToday: string; gasToday: string; usdcTotal: string; gasTotal: string; transfers: number }
export const freshLedger = (day: string): FundingLedger => ({ day, usdcToday: '0', gasToday: '0', usdcTotal: '0', gasTotal: '0', transfers: 0 })
export const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10)

/** The ledger for `now`: today's counters reset at UTC midnight, totals carry on. */
export function rollLedger(l: FundingLedger | undefined, now: number): FundingLedger {
  const day = utcDay(now)
  if (!l) return freshLedger(day)
  return l.day === day ? l : { ...l, day, usdcToday: '0', gasToday: '0' }
}

export type Transfer = { to: string; token: 'usdc' | 'gas'; amount: bigint; why: string }
export type FundingWallet = Pick<WalletView, 'address' | 'usdc' | 'gas' | 'size' | 'waiting' | 'equity' | 'collateral'>

/**
 * Top-ups for this tick, within the daily budgets and the funder's balance. Gas when a wallet runs under `lowGas`,
 * back up to `walletGas`. USDC only for a flat wallet with nothing waiting whose wallet balance plus margin is under
 * `lowUsdc` (a liquidated wallet lands here), back up to `walletUsdc` and never above it.
 */
export function planFunding(wallets: FundingWallet[], ledger: FundingLedger, funder: { usdc: bigint; gas: bigint }, cfg: SimConfig): Transfer[] {
  const out: Transfer[] = []
  let gasLeft = minBig(cfg.dailyGas - BigInt(ledger.gasToday), funder.gas / 2n)
  let usdcLeft = minBig(cfg.dailyUsdc - BigInt(ledger.usdcToday), funder.usdc)
  for (const w of wallets) {
    if (w.gas < cfg.lowGas) {
      const amount = minBig(cfg.walletGas - w.gas, gasLeft)
      if (amount > 0n) {
        out.push({ to: w.address, token: 'gas', amount, why: 'gas_low' })
        gasLeft -= amount
      }
    }
    if (w.size !== 0n || w.waiting !== 0n) continue
    const holding = holdingOf(w)
    if (holding >= cfg.lowUsdc) continue
    const amount = minBig(cfg.walletUsdc - holding, usdcLeft)
    if (amount >= USDC) {
      out.push({ to: w.address, token: 'usdc', amount, why: holding === 0n ? 'unfunded' : 'usdc_low' })
      usdcLeft -= amount
    }
  }
  return out
}

const minBig = (a: bigint, b: bigint) => (a < b ? a : b)

/**
 * One funding view per wallet from its view on every book: USDC and gas are the wallet's own, the margin is the sum
 * over the books (each counted at equity when that is lower), and it counts as in a position or waiting when it is
 * on any book. `rows[k][i]` is wallet i on book k, in the same wallet order on every book.
 */
export function combineWallets(rows: WalletView[][]): FundingWallet[] {
  const first = rows[0] ?? []
  return first.map((w, i) => {
    let margin = 0n
    let size = 0n
    let waiting = 0n
    for (const book of rows) {
      const v = book[i]
      if (v.address !== w.address) throw Error('wallet order differs between books')
      margin += v.equity !== null && v.equity < v.collateral ? (v.equity > 0n ? v.equity : 0n) : v.collateral
      if (size === 0n) size = v.size
      if (waiting === 0n) waiting = v.waiting
    }
    return { address: w.address, usdc: w.usdc, gas: w.gas, size, waiting, collateral: margin, equity: null }
  })
}

/** Whether the funder can cover what the wallets need. Low when it cannot pay today's planned top-ups or one full top-up. */
export type FunderStatus = { low: boolean; usdcLow: boolean; gasLow: boolean; usdc: bigint; gas: bigint; wantedUsdc: bigint; wantedGas: bigint }
export function funderStatus(wallets: FundingWallet[], ledger: FundingLedger, funder: { usdc: bigint; gas: bigint }, cfg: SimConfig): FunderStatus {
  const plenty = { usdc: 2n ** 128n, gas: 2n ** 129n }
  let wantedUsdc = 0n
  let wantedGas = 0n
  for (const t of planFunding(wallets, ledger, plenty, cfg)) {
    if (t.token === 'usdc') wantedUsdc += t.amount
    else wantedGas += t.amount
  }
  // planFunding keeps half the funder's gas for its own transactions
  const gasSpendable = funder.gas / 2n
  const usdcLow = funder.usdc < wantedUsdc || funder.usdc < cfg.walletUsdc
  const gasLow = gasSpendable < wantedGas || gasSpendable < cfg.walletGas
  return { low: usdcLow || gasLow, usdcLow, gasLow, usdc: funder.usdc, gas: funder.gas, wantedUsdc, wantedGas }
}

/** USDC (1e6) a wallet holds: its balance plus its margin in the book, counted at equity when that is lower. */
export function holdingOf(w: Pick<WalletView, 'usdc' | 'equity' | 'collateral'>): bigint {
  return w.usdc + usdcOf(w.equity !== null && w.equity < w.collateral ? w.equity : w.collateral)
}

export class LimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LimitError'
  }
}

/**
 * Checked by `fundTick` right before each transfer is signed, against the ledger as it stands then (earlier and
 * pending transfers included) and the wallet's balance as read at the start of the tick.
 */
export function assertTransfer(t: Transfer, ledger: FundingLedger, cfg: SimConfig, holdingAfter: bigint) {
  if (t.amount <= 0n) throw new LimitError('transfer amount must be positive')
  if (t.token === 'usdc') {
    if (holdingAfter > cfg.walletUsdc) throw new LimitError(`USDC transfer would leave ${t.to} above SIM_WALLET_USDC`)
    if (BigInt(ledger.usdcToday) + t.amount > cfg.dailyUsdc) throw new LimitError('USDC transfer would pass SIM_DAILY_USDC')
  } else {
    if (holdingAfter > cfg.walletGas) throw new LimitError(`gas transfer would leave ${t.to} above SIM_WALLET_GAS_ETH`)
    if (BigInt(ledger.gasToday) + t.amount > cfg.dailyGas) throw new LimitError('gas transfer would pass SIM_DAILY_GAS_ETH')
  }
}

/** Checked right before a wallet signs each step (with the market's config): no open above SIM_MAX_SIZE_<MARKET>, no deposit above SIM_WALLET_USDC. */
export function assertStep(s: Step, cfg: SimConfig) {
  if (s.kind === 'open' && (s.size <= 0n || s.size > cfg.maxSize)) throw new LimitError(`open size outside (0, SIM_MAX_SIZE_${cfg.market ?? 'ETH'}]`)
  if ((s.kind === 'deposit' || s.kind === 'approve') && s.usdc > cfg.walletUsdc) throw new LimitError(`${s.kind} above SIM_WALLET_USDC`)
}

/** Adds a sent transfer to the ledger. */
export function recordTransfer(l: FundingLedger, t: Transfer): FundingLedger {
  const add = (a: string) => (BigInt(a) + t.amount).toString()
  return t.token === 'usdc'
    ? { ...l, usdcToday: add(l.usdcToday), usdcTotal: add(l.usdcTotal), transfers: l.transfers + 1 }
    : { ...l, gasToday: add(l.gasToday), gasTotal: add(l.gasTotal), transfers: l.transfers + 1 }
}
