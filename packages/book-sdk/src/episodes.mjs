// Liquidation episodes on the synthetic queue books (design in docs/design/book-liquidation-episodes.md).
// Pure: book events in, episodes out. Nothing is stored, so rebuilding from the same logs gives the same episodes and
// the same keys, whatever restarted in between. Ponder's API runs it over the `activity` table; the tests run it over
// hand-built logs.

/** `Filled.source` (SyntheticQueueBookCore.Source) */
export const SOURCES = ['queue', 'resting', 'market']

const abs = (v) => (v < 0n ? -v : v)
const big = (v) => (v === null || v === undefined ? 0n : BigInt(v))

/**
 * One activity row (Ponder `activity`, or a decoded log) in the shape the derivation reads. `args` holds the event's
 * raw arguments, numbers as decimal strings or bigints. Rows of other events give null.
 */
export function episodeRow(r) {
  const a = r.args ?? {}
  const base = { event: r.event, block: BigInt(r.block), logIndex: Number(r.logIndex), tx: String(r.tx).toLowerCase(), trader: a.trader ? String(a.trader) : null }
  switch (r.event) {
    case 'Filled':
      return { ...base, delta: big(a.sizeDelta), price: big(a.price), newSize: big(a.newSize), pnl: big(a.realizedPnl), fee: big(a.fee), source: SOURCES[Number(a.source)] ?? 'unknown' }
    case 'Liquidated':
      return { ...base, size: big(a.size), equity: big(a.equity), reward: big(a.reward), liquidator: a.liquidator ? String(a.liquidator) : null }
    case 'LiquidationQueued':
      return { ...base, size: big(a.size), liquidator: a.liquidator ? String(a.liquidator) : null }
    case 'Queued':
    case 'QueueCancelled':
      return { ...base, size: big(a.size) }
    case 'BadDebt':
    case 'MarginDeposited':
      return { ...base, amount: big(a.amount) }
    default:
      return null
  }
}

/** The events the derivation reads: ask Ponder for these only */
export const EPISODE_EVENTS = ['Filled', 'Liquidated', 'LiquidationQueued', 'Queued', 'QueueCancelled', 'BadDebt', 'MarginDeposited']

const order = (x, y) => (x.block === y.block ? x.logIndex - y.logIndex : x.block < y.block ? -1 : 1)

/**
 * Which fills a `Liquidated` log owns: the trader's reducing fills immediately before it in the same transaction, up
 * to |size|. `_liquidate` settles first, so the trader's own earlier queued order can settle in the same transaction
 * as a `Resting` fill before the liquidation's own; walking back from the log and stopping at |size| leaves it out.
 * Returns the set of fill indexes (into `group`) and, per `Liquidated` index, the closed amount found.
 */
function claimsInTx(group) {
  const owned = new Set()
  const found = new Map()
  for (let i = 0; i < group.length; i++) {
    const l = group[i]
    if (l.event !== 'Liquidated') continue
    let want = abs(l.size)
    let got = 0n
    for (let j = i - 1; j >= 0 && got < want; j--) {
      const f = group[j]
      if (f.event === 'BadDebt') continue
      if (f.event !== 'Filled' || owned.has(j)) break
      const before = f.newSize - f.delta
      if (abs(f.newSize) >= abs(before)) break
      owned.add(j)
      got += abs(f.delta)
    }
    found.set(i, got)
    want -= got
  }
  return { owned, found }
}

/**
 * Episodes for one book from its events (any order; sorted here). `meta` names the book: `{ chainId, book, market }`.
 * Each episode belongs to one position lifecycle and carries the transactions and fills that make it up.
 */
export function deriveEpisodes(rows, meta) {
  const book = String(meta.book).toLowerCase()
  const byTrader = new Map()
  for (const r of rows) {
    if (!r || !r.trader) continue
    const k = r.trader.toLowerCase()
    if (!byTrader.has(k)) byTrader.set(k, [])
    byTrader.get(k).push(r)
  }
  const out = []
  for (const [traderKey, list] of byTrader) {
    list.sort(order)
    const trader = list[0].trader
    let size = null
    let life = null
    let episode = null
    let entry = null
    let badDebtNext = 0n
    const startLife = (r, known) => {
      life = { id: known ? `${r.tx}:${r.logIndex}` : `u${r.block}:${r.logIndex}`, block: r.block, known, n: 0, lastEnd: null }
    }
    const open = (r) => {
      if (episode) return episode
      if (!life) startLife(r, false)
      life.n++
      episode = {
        key: `${meta.chainId}:${book}:${traderKey}:${life.id}:${life.n}`,
        chainId: meta.chainId,
        book,
        market: meta.market,
        trader,
        lifecycle: { open: life.id, openBlock: life.block, openKnown: life.known },
        n: life.n,
        // Where this episode's stretch of the lifecycle starts: the previous episode's end, or the lifecycle's open
        // (null when that predates the indexed history). Fixed here, so a reader joining by block needs no other page
        stretchFrom: life.n > 1 ? life.lastEnd : life.known ? life.block : null,
        startBlock: r.block,
        endBlock: null,
        status: 'open',
        sizeAtStart: size === null ? null : abs(size),
        long: size === null ? null : size > 0n,
        sizeLeft: size,
        attempts: [],
        fills: [],
        badDebt: 0n,
        unattributed: 0n,
      }
      out.push(episode)
      return episode
    }
    const close = (block, status, closedBy = null) => {
      if (!episode) return
      episode.endBlock = block
      episode.status = status
      if (life) life.lastEnd = block
      if (closedBy) episode.closedBy = closedBy
      episode = null
    }
    // rows of one transaction come together in log order
    for (let i = 0; i < list.length; ) {
      let j = i
      while (j < list.length && list[j].tx === list[i].tx) j++
      const group = list.slice(i, j)
      i = j
      const { owned, found } = claimsInTx(group)
      const liqQueuedHere = group.some((r) => r.event === 'LiquidationQueued')
      let flatAt = null
      for (let g = 0; g < group.length; g++) {
        const r = group[g]
        switch (r.event) {
          case 'Filled': {
            const before = r.newSize - r.delta
            if (size === null && before !== 0n) startLife(r, false)
            if (before === 0n && r.newSize !== 0n) startLife(r, true)
            size = before
            const reducing = abs(r.newSize) < abs(before)
            const waiting = r.source === 'queue' || r.source === 'resting'
            const fromEntry = !owned.has(g) && entry?.owner === 'liquidation' && reducing && waiting
            if (entry && waiting && !owned.has(g)) {
              entry.remaining -= abs(r.delta)
              if (entry.remaining <= 0n) entry = null
            }
            const bad = badDebtNext
            badDebtNext = 0n
            if (owned.has(g) || fromEntry) {
              const e = open(r)
              if (e.sizeAtStart === null) {
                e.sizeAtStart = abs(before)
                e.long = before > 0n
              }
              e.fills.push({ tx: r.tx, block: r.block, logIndex: r.logIndex, source: r.source, via: owned.has(g) ? 'liquidate' : 'queue', delta: r.delta, price: r.price, pnl: r.pnl, fee: r.fee, badDebt: bad })
              e.badDebt += bad
              size = r.newSize
              e.sizeLeft = size
            } else {
              // A fill the liquidation does not own: the trader stepped in
              if (episode) close(r.block, 'intervened')
              size = r.newSize
            }
            // flat: the episode and lifecycle end once the transaction's Liquidated log (after its fills) is read
            if (r.newSize === 0n) flatAt = r.block
            break
          }
          case 'BadDebt':
            // emitted inside the closing fill, just before its Filled event
            badDebtNext += r.amount
            break
          case 'Liquidated': {
            const e = open(r)
            const closed = found.get(g) ?? 0n
            if (closed < abs(r.size)) e.unattributed += abs(r.size) - closed
            e.attempts.push({ tx: r.tx, block: r.block, logIndex: r.logIndex, kind: liqQueuedHere ? 'queue-match' : 'market', closed: abs(r.size), equity: r.equity, reward: r.reward, liquidator: r.liquidator })
            break
          }
          case 'Queued':
            entry = { owner: 'trader', remaining: abs(r.size), tx: r.tx }
            break
          case 'LiquidationQueued': {
            if (entry && entry.tx === r.tx) entry.owner = 'liquidation'
            else entry = { owner: 'liquidation', remaining: abs(r.size), tx: r.tx }
            const e = open(r)
            if (e.sizeAtStart === null && size !== null) {
              e.sizeAtStart = abs(size)
              e.long = size > 0n
            }
            e.attempts.push({ tx: r.tx, block: r.block, logIndex: r.logIndex, kind: 'queue-wait', queued: abs(r.size), liquidator: r.liquidator })
            break
          }
          case 'QueueCancelled':
            entry = null
            break
          case 'MarginDeposited':
            // A top-up ends the episode unless the liquidation's close still waits (the trader cannot cancel it)
            if (episode && entry?.owner !== 'liquidation') close(r.block, 'topped-up', { event: 'MarginDeposited', tx: r.tx, amount: r.amount })
            break
        }
      }
      if (flatAt !== null && size === 0n) {
        close(flatAt, 'completed')
        life = null
        entry = null
      }
      if (episode) episode.status = entry?.owner === 'liquidation' ? 'queued' : 'partial'
    }
  }
  return out.sort((a, b) => (a.startBlock === b.startBlock ? (a.key < b.key ? -1 : 1) : a.startBlock < b.startBlock ? -1 : 1))
}

const WAD = 10n ** 18n

/** Sums over an episode's fills: closed size, value at the fill prices, fees, realised P&L, and the rewards paid */
export function episodeTotals(e) {
  let closed = 0n
  let value = 0n
  let fees = 0n
  let pnl = 0n
  for (const f of e.fills) {
    closed += abs(f.delta)
    value += (abs(f.delta) * f.price) / WAD
    fees += f.fee
    pnl += f.pnl
  }
  const reward = e.attempts.reduce((s, a) => s + (a.reward ?? 0n), 0n)
  return { closed, value, price: closed > 0n ? (value * WAD) / closed : null, fees, pnl, reward, badDebt: e.badDebt }
}

/** An episode with every bigint as a decimal string, for JSON */
export function plainEpisode(e) {
  const s = (v) => (typeof v === 'bigint' ? v.toString() : v)
  const t = episodeTotals(e)
  return {
    ...e,
    startBlock: s(e.startBlock),
    endBlock: e.endBlock === null ? null : s(e.endBlock),
    stretchFrom: e.stretchFrom === null || e.stretchFrom === undefined ? null : s(e.stretchFrom),
    ...(e.closedBy ? { closedBy: { ...e.closedBy, amount: s(e.closedBy.amount) } } : {}),
    lifecycle: { ...e.lifecycle, openBlock: s(e.lifecycle.openBlock) },
    sizeAtStart: e.sizeAtStart === null ? null : s(e.sizeAtStart),
    sizeLeft: e.sizeLeft === null ? null : s(e.sizeLeft),
    badDebt: s(e.badDebt),
    unattributed: s(e.unattributed),
    attempts: e.attempts.map((a) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, s(v)]))),
    fills: e.fills.map((f) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, s(v)]))),
    totals: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v === null ? null : s(v)])),
  }
}
