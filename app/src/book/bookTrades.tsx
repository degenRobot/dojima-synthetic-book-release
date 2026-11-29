import type { BookFill } from './book'
import { FILL_SOURCE } from './book'
import { explorerTestnetTx } from '../kit/onchain'
import { isSim } from './sim'
import { shortAddr } from '../lib/format'
import type { Address } from 'viem'

/** A row of the book's Trades list: one fill, or the two fills of one queue match shown as a single trade. */
export type TradeRow = { kind: 'single'; fill: BookFill } | { kind: 'matched'; buy: BookFill; sell: BookFill }

const sizeOf = (f: BookFill) => Number(f.fill.sizeDelta) / 1e18

/**
 * A queue match writes two `Filled` events in one transaction: the same price and size, one buying and one selling.
 * Listed as two rows they read as two trades, so those two collapse into one `matched` row. Everything else stays a
 * row of its own. Order is kept (the pair sits where its first fill was); a fill with no partner stays single.
 */
export function groupTrades(items: BookFill[]): TradeRow[] {
  const used = new Set<string>()
  const rows: TradeRow[] = []
  items.forEach((a, at) => {
    if (used.has(a.id)) return
    used.add(a.id)
    const da = sizeOf(a)
    const partner =
      a.fill.source === 'queue'
        ? items.slice(at + 1).find((b) => !used.has(b.id) && b.tx === a.tx && b.fill.source === 'queue' && b.fill.price === a.fill.price && sizeOf(b) === -da && da !== 0)
        : undefined
    if (!partner) return void rows.push({ kind: 'single', fill: a })
    used.add(partner.id)
    rows.push(da > 0 ? { kind: 'matched', buy: a, sell: partner } : { kind: 'matched', buy: partner, sell: a })
  })
  return rows
}

const price = (f: BookFill) => (Number(f.fill.price) / 1e18).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** Size with the market's own digits (its step's), never fewer: 0.00282 BTC is not 0.0028. */
export const tradeSize = (n: number, digits: number) => Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: digits })

function Who({ a, sims }: { a?: string; sims: Set<string> }) {
  return (
    <>
      {a ? shortAddr(a as Address) : 'unknown'}
      {isSim(sims, a) && <em className="t-sim">sim</em>}
    </>
  )
}

/**
 * The rows of the Trades list. Each row has its price, size and block on one line, and under it in words who traded
 * and how: "Buy" or "Sell" and the short trader address for a lone fill (the colour only repeats it), and for a
 * matched pair one row that names the buyer and the seller.
 */
export function BookTradeRows({ items, sims, digits }: { items: BookFill[]; sims: Set<string>; digits: number }) {
  return (
    <div className="book-side trades">
      {groupTrades(items).map((r) => {
        if (r.kind === 'matched') {
          const f = r.buy
          return (
            <div className="book-row bt-row matched" key={f.id} data-testid="book-trade" data-kind="matched" title="Two traders matched in the book's queue: one trade, listed once">
              <span className="book-price">{price(f)}</span>
              <span className="bt-size">{tradeSize(sizeOf(f), digits)}</span>
              <a href={explorerTestnetTx(f.tx)} target="_blank" rel="noreferrer">
                {f.block.toLocaleString('en-US')}
              </a>
              <span className="bt-meta">
                <b>Matched</b> · <Who a={r.buy.account} sims={sims} /> bought from <Who a={r.sell.account} sims={sims} />
              </span>
            </div>
          )
        }
        const f = r.fill
        const buy = sizeOf(f) > 0
        return (
          <div className={`book-row bt-row ${buy ? 'bid' : 'ask'}`} key={f.id} data-testid="book-trade" data-kind="single" title={FILL_SOURCE[f.fill.source] ?? f.fill.source}>
            <span className="book-price">{price(f)}</span>
            <span className="bt-size">{tradeSize(sizeOf(f), digits)}</span>
            <a href={explorerTestnetTx(f.tx)} target="_blank" rel="noreferrer">
              {f.block.toLocaleString('en-US')}
            </a>
            <span className="bt-meta">
              <b className="bt-side">{buy ? 'Buy' : 'Sell'}</b> · <Who a={f.account} sims={sims} /> · {FILL_SOURCE[f.fill.source] ?? f.fill.source}
            </span>
          </div>
        )
      })}
    </div>
  )
}
