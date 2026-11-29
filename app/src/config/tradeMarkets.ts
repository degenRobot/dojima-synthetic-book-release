import type { Address } from 'viem'
import { labsAddress, labsAddresses } from '../book/addresses'

/**
 * A synthetic book for one market. Each `SyntheticQueueBook` proxy serves exactly one RISEx market (its `marketId`
 * is immutable), so a second market's book is a second entry here: its proxy address and RISEx's size rules.
 */
export type BookSpec = {
  address: Address
  /** Base asset, as the ticket labels sizes. */
  base: string
  /** RISEx size step and minimum order for the market, in the base asset. */
  step: number
  minOrder: number
  /** One line the queue panel shows about this book (no keeper yet, thin market). */
  note?: string
}

export type TradeMarket = {
  /** RISEx market id on testnet. */
  id: number
  /** URL segment: #/trade/<slug>. */
  slug: string
  base: string
  symbol: string
  /** The synthetic book for this market, when one is deployed. */
  book?: BookSpec
  /** Shown in the ticket when there is no book yet. */
  bookPending?: string
}

const BTC_BOOK = labsAddress('syntheticBookBtc.proxy')

/** RISEx testnet markets the Trade page lists, in selector order. */
export const TRADE_MARKETS: TradeMarket[] = [
  {
    id: 2,
    slug: 'eth',
    base: 'ETH',
    symbol: 'ETH/USDC',
    book: { address: labsAddresses.proxies.syntheticBook, base: 'ETH', step: 0.001, minOrder: 0.1 },
  },
  {
    id: 1,
    slug: 'btc',
    base: 'BTC',
    symbol: 'BTC/USDC',
    // Read from the ledger (addresses.testnet.json), like the ETH book; it places its orders through the ETH book's router.
    book: BTC_BOOK && {
      address: BTC_BOOK,
      base: 'BTC',
      step: 0.000001,
      minOrder: 0.0001,
      note: 'BTC is thin on testnet: expect orders to rest for a while. A keeper settles fills and re-prices the resting order; Update the book does the same by hand.',
    },
    bookPending: 'No BTC synthetic book is recorded in this build’s address ledger.',
  },
]

export const DEFAULT_MARKET = TRADE_MARKETS[0]

export function marketBySlug(slug: string | undefined, markets = TRADE_MARKETS): TradeMarket | undefined {
  return markets.find((m) => m.slug === slug?.toLowerCase())
}

export function marketById(id: number, markets = TRADE_MARKETS): TradeMarket | undefined {
  return markets.find((m) => m.id === id)
}

/** The market for an underlying, by its base symbol ("ETH"); a pledged WETH is priced at this market's mark. */
export function marketByBase(base: string, markets = TRADE_MARKETS): TradeMarket | undefined {
  return markets.find((m) => m.base === base.toUpperCase())
}

/** Every market with a synthetic book, for the Liquidity page. */
export function bookMarkets(markets = TRADE_MARKETS): (TradeMarket & { book: BookSpec })[] {
  return markets.filter((m): m is TradeMarket & { book: BookSpec } => !!m.book)
}

export type TradeMode = 'synthetic'

export type TradeRoute = { market: TradeMarket; mode: TradeMode }

 /** Resolves the market for the synthetic desk. */
export function parseTradeRoute(route: string, markets = TRADE_MARKETS): TradeRoute {
  const [, head, slug] = route.split('/')
  const market = (head === 'trade' && marketBySlug(slug, markets)) || markets[0]
  return { market, mode: 'synthetic' }
}

/**
 * The route to show for a trade route that names an unknown market or mode (`#/trade/sol`): the market and mode the
 * page actually renders, so the address bar never says one market while the page trades another. Undefined when the
 * route is already what the page shows (a bare `#/trade` or `#/trade/<market>` is fine as it is).
 */
export function canonicalTradeRoute(route: string, markets = TRADE_MARKETS): string | undefined {
  const [, head, slug, rawMode, ...rest] = route.split('/')
  if (head !== 'trade' || slug === undefined) return undefined
  const { market, mode } = parseTradeRoute(route, markets)
  const slugOk = market.slug === slug
  const modeOk = rawMode === undefined || rawMode === mode
  return slugOk && modeOk && !rest.length ? undefined : tradeHref(market, rawMode === undefined && slugOk ? undefined : mode, '/trade').slice(1)
}

/** The testnet desk's address for a route the app resolved to `/trade/...`. */
export const TRADE_BASE = '/trade'

export function tradeHash(route: string, base = TRADE_BASE) {
  return '#' + base + route.slice('/trade'.length)
}

export function tradeHref(market: TradeMarket | string, mode?: TradeMode, base = TRADE_BASE) {
  const slug = typeof market === 'string' ? market : market.slug
  return `#${base}/${slug}${mode ? `/${mode}` : ''}`
}

/** Whether the ticket can offer the synthetic book for a market. */
export function bookAvailable(market: TradeMarket) {
  return !!market.book
}
