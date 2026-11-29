import { describe, expect, it } from 'vitest'
import { ConfigError } from '../shared/runtime'
import {
  DEFAULT_SIM,
  combineWallets,
  forMarket,
  funderStatus,
  afterOpen,
  LimitError,
  assertStep,
  assertTransfer,
  freshLedger,
  freshMemo,
  longChance,
  marginFor,
  planFunding,
  planRound,
  recordTransfer,
  rollLedger,
  seededRandom,
  sideRoom,
  simSettings,
  type MarketView,
  type SimConfig,
  type WalletView,
} from './core'

const WAD = 10n ** 18n
const USDC = 10n ** 6n
const eth = (x: number) => BigInt(Math.round(x * 1000)) * 10n ** 15n

const market = (over: Partial<MarketView> = {}): MarketView => ({
  mark: 1800n * WAD,
  mid: 1800n * WAD,
  stepSize: 10n ** 15n,
  minOrderSize: eth(0.1),
  maxLeverage: 500,
  tradeFeeBps: 5,
  longOI: 0n,
  shortOI: 0n,
  maxLongOI: 20n * WAD,
  maxShortOI: 20n * WAD,
  queueSide: 0,
  queueTotal: 0n,
  opensPaused: false,
  ...over,
})
const wallet = (over: Partial<WalletView> = {}): WalletView => ({
  address: '0x0000000000000000000000000000000000000001',
  usdc: 200n * USDC,
  gas: 10n ** 15n,
  allowance: 0n,
  size: 0n,
  collateral: 0n,
  equity: 0n,
  waiting: 0n,
  ...over,
})
/** Always opens, always the usual leverage range */
const eager: SimConfig = { ...DEFAULT_SIM, openChance: 1, highLeverageChance: 0 }

describe('planRound', () => {
  it('does nothing before the wallet is due', () => {
    const memo = { ...freshMemo(), nextActAt: 2_000 }
    const plan = planRound(wallet(), memo, market(), eager, seededRandom(1), 1_000)
    expect(plan).toEqual({ why: 'not_due', steps: [], memo })
  })

  it('is the same plan for the same seed', () => {
    const a = planRound(wallet(), freshMemo(), market(), eager, seededRandom(42), 0)
    const b = planRound(wallet(), freshMemo(), market(), eager, seededRandom(42), 0)
    expect(a).toEqual(b)
  })

  it('a flat funded wallet approves, deposits what the drawn leverage needs and opens within the limits', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const plan = planRound(wallet(), freshMemo(), market(), eager, seededRandom(seed), 0)
      expect(plan.why).toMatch(/^open_(long|short)$/)
      const kinds = plan.steps.map((s) => s.kind)
      expect(kinds).toEqual(['approve', 'deposit', 'open'])
      const open = plan.steps[2] as Extract<(typeof plan.steps)[number], { kind: 'open' }>
      const deposit = plan.steps[1] as Extract<(typeof plan.steps)[number], { kind: 'deposit' }>
      expect(open.size).toBeGreaterThanOrEqual(eth(0.1))
      expect(open.size).toBeLessThanOrEqual(eager.maxSize)
      expect(open.size % 10n ** 15n).toBe(0n)
      expect(open.leverage).toBeGreaterThanOrEqual(eager.minLeverage)
      expect(open.leverage).toBeLessThanOrEqual(eager.maxLeverage)
      expect(deposit.usdc).toBe(marginFor(open.size, 1800n * WAD, open.leverage, 5))
      expect(deposit.usdc).toBeLessThanOrEqual(200n * USDC)
      for (const s of plan.steps) assertStep(s, eager)
      expect(plan.memo.holdUntil).not.toBeNull()
      expect(plan.memo.nextActAt).toBeGreaterThanOrEqual(eager.roundMinMs)
      expect(plan.memo.nextActAt).toBeLessThanOrEqual(eager.roundMaxMs)
    }
  })

  it('the margin covers the contract: initial margin at the book maximum plus the fee', () => {
    const size = eth(0.3)
    const notional = (size * 1800n * WAD) / WAD / 10n ** 12n
    for (const lev of [5, 100, 450]) {
      const m = marginFor(size, 1800n * WAD, lev, 5)
      expect(m).toBeGreaterThanOrEqual(notional / 500n + (notional * 5n) / 10_000n)
    }
  })

  it('uses margin already on the book: no withdrawal, the size grows to what it carries, no new deposit', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const w = wallet({ usdc: 190n * USDC, collateral: 10n * WAD, equity: 10n * WAD, allowance: 200n * USDC })
      const plan = planRound(w, freshMemo(), market(), eager, seededRandom(seed), 0)
      expect(plan.steps.some((s) => s.kind === 'withdraw')).toBe(false)
      const open = plan.steps.find((s) => s.kind === 'open') as any
      const deposit = plan.steps.find((s) => s.kind === 'deposit') as any
      const margin = marginFor(open.size, 1800n * WAD, open.leverage, 5)
      if (!deposit) expect(margin).toBeLessThanOrEqual(10n * USDC)
      else expect(deposit.usdc).toBe(margin - 10n * USDC)
    }
  })

  it('after a deposit whose open failed, the next round opens from that margin without depositing again', () => {
    const cfg = { ...eager, minLeverage: 50, maxLeverage: 50 }
    const first = planRound(wallet(), freshMemo(), market(), cfg, seededRandom(9), 0)
    const deposited = (first.steps.find((s) => s.kind === 'deposit') as any).usdc as bigint
    const after = wallet({ usdc: 200n * USDC - deposited, collateral: deposited * 10n ** 12n, equity: deposited * 10n ** 12n, allowance: 200n * USDC - deposited })
    for (let seed = 1; seed <= 50; seed++) {
      const plan = planRound(after, freshMemo(), market(), cfg, seededRandom(seed), 0)
      const kinds = plan.steps.map((s) => s.kind)
      expect(kinds).not.toContain('withdraw')
      if (kinds.includes('deposit')) expect((plan.steps.find((s) => s.kind === 'deposit') as any).usdc).toBeLessThan(deposited)
    }
  })

  it('shrinks the size to the money it has, and sits out under the RISEx minimum', () => {
    const poor = { ...eager, minLeverage: 5, maxLeverage: 5 }
    const plan = planRound(wallet({ usdc: 40n * USDC }), freshMemo(), market(), poor, seededRandom(3), 0)
    const open = plan.steps.find((s) => s.kind === 'open') as any
    expect(open.size).toBeLessThanOrEqual(eth(0.111))
    expect(planRound(wallet({ usdc: 10n * USDC }), freshMemo(), market(), poor, seededRandom(3), 0).why).toBe('short_of_usdc')
  })

  it('caps occasional high leverage under the book maximum', () => {
    const wild = { ...eager, highLeverageChance: 1, highLeverage: 500 }
    const plan = planRound(wallet(), freshMemo(), market(), wild, seededRandom(5), 0)
    const open = plan.steps.find((s) => s.kind === 'open') as any
    expect(open.leverage).toBe(450)
  })

  it('leans toward the lighter side', () => {
    let longs = 0
    for (let seed = 1; seed <= 400; seed++) {
      const plan = planRound(wallet(), freshMemo(), market({ shortOI: eth(4) }), eager, seededRandom(seed), 0)
      if (plan.why === 'open_long') longs++
    }
    expect(longs).toBeGreaterThan(300)
  })

  it('switches side when one is full and stops when both are', () => {
    const cfg = { ...eager, sideCapBps: 5_000 }
    for (let seed = 1; seed <= 50; seed++) expect(planRound(wallet(), freshMemo(), market({ longOI: eth(10) }), cfg, seededRandom(seed), 0).why).toBe('open_short')
    expect(planRound(wallet(), freshMemo(), market({ longOI: eth(10), shortOI: eth(10) }), cfg, seededRandom(1), 0).why).toBe('sides_full')
  })

  it('never opens while opens are paused', () => {
    expect(planRound(wallet(), freshMemo(), market({ opensPaused: true }), eager, seededRandom(1), 0).why).toBe('opens_paused')
  })

  it('holds a position until its hold ends, then closes at market, through the queue, or holds longer', () => {
    const memo = { ...freshMemo(), holdUntil: 10_000 }
    const holding = wallet({ size: eth(0.2), collateral: 50n * WAD, equity: 50n * WAD })
    expect(planRound(holding, memo, market(), eager, seededRandom(1), 5_000).why).toBe('holding')
    const seen = new Set<string>()
    for (let seed = 1; seed <= 100; seed++) {
      const plan = planRound(holding, memo, market(), eager, seededRandom(seed), 20_000)
      seen.add(plan.why)
      if (plan.why === 'close_at_market') {
        const s = plan.steps[0] as any
        expect(s.size).toBe(eth(0.2))
        expect(s.worstPrice).toBe((1800n * WAD * 9_900n) / 10_000n)
      }
      if (plan.why === 'close_through_queue') expect(plan.steps).toEqual([{ kind: 'close', size: eth(0.2) }])
    }
    expect(seen).toEqual(new Set(['close_at_market', 'close_through_queue', 'hold_longer']))
  })

  it('a short closes at market with its worst price above the mid', () => {
    const short = wallet({ size: -eth(0.2), collateral: 50n * WAD, equity: 50n * WAD })
    for (let seed = 1; seed <= 50; seed++) {
      const plan = planRound(short, { ...freshMemo(), holdUntil: 0 }, market(), eager, seededRandom(seed), 1)
      if (plan.why === 'close_at_market') {
        expect((plan.steps[0] as any).worstPrice).toBe((1800n * WAD * 10_100n) / 10_000n)
        return
      }
    }
    throw Error('no market close drawn')
  })

  it('waits on a queued order, and may cancel it once it is old', () => {
    const queued = wallet({ waiting: eth(0.1), collateral: 50n * WAD, equity: 50n * WAD })
    const first = planRound(queued, freshMemo(), market(), eager, seededRandom(1), 1_000)
    expect(first.why).toBe('order_waiting')
    expect(first.memo.pendingSince).toBe(1_000)
    let cancelled = false
    for (let seed = 1; seed <= 20; seed++) {
      const later = planRound(queued, { ...first.memo, nextActAt: 0 }, market(), eager, seededRandom(seed), 1_000 + eager.cancelAfterMs)
      if (later.why === 'cancel_stale_order') {
        expect(later.steps).toEqual([{ kind: 'cancel' }])
        cancelled = true
      }
    }
    expect(cancelled).toBe(true)
  })
})

describe('balance and room', () => {
  it('long chance is even when balanced and bounded when lopsided', () => {
    expect(longChance(market())).toBe(0.5)
    expect(longChance(market({ longOI: eth(1), shortOI: eth(1) }))).toBe(0.5)
    expect(longChance(market({ shortOI: eth(5) }))).toBeCloseTo(0.85)
    expect(longChance(market({ longOI: eth(5) }))).toBeCloseTo(0.15)
    expect(longChance(market({ queueSide: 1, queueTotal: eth(1), shortOI: eth(1) }))).toBe(0.5)
  })
  it('an open matches the other side first and queues the rest', () => {
    const shortQueue = market({ queueSide: -1, queueTotal: eth(0.3) })
    expect(afterOpen(shortQueue, true, eth(0.1))).toMatchObject({ queueSide: -1, queueTotal: eth(0.2), longOI: eth(0.1), shortOI: eth(0.1) })
    expect(afterOpen(shortQueue, true, eth(0.5))).toMatchObject({ queueSide: 1, queueTotal: eth(0.2), longOI: eth(0.3), shortOI: eth(0.3) })
    expect(afterOpen(shortQueue, false, eth(0.1))).toMatchObject({ queueSide: -1, queueTotal: eth(0.4), longOI: 0n, shortOI: 0n })
    expect(afterOpen(market(), false, eth(0.1))).toMatchObject({ queueSide: -1, queueTotal: eth(0.1) })
    expect(longChance(afterOpen(market(), false, eth(0.2)))).toBeCloseTo(0.85)
  })
  it('side room counts the queue on that side', () => {
    expect(sideRoom(market({ queueSide: 1, queueTotal: eth(2) }), true, 5_000)).toBe(eth(8))
    expect(sideRoom(market({ queueSide: 1, queueTotal: eth(2) }), false, 5_000)).toBe(eth(10))
  })
})

describe('funding', () => {
  const ledger = freshLedger('2026-11-15')
  const funder = { usdc: 10_000n * USDC, gas: WAD }

  it('tops up an empty wallet with gas and USDC to the per-wallet amount', () => {
    const t = planFunding([wallet({ usdc: 0n, gas: 0n })], ledger, funder, DEFAULT_SIM)
    expect(t).toEqual([
      { to: wallet().address, token: 'gas', amount: DEFAULT_SIM.walletGas, why: 'gas_low' },
      { to: wallet().address, token: 'usdc', amount: DEFAULT_SIM.walletUsdc, why: 'unfunded' },
    ])
  })

  it('counts margin in the book, and never funds a wallet in a position or with an order waiting', () => {
    expect(planFunding([wallet({ usdc: 0n, collateral: 100n * WAD, equity: 100n * WAD })], ledger, funder, DEFAULT_SIM)).toEqual([])
    expect(planFunding([wallet({ usdc: 0n, size: eth(0.1) })], ledger, funder, DEFAULT_SIM)).toEqual([])
    expect(planFunding([wallet({ usdc: 0n, waiting: eth(0.1) })], ledger, funder, DEFAULT_SIM)).toEqual([])
  })

  it('a liquidated wallet is topped back up to the per-wallet amount, not above', () => {
    const t = planFunding([wallet({ usdc: 20n * USDC, collateral: 5n * WAD, equity: 5n * WAD })], ledger, funder, DEFAULT_SIM)
    expect(t).toEqual([{ to: wallet().address, token: 'usdc', amount: 175n * USDC, why: 'usdc_low' }])
  })

  it('stops at the daily budget and at what the funder holds', () => {
    const many = Array.from({ length: 20 }, (_, i) => wallet({ address: `0x${String(i + 1).padStart(40, '0')}`, usdc: 0n }))
    const t = planFunding(many, ledger, funder, DEFAULT_SIM).filter((x) => x.token === 'usdc')
    expect(t.reduce((a, x) => a + x.amount, 0n)).toBe(DEFAULT_SIM.dailyUsdc)
    expect(t).toHaveLength(15)
    const spent = { ...ledger, usdcToday: (DEFAULT_SIM.dailyUsdc - 30n * USDC).toString() }
    expect(planFunding([wallet({ usdc: 0n })], spent, funder, DEFAULT_SIM).find((x) => x.token === 'usdc')?.amount).toBe(30n * USDC)
    expect(planFunding([wallet({ usdc: 0n })], ledger, { usdc: 50n * USDC, gas: WAD }, DEFAULT_SIM).find((x) => x.token === 'usdc')?.amount).toBe(50n * USDC)
    expect(planFunding([wallet({ usdc: 0n, gas: 0n })], ledger, { usdc: 0n, gas: 0n }, DEFAULT_SIM)).toEqual([])
  })

  it('the ledger resets today at UTC midnight and keeps totals', () => {
    const day1 = Date.UTC(2026, 10, 15, 23, 0)
    let l = rollLedger(undefined, day1)
    l = recordTransfer(l, { to: '0x1', token: 'usdc', amount: 100n * USDC, why: 'unfunded' })
    l = recordTransfer(l, { to: '0x1', token: 'gas', amount: 10n, why: 'gas_low' })
    expect(rollLedger(l, day1)).toBe(l)
    const next = rollLedger(l, day1 + 2 * 3_600_000)
    expect(next).toMatchObject({ day: '2026-11-16', usdcToday: '0', gasToday: '0', usdcTotal: (100n * USDC).toString(), gasTotal: '10', transfers: 2 })
  })
})

describe('limits', () => {
  const ledger = freshLedger('2026-11-15')
  it('refuses a transfer past the wallet ceiling or the daily budget', () => {
    const t = { to: '0x1', token: 'usdc' as const, amount: 100n * USDC, why: 'x' }
    expect(() => assertTransfer(t, ledger, DEFAULT_SIM, 200n * USDC)).not.toThrow()
    expect(() => assertTransfer(t, ledger, DEFAULT_SIM, 201n * USDC)).toThrow(LimitError)
    expect(() => assertTransfer(t, { ...ledger, usdcToday: (DEFAULT_SIM.dailyUsdc - 50n * USDC).toString() }, DEFAULT_SIM, 100n * USDC)).toThrow(/SIM_DAILY_USDC/)
    const g = { to: '0x1', token: 'gas' as const, amount: 10n ** 15n, why: 'x' }
    expect(() => assertTransfer(g, { ...ledger, gasToday: DEFAULT_SIM.dailyGas.toString() }, DEFAULT_SIM, 10n ** 15n)).toThrow(/SIM_DAILY_GAS_ETH/)
    expect(() => assertTransfer({ ...g, amount: 0n }, ledger, DEFAULT_SIM, 0n)).toThrow(LimitError)
  })
  it('refuses an open above the size cap and a deposit above the wallet ceiling', () => {
    expect(() => assertStep({ kind: 'open', long: true, size: DEFAULT_SIM.maxSize + 1n, leverage: 5 }, DEFAULT_SIM)).toThrow(/SIM_MAX_SIZE_ETH/)
    expect(() => assertStep({ kind: 'open', long: true, size: DEFAULT_SIM.maxSize, leverage: 5 }, DEFAULT_SIM)).not.toThrow()
    expect(() => assertStep({ kind: 'deposit', usdc: DEFAULT_SIM.walletUsdc + 1n }, DEFAULT_SIM)).toThrow(/SIM_WALLET_USDC/)
  })
})

describe('simSettings', () => {
  it('defaults match the documented ones', () => {
    expect(simSettings({})).toEqual(DEFAULT_SIM)
  })
  it('reads decimal amounts and lists every problem at once', () => {
    const c = simSettings({ SIM_MAX_SIZE_ETH: '0.25', SIM_WALLET_USDC: '150.5', SIM_WALLETS: '6' })
    expect(c.maxSize).toBe(eth(0.25))
    expect(c.walletUsdc).toBe(150_500_000n)
    expect(c.wallets).toBe(6)
    try {
      simSettings({ SIM_WALLETS: '0', SIM_MAX_SIZE_ETH: 'lots', SIM_MARKETS: 'ETH,DOGE', SIM_MIN_LEVERAGE: '200' })
      throw Error('expected ConfigError')
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError)
      expect((e as ConfigError).problems).toHaveLength(4)
    }
  })
  it('refuses amounts above the hard ceilings', () => {
    expect(() => simSettings({ SIM_MAX_SIZE_ETH: '10' })).toThrow(ConfigError)
    expect(() => simSettings({ SIM_DAILY_USDC: '1000000' })).toThrow(ConfigError)
  })
})

const btc = (x: number) => BigInt(Math.round(x * 1e6)) * 10n ** 12n
/** The BTC book on 15 Nov 2026: mark $65,000, 10x maximum, step 0.000001 BTC, RISEx minimum 0.0001 BTC, caps 0.3 BTC a side */
const btcMarket = (over: Partial<MarketView> = {}): MarketView =>
  market({ mark: 65_000n * WAD, mid: 65_000n * WAD, stepSize: 10n ** 12n, minOrderSize: btc(0.0001), maxLeverage: 10, maxLongOI: btc(0.3), maxShortOI: btc(0.3), ...over })

describe('two books', () => {
  const both = { ...eager, markets: ['ETH', 'BTC'] }

  it('plans BTC with its own sizes and leverage, under the book maximum, with half the wallet USDC', () => {
    const cfg = forMarket(both, 'BTC')
    expect(cfg).toMatchObject({ market: 'BTC', minSize: btc(0.001), maxSize: btc(0.02), minLeverage: 2, maxLeverage: 8, marketUsdc: 100n * USDC })
    const wild = { ...cfg, highLeverageChance: 0.5 }
    const leverages = new Set<number>()
    for (let seed = 1; seed <= 300; seed++) {
      const plan = planRound(wallet(), freshMemo(), btcMarket(), wild, seededRandom(seed), 0)
      expect(plan.why).toMatch(/^open_(long|short)$/)
      const open = plan.steps.at(-1) as Extract<(typeof plan.steps)[number], { kind: 'open' }>
      const deposit = plan.steps.find((s) => s.kind === 'deposit') as any
      leverages.add(open.leverage)
      expect(open.leverage).toBeLessThanOrEqual(9) // 90% of the book's 10x
      expect(open.size).toBeGreaterThanOrEqual(btc(0.001))
      expect(open.size).toBeLessThanOrEqual(btc(0.02))
      expect(open.size % 10n ** 12n).toBe(0n)
      expect(deposit.usdc).toBeLessThanOrEqual(100n * USDC)
      expect(() => assertStep(open, cfg)).not.toThrow()
    }
    expect(leverages.has(9)).toBe(true) // the high draw of 10x, capped
    expect(Math.min(...leverages)).toBeGreaterThanOrEqual(2)
  })

  it('ETH keeps its own range and gets the other half of the wallet USDC', () => {
    const cfg = forMarket(both, 'ETH')
    expect(cfg).toMatchObject({ market: 'ETH', minSize: eth(0.01), maxSize: eth(0.3), maxLeverage: 100, marketUsdc: 100n * USDC })
    for (let seed = 1; seed <= 100; seed++) {
      const plan = planRound(wallet(), freshMemo(), market(), cfg, seededRandom(seed), 0)
      const deposit = plan.steps.find((s) => s.kind === 'deposit') as any
      if (deposit) expect(deposit.usdc).toBeLessThanOrEqual(100n * USDC)
    }
  })

  it('a BTC open above the BTC cap is refused by name, and ETH sizes are not judged by BTC limits', () => {
    expect(() => assertStep({ kind: 'open', long: true, size: btc(0.021), leverage: 5 }, forMarket(both, 'BTC'))).toThrow(/SIM_MAX_SIZE_BTC/)
    expect(() => assertStep({ kind: 'open', long: true, size: eth(0.3), leverage: 5 }, forMarket(both, 'ETH'))).not.toThrow()
  })

  it('keeps simulated traders within half of each BTC side', () => {
    const cfg = forMarket(both, 'BTC')
    let m = btcMarket()
    let opened = 0n
    for (let seed = 1; seed <= 60; seed++) {
      const plan = planRound(wallet(), freshMemo(), m, cfg, seededRandom(seed), 0)
      const open = plan.steps.find((s) => s.kind === 'open') as any
      if (!open) continue
      opened += open.size
      m = { ...m, longOI: m.longOI + (open.long ? open.size : 0n), shortOI: m.shortOI + (open.long ? 0n : open.size) }
    }
    expect(m.longOI).toBeLessThanOrEqual(btc(0.15))
    expect(m.shortOI).toBeLessThanOrEqual(btc(0.15))
    expect(opened).toBeGreaterThan(btc(0.2))
    expect(planRound(wallet(), freshMemo(), btcMarket({ longOI: btc(0.15), shortOI: btc(0.15) }), cfg, seededRandom(1), 0).why).toBe('sides_full')
  })

  it('funding counts margin on both books and holds off while either has a position', () => {
    const a = wallet({ usdc: 0n })
    const onEth = { ...a, collateral: 30n * WAD, equity: 30n * WAD }
    const onBtc = { ...a, collateral: 40n * WAD, equity: 10n * WAD }
    const [w] = combineWallets([[onEth], [onBtc]])
    expect(w).toMatchObject({ usdc: 0n, collateral: 40n * WAD, size: 0n, waiting: 0n })
    expect(planFunding([w], freshLedger('2026-11-15'), { usdc: 10_000n * USDC, gas: WAD }, DEFAULT_SIM)).toEqual([{ to: a.address, token: 'usdc', amount: 160n * USDC, why: 'usdc_low' }])
    const [busy] = combineWallets([[onEth], [{ ...onBtc, size: btc(0.01) }]])
    expect(planFunding([busy], freshLedger('2026-11-15'), { usdc: 10_000n * USDC, gas: WAD }, DEFAULT_SIM)).toEqual([])
    expect(() => combineWallets([[a], [wallet({ address: '0x0000000000000000000000000000000000000002' })]])).toThrow()
  })
})

describe('limits that follow the wallet count', () => {
  it('daily budgets are wallets × per-wallet amount × 1.5 unless set', () => {
    expect(simSettings({})).toMatchObject({ wallets: 10, dailyUsdc: 3_000n * USDC, dailyGas: 15n * 10n ** 15n, markets: ['ETH', 'BTC'] })
    expect(simSettings({ SIM_WALLETS: '16', SIM_WALLET_USDC: '300' })).toMatchObject({ dailyUsdc: 7_200n * USDC, dailyGas: 24n * 10n ** 15n })
    expect(simSettings({ SIM_WALLETS: '4', SIM_DAILY_USDC: '500' }).dailyUsdc).toBe(500n * USDC)
    expect(simSettings({ SIM_WALLETS: '16', SIM_WALLET_USDC: '10000' }).dailyUsdc).toBe(100_000n * USDC) // the hard ceiling
  })

  it('reads per-market sizes and leverage, with the bare leverage names still meaning ETH', () => {
    const c = simSettings({ SIM_MAX_SIZE_BTC: '0.05', SIM_MAX_LEVERAGE_BTC: '9', SIM_MAX_LEVERAGE: '50' })
    expect(c.perMarket.BTC).toMatchObject({ maxSize: btc(0.05), maxLeverage: 9 })
    expect(c.perMarket.ETH.maxLeverage).toBe(50)
    expect(() => simSettings({ SIM_MAX_SIZE_BTC: '1' })).toThrow(ConfigError)
    expect(() => simSettings({ SIM_MIN_LEVERAGE_BTC: '9', SIM_MAX_LEVERAGE_BTC: '3' })).toThrow(/SIM_MIN_LEVERAGE_BTC/)
    expect(simSettings({ SIM_MARKETS: 'BTC' })).toMatchObject({ markets: ['BTC'], maxSize: btc(0.02), maxLeverage: 8 })
  })

  it('reports a funder that cannot cover the top-ups, and funds what it can', () => {
    const empty = Array.from({ length: 10 }, (_, i) => combineWallets([[wallet({ address: `0x${String(i + 1).padStart(40, '0')}`, usdc: 0n, gas: 0n })]])[0])
    const ledger = freshLedger('2026-11-15')
    const short = funderStatus(empty, ledger, { usdc: 1_200n * USDC, gas: 26n * 10n ** 15n }, DEFAULT_SIM)
    expect(short).toMatchObject({ low: true, usdcLow: true, gasLow: false, wantedUsdc: 2_000n * USDC, wantedGas: 10n ** 16n })
    const sent = planFunding(empty, ledger, { usdc: 1_200n * USDC, gas: 26n * 10n ** 15n }, DEFAULT_SIM)
    expect(sent.filter((t) => t.token === 'usdc').reduce((a, t) => a + t.amount, 0n)).toBe(1_200n * USDC)
    const ok = funderStatus(empty, ledger, { usdc: 5_000n * USDC, gas: WAD }, DEFAULT_SIM)
    expect(ok.low).toBe(false)
    // Nothing wanted, but not even one top-up left
    expect(funderStatus([], ledger, { usdc: 50n * USDC, gas: WAD }, DEFAULT_SIM)).toMatchObject({ low: true, usdcLow: true, wantedUsdc: 0n })
  })
})
