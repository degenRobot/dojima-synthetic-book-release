import { describe, expect, it } from 'vitest'
import { BaseError, ContractFunctionRevertedError, encodeAbiParameters, encodeErrorResult, keccak256, numberToHex, type Address } from 'viem'
import {
  STORAGE_BASE,
  entrySlot,
  liquidationPrice,
  needsTend,
  parseSize,
  pendingSlot,
  placeInQueue,
  queueRestsAfter,
  readQueue,
  readSlots,
  traderView,
  planClose,
  planCloseAtMarket,
  planOpen,
  walk,
  walkCapped,
  withUnsettledFill,
  withoutOwnOrder,
  worstPrice,
  type BookState,
  type TraderState,
  coverMessage,
  openRoom,
  sideCapMessage,
} from './book'
import { describeLabsError } from '../kit/errors'
import { syntheticInterface } from './interfaces'

/** Testnet's parameters on 13 Nov 2026, with a 2,000 mark and a 1,999.5 / 2,000.5 book. */
const book = (o: Partial<BookState> = {}): BookState => ({
  mark: 2000,
  mid: 2000,
  restingExpiry: 0,
  tradeFee: 0,
  queueSide: 0,
  waiting: 0,
  unsettled: 0,
  restingPrice: 0,
  longOI: 0,
  shortOI: 0,
  netSize: 0,
  venueSize: 0,
  poolValue: 600,
  totalShares: 600,
  totalCollateral: 0,
  maxLongOI: 2,
  maxShortOI: 2,
  maxLeverage: 20,
  maintenance: 0.025,
  winFee: 0.02,
  maxMidMark: 0.01,
  marketSlippage: 0.01,
  poolCover: 0.1,
  opensPaused: false,
  ...o,
})
const trader = (o: Partial<TraderState> = {}): TraderState => ({ size: 0, entry: 0, collateral: 20, equity: 20, waiting: 0, filled: 0, shares: 0, settledSize: 0, ...o })

describe('open review', () => {
  it('an empty queue: everything waits behind a resting order, no fee, margin is value ÷ 20', () => {
    const p = planOpen(book(), trader(), true, 0.1)
    expect(p.refusal).toBeUndefined()
    expect(p.match).toBe(0)
    expect(p.wait).toBe(0.1)
    expect(p.rests).toBe(true)
    expect(p.price).toBe(2000)
    expect(p.requiredMargin).toBe(10)
    expect(p.sizeAfter).toBe(0.1)
  })

  it('shorts waiting: a long matches them first at the mid and only the rest waits', () => {
    const p = planOpen(book({ queueSide: -1, waiting: 0.15 }), trader({ collateral: 50, equity: 50 }), true, 0.2)
    expect(p.match).toBe(0.15)
    expect(p.wait).toBe(0.05)
    // 0.05 ETH is under RISEx's minimum: no resting order, it waits for a short
    expect(p.rests).toBe(false)
  })

  it('longs waiting: a long joins the back, none of it matches', () => {
    const p = planOpen(book({ queueSide: 1, waiting: 0.3 }), trader(), true, 0.1)
    expect(p.match).toBe(0)
    expect(p.wait).toBe(0.1)
  })

  it('refuses with the contract’s reasons, in the contract’s order', () => {
    expect(planOpen(book(), trader({ waiting: 0.1 }), true, 0.1).refusal).toMatch(/already have an order/)
    expect(planOpen(book({ mid: undefined }), trader(), true, 0.1).refusal).toMatch(/no bid or no ask/)
    expect(planOpen(book({ mid: 2030 }), trader(), true, 0.1).refusal).toMatch(/too far from mark/)
    expect(planOpen(book({ opensPaused: true }), trader(), true, 0.1).refusal).toMatch(/paused/)
    expect(planOpen(book(), trader({ size: 0.2, entry: 2000, collateral: 50, equity: 50 }), false, 0.1).refusal).toMatch(/Close your long first/)
    expect(planOpen(book(), trader(), true, 0.05).refusal).toMatch(/Minimum order is 0.1/)
    expect(planOpen(book({ longOI: 1.8, queueSide: 1, waiting: 0.1 }), trader({ collateral: 100, equity: 100 }), true, 0.2).refusal).toMatch(/^Longs on this book are capped at 2 ETH \(a limit set on the book\) and 1\.9 ETH is taken: up to 0\.1 ETH can still open$/)
    expect(planOpen(book(), trader({ collateral: 9, equity: 9 }), true, 0.1).refusal).toMatch(/Not enough margin/)
    expect(planOpen(book({ poolValue: 10, shortOI: 0.1, queueSide: -1, waiting: 0 }), trader({ collateral: 100, equity: 100 }), true, 0.1).refusal).toMatch(/^The pool \(10 USDC\) can back up to 0\.05 ETH on either side and 0\.1 ETH is open: no new position can open/)
  })

  it('counts the existing position in the margin needed', () => {
    const p = planOpen(book(), trader({ size: 0.1, entry: 2000, collateral: 20, equity: 20 }), true, 0.1)
    expect(p.requiredMargin).toBe(20)
    expect(p.refusal).toBeUndefined()
  })
})

describe('closing', () => {
  const long = trader({ size: 0.2, entry: 1900, collateral: 20, equity: 40 })

  it('through the queue: matches waiting longs at the mid, the rest waits; P&L at the mid', () => {
    const p = planClose(book({ queueSide: 1, waiting: 0.05 }), long, 0.2)
    expect(p.match).toBe(0.05)
    expect(p.rest).toBe(0.15)
    expect(p.rests).toBe(true)
    expect(p.pnl).toBeCloseTo(20)
  })

  it('through the queue: refuses while an order waits, past the position, or below maintenance', () => {
    expect(planClose(book(), { ...long, waiting: 0.1 }, 0.1).refusal).toMatch(/Cancel your waiting order/)
    expect(planClose(book(), long, 0.3).refusal).toMatch(/More than your position/)
    expect(planClose(book(), trader({ size: 1, entry: 2000, collateral: 10, equity: 10 }), 1).refusal).toMatch(/only be liquidated/)
  })

  it('at market: walks RISEx’s bids, prices the cost against mark and sets the worst price', () => {
    const bids: [number, number][] = [
      [1999, 0.1],
      [1998, 0.5],
    ]
    const p = planCloseAtMarket(book(), long, 0.2, bids, [])
    expect(p.price).toBeCloseTo(1998.5)
    expect(p.cost).toBeCloseTo(0.3)
    expect(Number(worstPrice(p.price!, true, 0.005)) / 1e18).toBeCloseTo(1988.51, 2)
    expect(Number(worstPrice(2000, false, 0.01)) / 1e18).toBe(2020)
  })

  it('at market: refuses what RISEx cannot fill and a fill that would cost more than the margin', () => {
    // A 0.05 ETH close: RISEx takes it only when it reduces the book's own RISEx long
    const dust = trader({ size: 0.05, entry: 2000, equity: 20 })
    expect(planCloseAtMarket(book({ venueSize: 0 }), dust, 0.05, [[1999, 1]], []).refusal).toMatch(/close through the queue/)
    expect(planCloseAtMarket(book({ venueSize: 0.05 }), dust, 0.05, [[1999, 1]], []).refusal).toBeUndefined()
    expect(planCloseAtMarket(book(), long, 0.2, [[1900, 1]], []).refusal).toMatch(/Not enough depth/)
    const underwater = trader({ size: -1, entry: 1990, collateral: 5, equity: -5 })
    expect(planCloseAtMarket(book(), underwater, 1, [], [[2001, 2]]).refusal).toMatch(/more than your margin/)
  })

  it('takes the book’s own resting order out of RISEx’s levels', () => {
    expect(
      withoutOwnOrder(
        [
          [2000, 0.3],
          [1999, 1],
        ],
        2000,
        0.3,
      ),
    ).toEqual([[1999, 1]])
    expect(walk([[2000, 0.1]], 0.2)).toBeUndefined()
  })
})

describe('review fixes', () => {
  it('a queued close that RISEx filled reduces the position, keeps the entry and realises P&L less the win fee', () => {
    // long 1 ETH at 2,000; close 1 through the queue; RISEx fills 0.5 at 2,010, not settled yet
    const r = withUnsettledFill({ size: 1, entry: 2000, collateral: 100, equity: 110 }, -0.5, 2010, 2010, 0.02)
    expect(r.size).toBe(0.5)
    expect(r.entry).toBe(2000)
    expect(r.collateral).toBeCloseTo(104.9) // +5 realised, −0.1 win fee
    expect(r.equity).toBeCloseTo(109.9)
    // a losing close: no fee; a full close: flat with entry 0
    expect(withUnsettledFill({ size: 1, entry: 2000, collateral: 100, equity: 90 }, -0.5, 1990, 1990, 0.02).collateral).toBeCloseTo(95)
    const flat = withUnsettledFill({ size: -0.2, entry: 2000, collateral: 20, equity: 20 }, 0.2, 1990, 1990, 0.02)
    expect(flat).toEqual({ size: 0, entry: 0, collateral: 21.96, equity: 21.96 })
    // past zero the contract records bad debt and leaves collateral at zero
    expect(withUnsettledFill({ size: 1, entry: 2000, collateral: 10, equity: 10 }, -1, 1980, 1980, 0.02).collateral).toBe(0)
  })

  it('the page then shows a sane position, and closing the rest at market is not refused', () => {
    const view = traderView(
      { shares: 0n, collateral: 100n * 10n ** 18n, size: 1, entry: 2000, equity: 110, waiting: -0.5, filled: -0.5 },
      book({ mark: 2010, mid: 2010, queueSide: -1, waiting: 0.5, unsettled: 0.5, restingPrice: 2010 }),
    )
    expect(view.size).toBe(0.5)
    expect(view.entry).toBe(2000)
    expect(liquidationPrice(view.size, view.entry, view.collateral, 0.025)).toBeCloseTo((0.5 * 2000 - 104.9) / (0.5 * 0.975))
    const p = planCloseAtMarket(book({ mark: 2010, mid: 2010, queueSide: -1, waiting: 0.5 }), view, 0.5, [[2009, 1]], [])
    expect(p.refusal).toBeUndefined()
    expect(p.pnl).toBeCloseTo(4.5)
  })

  it('at market, the trader’s own waiting order is not liquidity: the contract drops it first', () => {
    // long 0.3 with 0.2 more queued to open; 0.5 longs wait in all, 0.2 of them the trader's own
    const t = trader({ size: 0.3, entry: 2000, collateral: 50, equity: 50, waiting: 0.2 })
    const p = planCloseAtMarket(book({ queueSide: 1, waiting: 0.5 }), t, 0.3, [[1999, 1]], [])
    expect(p.match).toBeCloseTo(0.3)
    const q = planCloseAtMarket(book({ queueSide: 1, waiting: 0.3 }), t, 0.3, [[1999, 1]], [])
    expect(q.match).toBeCloseTo(0.1)
    expect(q.rest).toBeCloseTo(0.2)
    expect(q.price).toBeCloseTo((0.1 * 2000 + 0.2 * 1999) / 0.3)
  })

  it('at market, RISEx’s leg stops at mark ∓ marketSlippage and says when only part would close', () => {
    const sell = walkCapped([[1999, 0.1], [1970, 1]], 0.5, 1980, true)
    expect(sell.filled).toBe(0.1)
    expect(sell.price).toBeCloseTo(1999)
    const buy = walkCapped([[2001, 0.1], [2030, 1]], 0.5, 2020, false)
    expect(buy.filled).toBe(0.1)
    expect(buy.price).toBeCloseTo(2001)
    const p = planCloseAtMarket(book(), trader({ size: 0.5, entry: 1900, collateral: 50, equity: 100 }), 0.5, [[1999, 0.2], [1970, 5]], [])
    expect(p.refusal).toBeUndefined()
    expect(p.closes).toBeCloseTo(0.2)
    expect(p.price).toBeCloseTo(1999)
  })

  it('the resting order is for the whole queue: an order under 0.1 ETH rests when the queue reaches it', () => {
    expect(queueRestsAfter(book({ queueSide: 1, waiting: 0.08 }), 1, 0.05)).toBe(true)
    expect(queueRestsAfter(book({ queueSide: -1, waiting: 0.08 }), 1, 0.05)).toBe(false)
    expect(planClose(book({ queueSide: -1, waiting: 0.08 }), trader({ size: 0.05, entry: 2000, equity: 20 }), 0.05).rests).toBe(true)
  })

  it('pool cover counts RISEx fills the contract will settle first', () => {
    // 0.5 longs filled but unsettled: settled OI 0, so only the unsettled fills push cover past the pool
    const b = book({ poolValue: 90, queueSide: 1, waiting: 0, unsettled: 0.5, longOI: 0 })
    expect(planOpen({ ...b, unsettled: 0 }, trader({ collateral: 100, equity: 100 }), true, 0.1).refusal).toBeUndefined()
    expect(planOpen(b, trader({ collateral: 100, equity: 100 }), true, 0.1).refusal).toMatch(/^The pool \(90 USDC\) can back up to 0\.45 ETH on either side and 0\.5 ETH is open/)
  })

  it('closing through the queue refuses without a usable price', () => {
    const long = trader({ size: 0.2, entry: 1900, collateral: 20, equity: 40 })
    expect(planClose(book({ mid: undefined }), long, 0.2).refusal).toMatch(/no bid or no ask/)
    expect(planClose(book({ mid: 2050 }), long, 0.2).refusal).toMatch(/too far from mark/)
    expect(planClose(book(), trader(), 0.1).refusal).toMatch(/No position/)
  })
})

describe('queue storage reads', () => {
  const word = (n: bigint) => numberToHex(n, { size: 32 })
  /** A fake JSON-RPC batch endpoint over a slot map. */
  const node = (slots: Map<bigint, bigint>, failures: ((i: number) => unknown)[] = []) => {
    let call = 0
    return async (body: unknown) => {
      const fail = failures[call++]
      const items = (body as { id: number; params: [string, `0x${string}`] }[]).map((q) => ({ jsonrpc: '2.0', id: q.id, result: word(slots.get(BigInt(q.params[1])) ?? 0n) }))
      return { ok: true, status: 200, json: async () => (fail ? fail(items.length) : items) }
    }
  }

  it('an item error or a missing item is retried, then thrown, never read as zero', async () => {
    const err = () => [{ jsonrpc: '2.0', id: 0, error: { code: -32005, message: 'rate limited' } }]
    await expect(readSlots([word(1n)], node(new Map(), [err, err]), 1, 0)).rejects.toThrow(/rate limited/)
    await expect(readSlots([word(1n), word(2n)], node(new Map(), [() => [{ jsonrpc: '2.0', id: 0, result: '0x1' }]]), 0, 0)).rejects.toThrow(/missing item/)
    expect(await readSlots([word(1n)], node(new Map([[1n, 7n]]), [err]), 2, 0)).toEqual([7n])
  })

  it('skips cancelled slots until 12 live orders are found, and says more wait beyond them', async () => {
    const slots = new Map<bigint, bigint>()
    const head = 3n
    const length = head + 25n
    slots.set(STORAGE_BASE + 12n, length)
    slots.set(STORAGE_BASE + 13n, head)
    for (let i = 0n; i < 25n; i++) {
      const live = i >= 6n // six cancelled entries at the front
      slots.set(entrySlot(head + i), 0xaan + i)
      slots.set(entrySlot(head + i) + 1n, live ? 10n ** 17n : 0n)
    }
    const q = await readQueue(12, node(slots), 4)
    expect(q.entries).toHaveLength(12)
    expect(q.entries[0].index).toBe(9)
    expect(q.more).toBe(true)
    const all = await readQueue(30, node(slots), 4)
    expect(all.entries).toHaveLength(19)
    expect(all.more).toBe(false)
  })
})

describe('positions and the queue', () => {
  it('counts an unsettled RISEx fill as position at the resting price', () => {
    const r = withUnsettledFill({ size: 0, entry: 0, collateral: 20, equity: 20 }, 0.1, 1934.42, 1940)
    expect(r.size).toBe(0.1)
    expect(r.entry).toBeCloseTo(1934.42)
    expect(r.equity).toBeCloseTo(20.558)
  })

  it('liquidation price: long below entry, short above', () => {
    expect(liquidationPrice(0.1, 2000, 20, 0.025)).toBeCloseTo(1846.15, 1)
    expect(liquidationPrice(-0.1, 2000, 20, 0.025)).toBeCloseTo(2146.34, 1)
    expect(liquidationPrice(0.1, 2000, 300, 0.025)).toBeUndefined()
  })

  it('place in queue: unsettled fills come off the front first, as orderOf does', () => {
    const a = '0x00000000000000000000000000000000000000aa' as Address
    const me = '0x00000000000000000000000000000000000000bb' as Address
    const entries = [
      { index: 3, trader: a, size: 0.3 },
      { index: 4, trader: me, size: 0.2 },
    ]
    expect(placeInQueue(entries, me, 0)).toEqual({ position: 2, ahead: 0.3 })
    expect(placeInQueue(entries, me, 0.1)).toEqual({ position: 2, ahead: 0.2 })
    expect(placeInQueue(entries, me, 0.3)).toEqual({ position: 1, ahead: 0 })
    expect(placeInQueue(entries, '0x00000000000000000000000000000000000000cc', 0)).toBeUndefined()
  })

  it('reads the ERC-7201 layout: pending is a mapping at base + 14, entries are two words each', () => {
    const me = '0x00000000000000000000000000000000000000bb' as Address
    expect(pendingSlot(me)).toBe(keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [me, STORAGE_BASE + 14n])))
    expect(entrySlot(1n) - entrySlot(0n)).toBe(2n)
    expect(entrySlot(0n)).toBe(BigInt(keccak256(numberToHex(STORAGE_BASE + 12n, { size: 32 }))))
  })

  it('asks for an update when there is a fill to settle or the order drifted from the mid', () => {
    expect(needsTend(book({ unsettled: 0.1, queueSide: 1 }), 2000)).toBe('fill')
    expect(needsTend(book({ queueSide: 1, waiting: 0.1, restingPrice: 2000 }), 2000.5)).toBeUndefined()
    expect(needsTend(book({ queueSide: 1, waiting: 0.1, restingPrice: 1990 }), 2000)).toBe('stale')
    expect(needsTend(book({ queueSide: 1, waiting: 0.05, restingPrice: 0 }), 2000)).toBeUndefined()
    expect(needsTend(book(), 2000)).toBeUndefined()
    // an order RISEx has expired stays listed but cannot fill
    const expiring = book({ queueSide: 1, waiting: 0.1, restingPrice: 2000, restingExpiry: 1200 })
    expect(needsTend(expiring, 2000, 0.0005, 1202)).toBeUndefined()
    expect(needsTend(expiring, 2000, 0.0005, 1203)).toBe('expired')
    expect(needsTend(book({ queueSide: 1, waiting: 0.1, restingPrice: 2000, restingExpiry: 0 }), 2000, 0.0005, 9e9)).toBeUndefined()
  })

  it('parses sizes in whole 0.001 ETH steps', () => {
    expect(parseSize('0.1')).toBe(10n ** 17n)
    expect(parseSize('0.1005')).toMatch(/steps of 0.001/)
    expect(parseSize('0')).toMatch(/Enter/)
  })
})

describe('book errors as sentences', () => {
  const say = (errorName: string, args: readonly unknown[] = []) => {
    const abi = syntheticInterface.abi
    const data = encodeErrorResult({ abi, errorName, args } as never)
    return describeLabsError(new BaseError('call failed', { cause: new ContractFunctionRevertedError({ abi, data, functionName: 'open' }) }))
  }
  const errors: [string, unknown[], RegExp][] = [
    ['NoBook', [], /no bid or no ask/],
    ['PriceGate', [2030n * 10n ** 18n, 2000n * 10n ** 18n], /\$2,030\.00.*\$2,000\.00/],
    ['OrderPending', [], /already have an order waiting/],
    ['NothingQueued', [], /nothing waiting/],
    ['NothingFilled', [], /filled none of it/],
    ['CloseExceedsEquity', [5n * 10n ** 18n], /\$5\.00 more than your margin/],
    ['BadSize', [], /at least 0\.1 ETH/],
    ['FlipNotAllowed', [], /cannot flip side/],
    ['OICap', [], /at its cap, a limit set on the book \(not the pool size\)/],
    ['InsufficientMargin', [], /Not enough margin/],
    ['PoolCover', [], /pool is too small to back that.*adding liquidity raises the limit/],
    ['MustLiquidate', [], /can only be liquidated/],
    ['OpensPaused', [], /paused/],
    ['Slippage', [1990n * 10n ** 18n, 1995n * 10n ** 18n], /\$1,990\.00, past your limit of \$1,995\.00/],
  ]
  for (const [name, args, want] of errors) it(name, () => expect(say(name, args)).toMatch(want))
})

describe('a book on another market (per-market size rules)', () => {
  const btc = { step: 0.000001, minOrder: 0.0001, base: 'BTC' }
  const b = book({ mark: 66_000, mid: 66_000, maxLongOI: 1, maxShortOI: 1, poolValue: 10_000 })

  it('parses sizes in the market’s own step and unit', () => {
    expect(parseSize('0.0001', btc)).toBe(10n ** 14n)
    expect(parseSize('0.0000005', btc)).toBe('Size: steps of 0.000001 BTC')
    expect(parseSize('', btc)).toBe('Enter a size in BTC')
    // ETH stays the default.
    expect(parseSize('0.0005')).toBe('Size: steps of 0.001 ETH')
  })
  it('applies the market’s minimum and step when planning an open', () => {
    const t = trader({ collateral: 500, equity: 500 })
    expect(planOpen(b, t, true, 0.00005, btc).refusal).toBe('Minimum order is 0.0001 BTC')
    expect(planOpen(b, t, true, 0.0001, btc).refusal).toBeUndefined()
    expect(planOpen(b, t, true, 0.0001, btc).rests).toBe(true)
  })
  it('rests the queue on RISEx from the market’s minimum, not ETH’s', () => {
    expect(queueRestsAfter(b, 1, 0.0001, btc)).toBe(true)
    expect(queueRestsAfter(b, 1, 0.0001)).toBe(false)
  })
  it('closes in the market’s steps', () => {
    const t = trader({ size: 0.0002, entry: 66_000, collateral: 500, equity: 500 })
    expect(planClose(b, t, 0.0000005, btc).refusal).toBe('Size: steps of 0.000001 BTC')
    expect(planClose(b, t, 0.0001, btc).refusal).toBeUndefined()
  })
})

describe('openRoom: which limit, and how much is left', () => {
  it('side cap: open plus waiting on the side, floored to steps', () => {
    const r = openRoom(book({ longOI: 1.2, queueSide: 1, waiting: 0.3, unsettled: 0.05, maxLongOI: 20 }), true)
    expect(r.sideUsed).toBeCloseTo(1.55)
    expect(r.sideRoom).toBeCloseTo(18.45)
    expect(sideCapMessage(r)).toBe('Longs on this book are capped at 20 ETH (a limit set on the book) and 1.55 ETH is taken: up to 18.45 ETH can still open')
  })
  it('says when nothing more can open', () => {
    expect(sideCapMessage(openRoom(book({ shortOI: 1.95 }), false))).toMatch(/1\.95 ETH is taken: nothing more can open on that side now$/)
  })
  it('pool cover binds only on what matches now', () => {
    // pool 600, mark 2000, cover 10%: backs 3 ETH. Shorts 2.5 open; 1 ETH of shorts waiting for a long.
    const b = book({ shortOI: 2.5, queueSide: -1, waiting: 1, maxLongOI: 20, maxShortOI: 20 })
    const r = openRoom(b, true)
    expect(r.coverMax).toBe(3)
    expect(r.coverRoom).toBeCloseTo(0.5)
    expect(coverMessage(b, r)).toBe('The pool (600 USDC) can back up to 3 ETH on either side and 2.5 ETH is open: up to 0.5 ETH can match now. Adding liquidity raises this')
    expect(planOpen(b, trader({ collateral: 1000, equity: 1000 }), true, 0.6).refusal).toMatch(/^The pool \(600 USDC\)/)
    expect(planOpen(b, trader({ collateral: 1000, equity: 1000 }), true, 0.5).refusal).toBeUndefined()
  })
  it('pool cover does not bind when nothing waits on the other side', () => {
    expect(openRoom(book({ longOI: 2.9, maxLongOI: 20 }), true).coverRoom).toBe(Infinity)
  })
})

describe('margin after the match', () => {
  it('a long matched at a mid above mark needs that loss covered too', () => {
    // 500×: 0.2 ETH needs 0.8 USDC at mark 2000; matched at 2010 it is 2 USDC down at once.
    const b = book({ mid: 2010, maxLeverage: 500, queueSide: -1, waiting: 1, maxLongOI: 20, maxShortOI: 20, maxMidMark: 0.01 })
    expect(planOpen(b, trader({ collateral: 2.5, equity: 2.5 }), true, 0.2).refusal).toMatch(/Not enough margin/)
    expect(planOpen(b, trader({ collateral: 3, equity: 3 }), true, 0.2).refusal).toBeUndefined()
  })
})

describe('planOpen with the fee on order size', () => {
  it('adds the fee to the margin it requires and reports it', () => {
    const b = book({ tradeFee: 0.0005 })
    const p = planOpen(b, trader(), true, 0.1)
    // 0.1 × 2000 = 200 value: 200 ÷ max leverage plus 200 × 0.05% = 0.1 fee.
    expect(p.fee).toBeCloseTo(0.1)
    expect(p.requiredMargin).toBeCloseTo(200 / b.maxLeverage + 0.1)
  })
  it('refuses an open the margin covers only without the fee', () => {
    const b = book({ tradeFee: 0.0005 })
    const exact = (0.1 * 2000) / b.maxLeverage
    expect(planOpen(book(), trader({ collateral: exact, equity: exact }), true, 0.1).refusal).toBeUndefined()
    expect(planOpen(b, trader({ collateral: exact, equity: exact }), true, 0.1).refusal).toMatch(/Not enough margin/)
  })
})

describe('a book of another market decodes in its own market', () => {
  it('the BTC book scans with its BTC source: BTC labels, six size digits, market BTC', async () => {
    const { bookSourceFor } = await import('./activity')
    const { decodeActivity, ABIS } = await import('@dojima/book-sdk')
    const { encodeEventTopics, pad } = await import('viem')
    const raw = (await import('../../../deploy/testnet.json')).default
    const btc = bookSourceFor(raw.syntheticBookBtc.proxy)
    const eth = bookSourceFor(raw.proxies.syntheticBook)
    expect(btc?.market).toBe('BTC')
    expect(eth?.market).toBe('ETH')
    expect(bookSourceFor('0x000000000000000000000000000000000000dEaD')).toBeNull()
    const trader = '0x1111111111111111111111111111111111111111' as Address
    const log = {
      address: raw.syntheticBookBtc.proxy,
      topics: encodeEventTopics({ abi: ABIS.book, eventName: 'Filled', args: { trader } }),
      data: encodeAbiParameters(
        [{ type: 'int256' }, { type: 'uint256' }, { type: 'int256' }, { type: 'int256' }, { type: 'uint256' }, { type: 'uint8' }],
        [1234n * 10n ** 12n, 667909n * 10n ** 17n, 1234n * 10n ** 12n, 0n, 0n, 0],
      ),
      blockNumber: 59_600_000n,
      transactionHash: pad('0x01', { size: 32 }),
      logIndex: 1,
    }
    const item = decodeActivity(log as never, btc!)
    expect(item?.market).toBe('BTC')
    expect(item?.label).toBe('Matched in queue: bought 0.001234 BTC at 66,790.9')
  })
})
