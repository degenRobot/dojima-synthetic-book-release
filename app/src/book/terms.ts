import type { BookState } from './book'

/** The trading terms the How and home pages quote: fees, leverage and liquidation settings of one book. */
export type BookTerms = {
  maxLeverage: number
  /** Liquidatable below this share of position value. */
  maintenance: number
  /** Fee on order size: a share of every fill's value, open and close. */
  tradeFee: number
  /** Share of realised profit the pool keeps on a winning close. */
  winFee: number
  /** Paid to whoever liquidates, as a share of the value closed, from what the trader has left. */
  liquidationReward: number
  /** How far from mark a market close or liquidation may fill. */
  marketSlippage: number
  /** Opens refused while the RISEx mid is further than this from the mark. */
  maxMidMark: number
  /** Most the book carries per side, in the base asset. */
  sideCap: number
}

/**
 * The deployed books' settings, read on chain from `params()` and `tradeFeeBps()` on 28 November 2026 (RISE
 * testnet, implementations as in deploy/testnet.json). The pages show live reads when they arrive and these until then.
 */
export const DEPLOYED_TERMS: Record<'ETH' | 'BTC', BookTerms> = {
  ETH: { maxLeverage: 500, maintenance: 0.001, tradeFee: 0.0005, winFee: 0.1, liquidationReward: 0.005, marketSlippage: 0.01, maxMidMark: 0.0009, sideCap: 20 },
  BTC: { maxLeverage: 10, maintenance: 0.05, tradeFee: 0.0005, winFee: 0.02, liquidationReward: 0.005, marketSlippage: 0.03, maxMidMark: 0.015, sideCap: 0.3 },
}

export function termsOf(b: BookState | undefined, fallback: BookTerms): BookTerms {
  if (!b) return fallback
  return {
    maxLeverage: b.maxLeverage,
    maintenance: b.maintenance,
    tradeFee: b.tradeFee,
    winFee: b.winFee,
    liquidationReward: b.liquidationReward ?? fallback.liquidationReward,
    marketSlippage: b.marketSlippage,
    maxMidMark: b.maxMidMark,
    sideCap: Math.min(b.maxLongOI, b.maxShortOI),
  }
}

/** A rate as a percentage without trailing zeros: 0.1 → "10%", 0.0005 → "0.05%". */
export const pct = (rate: number) => `${Number((rate * 100).toFixed(4))}%`
