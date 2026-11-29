import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { BookFill } from './book'
import { BookTradeRows, groupTrades, tradeSize } from './bookTrades'

const E = 10n ** 18n
const wad = (n: number) => BigInt(Math.round(n * 1e8)) * (E / 10n ** 8n)

let n = 0
function fill(o: { tx: string; delta: number; price?: number; source?: 'queue' | 'resting' | 'market'; account?: string; block?: number }): BookFill {
  n += 1
  return {
    id: `${o.tx}:${n}`,
    experiment: 'book',
    contract: 'book',
    event: 'Filled',
    block: o.block ?? 1_234_567,
    tx: o.tx,
    logIndex: n,
    kind: 'fill',
    label: 'Filled',
    account: o.account,
    fill: { source: o.source ?? 'market', sizeDelta: wad(o.delta).toString(), price: wad(o.price ?? 64_000).toString(), newSize: '0', realizedPnl: '0', fee: '0' },
  } as unknown as BookFill
}

const A = '0x1111111111111111111111111111111111111111'
const B = '0x2222222222222222222222222222222222222222'

describe('tradeSize', () => {
  it('keeps the market digits: 0.00282 BTC is not 0.0028', () => {
    expect(tradeSize(0.00282, 6)).toBe('0.00282')
    expect(tradeSize(-0.006523, 6)).toBe('0.006523')
    expect(tradeSize(0.18, 3)).toBe('0.18')
  })
})

describe('groupTrades', () => {
  it('collapses the two fills of one queue match into one matched row', () => {
    const rows = groupTrades([fill({ tx: '0xaa', delta: 0.00282, source: 'queue', account: A }), fill({ tx: '0xaa', delta: -0.00282, source: 'queue', account: B })])
    expect(rows).toHaveLength(1)
    expect(rows[0].kind).toBe('matched')
    if (rows[0].kind === 'matched') {
      expect(rows[0].buy.account).toBe(A)
      expect(rows[0].sell.account).toBe(B)
    }
  })

  it('does not pair fills of another transaction, price or size, nor a lone queue fill', () => {
    const rows = groupTrades([
      fill({ tx: '0xaa', delta: 0.5, source: 'queue' }),
      fill({ tx: '0xbb', delta: -0.5, source: 'queue' }),
      fill({ tx: '0xcc', delta: 0.5, source: 'queue', price: 100 }),
      fill({ tx: '0xcc', delta: -0.5, source: 'queue', price: 101 }),
      fill({ tx: '0xdd', delta: 0.5, source: 'queue' }),
      fill({ tx: '0xdd', delta: -0.4, source: 'queue' }),
    ])
    expect(rows.every((r) => r.kind === 'single')).toBe(true)
    expect(rows).toHaveLength(6)
  })

  it('keeps two market fills of the same transaction as two trades', () => {
    expect(groupTrades([fill({ tx: '0xee', delta: 1 }), fill({ tx: '0xee', delta: -1 })])).toHaveLength(2)
  })
})

describe('BookTradeRows', () => {
  const sims = new Set([A])
  const html = renderToStaticMarkup(
    createElement(BookTradeRows, {
      sims,
      digits: 6,
      items: [fill({ tx: '0x01', delta: 0.00282, price: 64_000.5, account: A, source: 'market' }), fill({ tx: '0x02', delta: 0.5, source: 'queue', account: A }), fill({ tx: '0x02', delta: -0.5, source: 'queue', account: B })],
    }),
  )

  it('shows a BTC size at full digits, not cut to four', () => {
    expect(html).toContain('>0.00282<')
    expect(html).not.toContain('>0.0028<')
  })

  it('lists a matched pair once, labelled, naming buyer and seller', () => {
    expect((html.match(/data-testid="book-trade"/g) ?? []).length).toBe(2)
    expect(html.match(/data-kind="matched"/g)).toHaveLength(1)
    expect(html).toContain('Matched')
    expect(html).toContain('bought from')
  })

  it('says buy or sell in words, with the short address and the sim mark', () => {
    expect(html).toContain('>Buy<')
    expect(html).toContain('0x1111…1111')
    expect(html).toContain('>sim<')
  })
})
