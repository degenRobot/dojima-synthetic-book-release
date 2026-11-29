/**
 * How it works (#/how): the Synthetic Book explained against Paper Trade. A hero, a sticky section index, seven
 * numbered sections with four figures (book/howFigures.tsx), an interactive matching example and links out.
 * Every number quoted is the deployed contract's: read live from the books, or DEPLOYED_TERMS until the reads land.
 * Section links are `#/how/<id>`.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { Facts, Fold, Head, Index, LinkCard, More, Plate, Rv, Sec, useActiveSection, useHashLanding, type Section } from '../explainer'
import { MatchSketch } from '../book/MatchSketch'
import { liquidationFigure, poolFigure, positionFigure, queueFigure } from '../book/howFigures'
import { matchSplit } from '../book/howMath'
import { DEPLOYED_TERMS, pct, termsOf } from '../book/terms'
import { useBook, type BookState } from '../book/book'
import { labsAddresses } from '../book/addresses'
import { TRADE_MARKETS, tradeHref } from '../config/tradeMarkets'
import { money } from '../book/synthetic'
import '../book/how.css'

const BASE = '/how'
const PAPER_TRADE = 'https://docs.papertrade.xyz/learn/trades-pricing/'
const REPO = 'https://github.com/degenRobot/dojima-synthetic-book'
const EXPLORER = 'https://explorer.testnet.riselabs.xyz/address/'

const SECTIONS: readonly Section[] = [
  { id: 'trade', title: 'What you trade', short: 'Trade' },
  { id: 'queue', title: 'Matching and the queue', short: 'Queue' },
  { id: 'pool', title: 'The pool', short: 'Pool' },
  { id: 'compare', title: 'Compared with Paper Trade', short: 'Paper Trade' },
  { id: 'liquidation', title: 'Liquidation', short: 'Liquidation' },
  { id: 'try', title: 'Try the matching', short: 'Try it' },
  { id: 'more', title: 'Sources and links', short: 'Links' },
]

const ETH = TRADE_MARKETS.find((m) => m.base === 'ETH')
const BTC = TRADE_MARKETS.find((m) => m.base === 'BTC')

function Hero() {
  return (
    <section className="xp-hero">
      <div className="xp-hero__copy">
        <p className="eyebrow">How it works</p>
        <h1 className="xp-h1">How the Synthetic Book works</h1>
        <p className="lede">
          Like Paper Trade, you trade at the venue’s mid with no spread. Unlike Paper Trade, traders are matched against each other first, and only the net
          rests on RISEx, as one order.
        </p>
        <div className="xp-specs" aria-label="In short">
          {['Fills at the RISEx mid', 'Trader matched to trader', 'One resting RISEx order', 'ETH and BTC, testnet'].map((s) => (
            <span key={s} className="xp-spec">
              {s}
            </span>
          ))}
        </div>
        <div className="xp-actions">
          <a className="btn btn-primary" href={tradeHref('eth', 'synthetic')}>
            Trade ETH
          </a>
          <a className="btn btn-ghost" href={`#${BASE}/try`}>
            Try the matching
          </a>
        </div>
      </div>
      <div className="xp-hero__art">
        <MatchSketch />
      </div>
    </section>
  )
}

/** The compared-with-Paper-Trade table: Paper Trade from its docs, the book from the deployed contracts. */
function CompareTable({ eth, btc }: { eth: ReturnType<typeof termsOf>; btc: ReturnType<typeof termsOf> }) {
  const both = (f: (t: typeof eth) => string) => (f(eth) === f(btc) ? f(eth) : `${f(eth)} on ETH, ${f(btc)} on BTC`)
  const rows: [string, string, string, boolean?][] = [
    ['Fill price', 'Hyperliquid’s mid, no spread', 'RISEx’s mid when matched; the resting order’s price (the mid when it was placed, to the tick) when RISEx fills it. A close sent to market takes RISEx’s fill price.'],
    ['Counterparty', 'Paper Trade’s own liquidity pool', 'Another trader, or RISEx through the resting order. The pool is not meant to hold a position of its own.', true],
    ['Fee to open', 'None', `${pct(eth.tradeFee)} of order value`, true],
    ['Fee on a losing close', 'None', `${pct(eth.tradeFee)} of order value`, true],
    ['Fee on a winning close', '2% of the gain left after a haircut, which holds back part of small wins', `${pct(eth.tradeFee)} of order value, plus ${both((t) => pct(t.winFee))} of the profit`, true],
    ['Funding', 'None', 'None for traders. The pool pays it on the book’s RISEx position.'],
    ['Margin', 'Isolated, one margin per position', 'One margin balance per trader in each book; add any time, withdraw what your position doesn’t need', true],
    ['Maximum leverage', '1000×', both((t) => `${t.maxLeverage}×`), true],
    [
      'Liquidation',
      'At a bust price about 0.05% before zero equity; the whole margin is forfeited',
      `Once equity falls below the maintenance share of position value (${both((t) => pct(t.maintenance))}), anyone can close it. The caller gets up to ${pct(eth.liquidationReward)} of the value closed, and you keep what is left.`,
      true,
    ],
    ['Who funds the pool', 'Nobody deposits; it grows from traders’ losses', 'Anyone can add USDC for shares at pool value', true],
  ]
  return (
    <Rv className="xp-table-wrap">
      <table className="xp-table how-compare">
        <thead>
          <tr>
            <th scope="col">
              <span className="sr-only">Rule</span>
            </th>
            <th scope="col">Paper Trade</th>
            <th scope="col">Synthetic Book, live on testnet</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([k, pt, us, diff]) => (
            <tr key={k} className={diff ? 'diff' : undefined}>
              <th scope="row">{k}</th>
              <td>{pt}</td>
              <td>{us}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Rv>
  )
}

/** The live queue of one book, in a sentence. */
function queueWords(b: BookState | undefined, base: string) {
  if (!b) return 'Reading the book…'
  if (b.queueSide === 0 || b.waiting <= 0) return `Nobody is waiting on the ${base} book right now: the next trader joins an empty queue.`
  const side = b.queueSide > 0 ? 'long' : 'short'
  const expired = b.restingExpiry > 0 && b.restingExpiry <= Date.now() / 1000
  const order =
    b.restingPrice > 0 && !expired
      ? ` RISEx holds one resting ${b.queueSide > 0 ? 'buy' : 'sell'} at ${money(b.restingPrice)}.`
      : b.restingPrice > 0
        ? ' Its resting order on RISEx has expired; the next trade or Update the book places a fresh one.'
        : ' No order rests on RISEx for it right now; it waits for a trader on the other side or the next update.'
  return `${b.waiting.toLocaleString('en-US', { maximumFractionDigits: 4 })} ${base} ${side} is waiting on the ${base} book right now.${order}`
}

function TryMatching({ b }: { b?: BookState }) {
  const [longs, setLongs] = useState(0.9)
  const [shorts, setShorts] = useState(0.5)
  const m = matchSplit(longs, shorts)
  const max = 2
  const fmt = (x: number) => `${x.toLocaleString('en-US', { maximumFractionDigits: 3 })} ETH`
  const sideWord = m.side > 0 ? 'long' : 'short'
  return (
    <Rv className="how-try" delay={60}>
      <div className="how-try__controls">
        <label>
          <span>Longs arriving</span>
          <b>{fmt(longs)}</b>
          <input type="range" min={0} max={max} step={0.05} value={longs} onChange={(e) => setLongs(Number(e.target.value))} aria-label="Longs arriving, in ETH" />
        </label>
        <label>
          <span>Shorts arriving</span>
          <b>{fmt(shorts)}</b>
          <input type="range" min={0} max={max} step={0.05} value={shorts} onChange={(e) => setShorts(Number(e.target.value))} aria-label="Shorts arriving, in ETH" />
        </label>
      </div>
      <div className="how-try__bars" aria-hidden="true">
        <div className="how-try__row">
          <span>Longs</span>
          <div className="how-try__track">
            <i className="m" style={{ width: `${(m.matched / max) * 100}%` }} />
            {m.side > 0 ? <i className="w" style={{ width: `${(m.waiting / max) * 100}%` }} /> : null}
          </div>
        </div>
        <div className="how-try__row">
          <span>Shorts</span>
          <div className="how-try__track">
            <i className="m" style={{ width: `${(m.matched / max) * 100}%` }} />
            {m.side < 0 ? <i className="w" style={{ width: `${(m.waiting / max) * 100}%` }} /> : null}
          </div>
        </div>
        <div className="how-try__key">
          <span>
            <i className="m" /> matched at the mid
          </span>
          <span>
            <i className="w" /> waits in the queue
          </span>
        </div>
      </div>
      <p className="how-try__out" aria-live="polite">
        {m.matched > 0 ? <><b>{fmt(m.matched)}</b> matches now, trader to trader, at the RISEx mid. Nothing trades on RISEx for it. </> : <>Nothing matches yet. </>}
        {m.side === 0 ? (
          m.matched > 0 ? <>Nothing is left over, so no order rests on RISEx.</> : <>Move a slider to add traders.</>
        ) : m.rests ? (
          <>
            <b>{fmt(m.waiting)} {sideWord}</b> waits in the queue, and the book rests one {m.side > 0 ? 'buy' : 'sell'} for exactly {fmt(m.waiting)} on RISEx at the mid.
          </>
        ) : (
          <>
            <b>{fmt(m.waiting)} {sideWord}</b> waits for a trader on the other side. It is under RISEx’s 0.1 ETH minimum order, so no order rests.
          </>
        )}
      </p>
      <p className="how-try__live">{queueWords(b, 'ETH')}</p>
    </Rv>
  )
}

/** Keeps the sticky section index under the app header, whose height changes when the nav wraps on phones. */
function useHeaderOffset(page: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const header = document.querySelector<HTMLElement>('.desk-nav')
    const el = page.current
    if (!header || !el || !('ResizeObserver' in window)) return
    const ro = new ResizeObserver(() => el.style.setProperty('--xp-bar', `${Math.round(header.getBoundingClientRect().height)}px`))
    ro.observe(header)
    return () => ro.disconnect()
  }, [page])
}

export function HowPage() {
  const art = useRef<HTMLElement>(null)
  const page = useRef<HTMLDivElement>(null)
  useHeaderOffset(page)
  const active = useActiveSection(SECTIONS, BASE)
  useHashLanding(SECTIONS, BASE)
  const ethBook = useBook(ETH?.book?.address, !!ETH?.book).data
  const btcBook = useBook(BTC?.book?.address, !!BTC?.book).data
  const eth = termsOf(ethBook, DEPLOYED_TERMS.ETH)
  const btc = termsOf(btcBook, DEPLOYED_TERMS.BTC)
  const figs = useMemo(() => ({ f1: positionFigure(), f2: queueFigure(), f3: poolFigure(), f4: liquidationFigure() }), [])
  const drawn = typeof location !== 'undefined' && /[?&]drawn=1/.test(location.search)
  const ethProxy = labsAddresses.proxies.syntheticBook
  const btcProxy = BTC?.book?.address

  return (
    <div ref={page} className={`xp how${drawn ? ' xp-drawn' : ''}`}>
      <Hero />
      <div className="xp-body">
        <Index sections={SECTIONS} active={active} art={art} base={BASE} />
        <article ref={art} className="xp-main">
          <Sec id="trade">
            <Head n={1} kicker="The position" title="What you trade">
              A synthetic long or short on ETH or BTC. It fills at the RISEx mid, its profit and loss follow the RISEx mark, and your margin sits in the book.
            </Head>
            <Plate n={1} title="One position, priced by RISEx" {...figs.f1} caption="The figures are an example. You never hold a RISEx position yourself: the book holds one for all its traders." />
            <Facts
              items={[
                ['Markets', 'ETH and BTC, one book each'],
                ['Leverage', `up to ${eth.maxLeverage}× ETH, ${btc.maxLeverage}× BTC`],
                ['Funds', 'test USDC on RISE testnet'],
              ]}
            />
            <More
              items={[
                <>
                  Each market is its own contract, pool and RISEx account: <b>SyntheticQueueBook</b> for ETH (market 2) and <b>SyntheticQueueBookRouted</b> for BTC (market 1).
                </>,
                <>
                  Margin goes in with <span className="mono">depositMargin</span> and out with <span className="mono">withdrawMargin</span>, as long as what is left still covers initial margin on your position and on any open you have waiting.
                </>,
                <>
                  Initial margin is position value ÷ maximum leverage, plus the fee on the order. An open refuses to flip a long into a short in one order.
                </>,
                <>
                  Opens are refused while the RISEx mid is more than {pct(eth.maxMidMark)} (ETH) or {pct(btc.maxMidMark)} (BTC) from the mark.
                </>,
              ]}
            />
          </Sec>

          <Sec id="queue">
            <Head n={2} kicker="Matching" title="Matching and the queue">
              A new long first meets shorts that are waiting, at the mid. Whatever is left waits in one queue, and the book rests one order on RISEx for that size.
            </Head>
            <Plate n={2} title="Matched first, the net rests on RISEx" {...figs.f2} caption="There is only ever one queue, on one side, and one resting order whose size equals the queue." />
            <Facts
              items={[
                ['Matched', 'at the RISEx mid, both sides'],
                ['Waiting', 'oldest first, one side only'],
                ['On RISEx', 'one post-only order at the mid'],
              ]}
            />
            <Rv className="xp-callout">
              <span>
                <b>Update the book.</b> RISEx can fill the resting order between two transactions. The next trade settles it, a keeper does it when one is running, and the trade
                page offers <b>Update the book</b> so anyone can do it by hand.
              </span>
            </Rv>
            <More
              items={[
                <>
                  No order rests when the queue is under RISEx’s minimum, when one side of RISEx’s book is empty, or when the mid is outside the gate from the mark. The order
                  then waits for the next trade or for <b>Update the book</b>.
                </>,
                <>
                  The resting price is the mid rounded to RISEx’s tick: down for a buy, up for a sell. It fills at that price even if the market moves, which is why a keeper
                  re-prices it.
                </>,
                <>
                  Exits match waiting traders at the mid, or at the mark when the mid is outside the gate.
                </>,
                <>
                  <span className="mono">open(long, size)</span> settles RISEx fills, matches the other side oldest first at the mid, queues the rest, and cancels and re-places the
                  resting order for the new queue total.
                </>,
                <>
                  Fills are read from the change in the book’s RISEx position, not from the order. A queued trader whose share has filled shows as holding a position before anyone
                  transacts.
                </>,
                <>
                  <span className="mono">close(size)</span> goes through the queue with no slippage but may wait. <span className="mono">closeAtMarket(size, worstPrice)</span>{' '}
                  matches waiting traders, then sends the rest to RISEx as an immediate order and pays its fill price and taker fee.
                </>,
                <>
                  <span className="mono">tendOrder()</span> (Update the book) settles fills and re-places the order at the current mid. Anyone may call it.
                </>,
                <>The resting order expires on RISEx after at most two 5-minute units, a backstop if no keeper renews it.</>,
                <>RISEx’s minimum order is 0.1 ETH (0.0001 BTC). A smaller remainder rests nowhere and waits for a trader on the other side.</>,
              ]}
            />
          </Sec>

          <Sec id="pool">
            <Head n={3} kicker="Liquidity" title="The pool">
              Liquidity providers fund a pool that sits in the book’s RISEx account beside traders’ margin. It is built to hold no position of its own: the book keeps its RISEx
              position equal to the traders’ net.
            </Head>
            <Plate n={3} title="Where the money sits" {...figs.f3} caption="One RISEx account per book. The pool’s money is margin for the book’s RISEx position too." />
            <div className="xp-cards">
              <Rv className="xp-card raised">
                <h3>Why leverage can exceed RISEx’s</h3>
                <p>
                  RISEx allows 50× on ETH; the ETH book allows {eth.maxLeverage}×. The book’s RISEx position is margined by everyone’s money in its account, pool included, so a
                  trader’s small margin is enough. If a loss runs past that margin, the pool pays the difference.
                </p>
              </Rv>
              <Rv className="xp-card raised" delay={80}>
                <h3>Traders pay no funding</h3>
                <p>The book’s RISEx position pays or receives RISEx funding, and that lands on the pool. Traders are not charged for holding a position.</p>
              </Rv>
              <Rv className="xp-card" delay={120}>
                <h3>What the pool earns</h3>
                <p>
                  {pct(eth.tradeFee)} of every fill’s value, and {pct(eth.winFee)} (ETH) or {pct(btc.winFee)} (BTC) of the profit on a winning close.
                </p>
              </Rv>
              <Rv className="xp-card" delay={160}>
                <h3>What the pool pays</h3>
                <p>Funding on the RISEx position, losses past a trader’s margin, and slippage on liquidations that margin does not cover.</p>
              </Rv>
            </div>
            <More
              items={[
                <>
                  <span className="mono">addLiquidity</span> mints shares at pool value; <span className="mono">removeLiquidity</span> burns them and pays out at once, unless that
                  would leave the pool below its cover.
                </>,
                <>
                  When RISEx changes the book’s position outside the queue (a fill nobody was waiting behind, or RISEx liquidating the book’s own account), the pool carries that
                  position until the owner closes it with <span className="mono">flattenToNet()</span>.
                </>,
                <>Pool value = the RISEx account’s equity − traders’ margin − traders’ unrealised profit.</>,
                <>New risk is refused unless pool value stays above a set share of the larger side’s position value (10% on both books today), and each side is capped ({eth.sideCap} ETH, {btc.sideCap} BTC).</>,
                <>Known open risks, all the pool’s: a resting order fills at its own price however far the market moved, and a trader past bankruptcy counts at negative equity until liquidated, so an LP can leave ahead of that loss.</>,
              ]}
            />
          </Sec>

          <Sec id="compare">
            <Head n={4} kicker="Against Paper Trade" title="Compared with Paper Trade">
              The book’s first design followed Paper Trade: no spread, a fee on wins. What runs today keeps the mid price but charges a fee on order size too, and puts another trader or
              RISEx on the other side instead of the pool.
            </Head>
            <CompareTable eth={eth} btc={btc} />
            <Rv className="xp-callout warn">
              <span>
                <b>Not the archived plan.</b> The book’s design notes describe a next version with no fee on order size and 2% of profit, as Paper Trade charges. That version is not
                deployed. The table shows what the contracts do now.
              </span>
            </Rv>
            <More
              summary="Sources for the table"
              items={[
                <>
                  Paper Trade: <a href={PAPER_TRADE}>Trades and pricing</a>, wins and losses, and liquidations in its docs (contract set 2, read 28 November 2026).
                </>,
                <>
                  The book: <span className="mono">params()</span> and <span className="mono">tradeFeeBps()</span> on each deployed proxy, read live on this page.
                </>,
                <>
                  Fee on order size: <span className="mono">tradeFeeBps</span> of every fill’s size × price, open and close. Profit fee: <span className="mono">winFeeBps</span> of
                  realised profit on a reducing fill.
                </>,
              ]}
            />
          </Sec>

          <Sec id="liquidation">
            <Head n={5} kicker="Risk" title="Liquidation">
              When your equity falls below the maintenance line, anyone can close your position. You keep whatever margin is left after the close, the caller’s reward and the fee.
            </Head>
            <Plate n={4} title="Below the line, anyone can close it" {...figs.f4} caption="The price path is an example. Equity is margin plus profit or loss at the RISEx mark." />
            <Facts
              items={[
                ['Maintenance', `${pct(eth.maintenance)} ETH, ${pct(btc.maintenance)} BTC`],
                ['Reward', `up to ${pct(eth.liquidationReward)} of value closed`],
                ['Market limit', `${pct(eth.marketSlippage)} ETH, ${pct(btc.marketSlippage)} BTC from mark`],
              ]}
            />
            <More
              items={[
                <>
                  <span className="mono">liquidate(trader)</span> checks equity at the mark against maintenance × position value. A trader cannot liquidate themself.
                </>,
                <>
                  It tries to close the whole position: waiting traders on the other side first (at the mid, or the mark when the mid is outside the gate), then an immediate RISEx
                  order limited to the market limit from mark. RISEx may fill only part, or nothing; what is left can be liquidated again.
                </>,
                <>The caller’s reward comes out of the trader’s remaining margin first, capped at what is left, then the fee on order size. Slippage past the margin is the pool’s.</>,
                <>Below maintenance, a close through the queue is refused. A close at market can still go through if it leaves equity at or above zero.</>,
              ]}
            />
          </Sec>

          <Sec id="try">
            <Head n={6} kicker="Interactive" title="Try the matching">
              Drag the longs and shorts arriving at once and see what matches trader to trader and what would rest on RISEx. Nothing is signed or sent.
            </Head>
            <TryMatching b={ethBook} />
          </Sec>

          <Sec id="more" className="xp-sec--end xp-end">
            <Head n={7} kicker="Read further" title="Sources and links" />
            <div className="xp-links">
              <LinkCard href={tradeHref('eth', 'synthetic')} title="Trade ETH" sub="Open a synthetic long or short" />
              <LinkCard href="#/liquidity" title="Liquidity" sub="The pools, fees and liquidations" />
              <LinkCard href={PAPER_TRADE} title="Paper Trade docs" sub="Trades and pricing" external />
              <LinkCard href={`${REPO}/blob/main/docs/design/synthetic-book-queue.md`} title="The queue design" sub="How matching and the resting order work" external />
              <LinkCard href={`${REPO}/blob/main/docs/research/fee-models-2026-11.md`} title="Fee models" sub="Why both fees, and what was considered" external />
              <LinkCard href={REPO} title="Source code" sub="Contracts, app and keeper" external />
            </div>
            <Rv className="how-addresses">
              <Fold summary="Contracts and addresses on RISE testnet">
                <table className="xp-table">
                  <tbody>
                    <tr>
                      <td>ETH book (also the order router)</td>
                      <td>
                        <a className="mono" href={`${EXPLORER}${ethProxy}`}>
                          {ethProxy}
                        </a>
                      </td>
                    </tr>
                    {btcProxy ? (
                      <tr>
                        <td>BTC book</td>
                        <td>
                          <a className="mono" href={`${EXPLORER}${btcProxy}`}>
                            {btcProxy}
                          </a>
                        </td>
                      </tr>
                    ) : null}
                    <tr>
                      <td>RISEx perps manager</td>
                      <td>
                        <a className="mono" href={`${EXPLORER}${labsAddresses.risex.perpsManager}`}>
                          {labsAddresses.risex.perpsManager}
                        </a>
                      </td>
                    </tr>
                    <tr>
                      <td>Test USDC</td>
                      <td>
                        <a className="mono" href={`${EXPLORER}${labsAddresses.risex.usdc}`}>
                          {labsAddresses.risex.usdc}
                        </a>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </Fold>
            </Rv>
            {import.meta.env.BASE_URL !== '/' ? (
              <p className="xp-p how-hub">
                Part of <a href="/">Dojima Labs</a>, testnet experiments.
              </p>
            ) : null}
          </Sec>
        </article>
      </div>
    </div>
  )
}
