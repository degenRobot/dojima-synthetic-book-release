import { describe, expect, it } from 'vitest'
import { TRADE_MARKETS, bookMarkets, canonicalTradeRoute, marketById, parseTradeRoute, tradeHref, type TradeMarket } from './tradeMarkets'

/** The same markets with BTC's book taken out, for the "no book yet" paths. */
const withoutBtcBook: TradeMarket[] = TRADE_MARKETS.map((m) => (m.slug === 'btc' ? { ...m, book: undefined, bookPending: 'No BTC book yet.' } : m))

describe('trade markets', () => {
  it('lists a synthetic book per market: one proxy each', () => {
    expect(marketById(2)?.book?.address).toBe('0xb070893EC0a416AC72ddD77D226f9513B327B1f1')
    expect(marketById(1)?.book?.address).toBe('0x4CebD759CE967967Ca922eA63B6FB96d8fa4B8fb')
    expect(marketById(1)?.book).toMatchObject({ base: 'BTC', step: 0.000001, minOrder: 0.0001 })
    expect(bookMarkets().map((m) => m.slug)).toEqual(['eth', 'btc'])
  })
  it('defaults to the synthetic desk for every market', () => {
    expect(parseTradeRoute('/trade')).toMatchObject({ mode: 'synthetic', market: { slug: 'eth' } })
    expect(parseTradeRoute('/trade/btc')).toMatchObject({ mode: 'synthetic', market: { slug: 'btc' } })
    expect(parseTradeRoute('/trade/eth/credit')).toMatchObject({ mode: 'synthetic' })
    expect(parseTradeRoute('/trade/btc', withoutBtcBook)).toMatchObject({ mode: 'synthetic', market: { slug: 'btc' } })
  })
  it('keeps an explicit synthetic mode on a market without a book, so the ticket can say why', () => {
    expect(parseTradeRoute('/trade/btc/synthetic', withoutBtcBook)).toMatchObject({ mode: 'synthetic', market: { slug: 'btc' } })
  })
  it('falls back to the first market for an unknown one', () => {
    expect(parseTradeRoute('/trade/doge').market.slug).toBe(TRADE_MARKETS[0].slug)
  })
  it('makes a book a config entry, not code', () => {
    expect(bookMarkets(withoutBtcBook).map((m) => m.slug)).toEqual(['eth'])
    expect(bookMarkets().map((m) => m.slug)).toEqual(['eth', 'btc'])
  })
  it('rewrites an unknown market or mode to what the page renders', () => {
    expect(canonicalTradeRoute('/trade/sol')).toBe('/trade/eth/synthetic')
    expect(canonicalTradeRoute('/trade/eth/nonsense')).toBe('/trade/eth/synthetic')
    expect(canonicalTradeRoute('/trade/BTC/credit')).toBe('/trade/btc/synthetic')
    expect(canonicalTradeRoute('/trade/eth/credit/x')).toBe('/trade/eth/synthetic')
    expect(canonicalTradeRoute('/trade')).toBeUndefined()
    expect(canonicalTradeRoute('/trade/btc')).toBeUndefined()
    expect(canonicalTradeRoute('/trade/eth/credit')).toBe('/trade/eth/synthetic')
  })
  it('builds links', () => {
    expect(tradeHref('eth', 'synthetic')).toBe('#/trade/eth/synthetic')
    expect(tradeHref(TRADE_MARKETS[1])).toBe('#/trade/btc')
  })
})
