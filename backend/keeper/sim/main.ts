// Simulated traders for the synthetic queue books on RISE testnet: wallets this lane
// generates itself, funded by one funder key, opening and closing at random so the book has live activity.
//
//   RISEX_NETWORK=testnet KEEPER_CHAIN_ID=11155931 npx vite-node sim/main.ts
//
// Observe mode by default: it creates its wallet file, reads the book, plans every wallet's round and the funder's
// top-ups, simulates each call, logs what it would send and sends nothing. KEEPER_EXECUTE=YES with the funder's key
// in KEEPER_TESTNET_PRIVATE_KEY (on Fly: the secret SIM_FUNDER_KEY) makes it send. SIM_MODE=off idles it.
// See sim/README.md.
import { randomInt } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createWalletClient, getAddress, http, parseAbi, type Address, type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { RISEX_TESTNET } from '@dojima/risex'
import { jsonSafe, readBook, readBookSuite, readBookTraders, readMany, type BookSuite } from '@dojima/book-sdk/state'
import { Health } from '../shared/health'
import {
  ConfigError,
  Journal,
  RpcBackoff,
  acquireKeyLock,
  clients,
  exitOnConfigError,
  laneConfig,
  log,
  requireTestnet,
  revertName,
  safeError,
  setLogContext,
  testnetChain,
  type LaneConfig,
} from '../shared/runtime'
import {
  assertStep,
  afterOpen,
  combineWallets,
  forMarket,
  freshMemo,
  funderStatus,
  planFunding,
  planRound,
  rollLedger,
  seededRandom,
  simSettings,
  type FunderStatus,
  type MarketView,
  type SimConfig,
  type Step,
  type WalletMemo,
  type WalletView,
} from './core'
import { fundTick, type FunderIO, type FundingState } from './funding'
import { NonceTracker, WalletSender, isNonceTooLow, type ChainIO, type StepOutcome } from './sender'
import { loadWallets } from './wallets'

const BOOK_ABI = parseAbi([
  'function open(bool long, uint256 size)',
  'function close(uint256 size)',
  'function closeAtMarket(uint256 size, uint256 worstPrice)',
  'function cancelQueued()',
  'function depositMargin(uint256 amount)',
  'function withdrawMargin(uint256 amount)',
  'function tradeFeeBps() view returns (uint16)',
  'event Filled(address indexed trader, int256 sizeDelta, uint256 price, int256 newSize, int256 realizedPnl, uint256 fee, uint8 source)',
  'event Liquidated(address indexed trader, address indexed liquidator, int256 size, int256 equity, uint256 reward)',
  'error BadSize()',
  'error CloseExceedsEquity(uint256 shortfall)',
  'error FlipNotAllowed()',
  'error InsufficientCollateral()',
  'error InsufficientMargin()',
  'error MustLiquidate()',
  'error NoBook()',
  'error NothingFilled()',
  'error NothingQueued()',
  'error OICap()',
  'error OpensPaused()',
  'error OrderPending()',
  'error PoolCover()',
  'error PoolInsolvent()',
  'error PriceGate(uint256 mid, uint256 mark)',
  'error Slippage(uint256 price, uint256 worstPrice)',
  'error ZeroAmount()',
])
const POSITION_ABI = parseAbi(['function positionOf(address) view returns (int256 size, uint256 entryPrice, uint256 collateral)'])
const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
])
/** Testnet book proxies by market; SIM_BOOK_<MARKET> overrides */
const DEFAULT_BOOKS: Record<string, Address> = {
  ETH: '0xb070893EC0a416AC72ddD77D226f9513B327B1f1',
  BTC: '0x4CebD759CE967967Ca922eA63B6FB96d8fa4B8fb',
}
/** Calls that place or cancel a RISEx order inside the transaction; see VENUE_ORDER_GAS_FLOOR in book/main.ts */
const VENUE_GAS_FLOOR = 1_500_000n

const env = process.env
const lane = 'sim-traders'
let config: LaneConfig
let sim: SimConfig
let books: { market: string; address: Address }[]
try {
  config = laneConfig(env, { journal: './state/sim-traders-journal.json', pollMs: 5_000 })
  sim = simSettings(env)
  const problems: string[] = []
  books = sim.markets.map((market) => {
    const raw = env[`SIM_BOOK_${market}`] || DEFAULT_BOOKS[market]
    try {
      return { market, address: getAddress(raw) }
    } catch {
      problems.push(`SIM_BOOK_${market} is not an address`)
      return { market, address: DEFAULT_BOOKS.ETH }
    }
  })
  if (env.SIM_MODE && !['on', 'off'].includes(env.SIM_MODE)) problems.push(`SIM_MODE="${env.SIM_MODE}" must be on or off`)
  if (problems.length) throw new ConfigError(problems)
} catch (error) {
  exitOnConfigError(error)
}
const off = () => process.env.SIM_MODE === 'off'
const mode = off() ? 'off' : config.execute ? 'execute' : 'observe'
setLogContext({ lane, mode })
const walletsFile = env.SIM_WALLETS_FILE || './state/sim-traders.json'
const summaryFile = env.SIM_SUMMARY_FILE || './state/sim-traders-summary.json'
const seed = env.SIM_SEED ? Number(env.SIM_SEED) : randomInt(2 ** 31)
const rng = seededRandom(seed)

const { publicClient, wallet: funderWallet } = clients(config)
await requireTestnet(publicClient)
const suites = new Map<string, BookSuite>()
for (const b of books) suites.set(b.market, await readBookSuite(publicClient, b.address))
const funder = config.signer ?? null

if (env.KEEPER_CHECK_CONFIG === 'YES') {
  let store: ReturnType<typeof loadWallets>
  try {
    store = loadWallets(walletsFile, sim.wallets, RISEX_TESTNET.chainId, undefined, false)
  } catch (error) {
    exitOnConfigError(error)
  }
  log('config_ok', {
    books: books.map((b) => ({ ...b, marketId: suites.get(b.market)?.marketId, minOrderSize: suites.get(b.market)?.minOrderSize })),
    wallets: store.accounts.map((a) => a.address),
    walletsToCreate: sim.wallets - store.accounts.length,
    funder: funder?.address ?? null,
    execute: config.execute,
    simMode: env.SIM_MODE ?? 'on',
    limits: limitsOf(sim),
  })
  process.exit(0)
}

let accounts: PrivateKeyAccount[]
try {
  const store = loadWallets(walletsFile, sim.wallets, RISEX_TESTNET.chainId)
  accounts = store.accounts
  if (store.created) log('sim_wallets_created', { created: store.created, wallets: accounts.map((a) => a.address) })
  if (store.tightened) log('sim_wallets_file_tightened', { action: 'the wallet file was readable by others; narrowed to mode 600' }, 'warn')
  if (config.execute) {
    if (funder) acquireKeyLock(funder.address, lane)
    for (const a of accounts) acquireKeyLock(a.address, lane)
  }
} catch (error) {
  exitOnConfigError(error)
}
const chain = testnetChain(config.rpc)
const traderWallets = new Map(accounts.map((a) => [a.address, createWalletClient({ account: a, chain, transport: http(config.rpc, { timeout: 30_000 }) })]))

type Counts = { opens: number; closesQueue: number; closesMarket: number; cancels: number; deposits: number; withdrawals: number; liquidations: number; fills: { queue: number; resting: number; market: number } }
const freshCounts = (): Counts => ({ opens: 0, closesQueue: 0, closesMarket: 0, cancels: 0, deposits: 0, withdrawals: 0, liquidations: 0, fills: { queue: 0, resting: 0, market: 0 } })
type State = FundingState & {
  memos: Record<string, WalletMemo>
  counts: Counts
  perWallet: Record<string, Counts>
  skips: Record<string, number>
  logsThrough?: string
}
let journal: Journal<State>
try {
  journal = new Journal<State>(config.journalPath, `sim:${RISEX_TESTNET.chainId}:${config.actor.toLowerCase()}`, { memos: {}, counts: freshCounts(), perWallet: {}, skips: {} })
} catch (error) {
  exitOnConfigError(error)
}
const st = journal.state

const health = new Health({ lane, mode: config.execute ? 'execute' : 'observe', maxPassAgeMs: Math.max(300_000, 3 * sim.tickMs) })
if (config.healthPort !== null) {
  const server = await health.serve(config.healthPort, config.healthHost)
  log('health_listening', { host: config.healthHost, port: (server.address() as { port: number }).port })
}
const backoff = new RpcBackoff(log)

log('sim_config', {
  network: RISEX_TESTNET.name,
  chainId: RISEX_TESTNET.chainId,
  books: books.map((b) => ({ ...b, marketId: suites.get(b.market)?.marketId, minOrderSize: suites.get(b.market)?.minOrderSize, stepSize: suites.get(b.market)?.stepSize })),
  wallets: accounts.map((a) => a.address),
  funder: funder?.address ?? null,
  execute: config.execute,
  simMode: env.SIM_MODE ?? 'on',
  seed,
  limits: limitsOf(sim),
})

function limitsOf(c: SimConfig) {
  return jsonSafe({
    wallets: c.wallets,
    markets: Object.fromEntries(
      c.markets.map((m) => {
        const x = forMarket(c, m)
        return [m, { minSize: x.minSize, maxSize: x.maxSize, leverage: [x.minLeverage, x.maxLeverage], highLeverage: x.highLeverage, usdcPerWallet: x.marketUsdc }]
      }),
    ),
    highLeverageChance: c.highLeverageChance,
    walletUsdc: c.walletUsdc,
    lowUsdc: c.lowUsdc,
    dailyUsdc: c.dailyUsdc,
    walletGas: c.walletGas,
    lowGas: c.lowGas,
    dailyGas: c.dailyGas,
    sideCapBps: c.sideCapBps,
  })
}

const bump = (address: string, f: (c: Counts) => void) => {
  f(st.counts)
  st.perWallet[address] ??= freshCounts()
  f(st.perWallet[address])
}
const skip = (reason: string) => {
  st.skips[reason] = (st.skips[reason] ?? 0) + 1
}

type Call = { address: Address; abi: typeof BOOK_ABI | typeof ERC20_ABI; functionName: string; args: readonly unknown[] }

/** The raw revert bytes, from the first error in the cause chain that carries them (for the log, never a key). */
function revertData(error: unknown): string | null {
  for (let e: any = error, depth = 0; e && depth < 10; e = e.cause, depth++) {
    for (const v of [e.raw, e.data, e.data?.data]) if (typeof v === 'string' && /^0x[0-9a-fA-F]*$/.test(v)) return v
  }
  return null
}

/** Each wallet's sender, kept for the life of the process: its nonce and the block of its last confirmed step. */
const senders = new Map(
  accounts.map((a) => {
    const client = traderWallets.get(a.address)!
    const io: ChainIO = {
      pendingNonce: () => publicClient.getTransactionCount({ address: a.address, blockTag: 'pending' }),
      head: () => publicClient.getBlockNumber({ cacheTime: 0 }),
      simulate: async (call, blockNumber) => {
        await publicClient.simulateContract({ ...call, account: a.address, blockNumber } as any)
      },
      estimate: (call, blockNumber) => publicClient.estimateContractGas({ ...call, account: a.address, blockNumber } as any),
      broadcast: async (call, nonce, gas) => {
        await requireTestnet(publicClient)
        return client.writeContract({ ...call, account: a, chain, gas, nonce } as any)
      },
      wait: async (hash) => {
        try {
          const r = await publicClient.waitForTransactionReceipt({ hash: hash as Hex, timeout: 60_000 })
          return { status: r.status, block: r.blockNumber }
        } catch {
          return null
        }
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    }
    return [a.address, new WalletSender(io)]
  }),
)

function callFor(step: Step, book: Address, usdc: Address): Call {
  switch (step.kind) {
    case 'approve':
      return { address: usdc, abi: ERC20_ABI, functionName: 'approve', args: [book, step.usdc] }
    case 'deposit':
      return { address: book, abi: BOOK_ABI, functionName: 'depositMargin', args: [step.usdc] }
    case 'withdraw':
      return { address: book, abi: BOOK_ABI, functionName: 'withdrawMargin', args: [step.usdc] }
    case 'open':
      return { address: book, abi: BOOK_ABI, functionName: 'open', args: [step.long, step.size] }
    case 'close':
      return { address: book, abi: BOOK_ABI, functionName: 'close', args: [step.size] }
    case 'closeAtMarket':
      return { address: book, abi: BOOK_ABI, functionName: 'closeAtMarket', args: [step.size, step.worstPrice] }
    case 'cancel':
      return { address: book, abi: BOOK_ABI, functionName: 'cancelQueued', args: [] }
  }
}
const VENUE_STEPS = new Set(['open', 'close', 'closeAtMarket', 'cancel'])
const describe = (s: Step, market: string) =>
  s.kind === 'open'
    ? `open ${s.long ? 'long' : 'short'} ${s.size} on ${market} at ${s.leverage}x`
    : s.kind === 'approve' || s.kind === 'deposit' || s.kind === 'withdraw'
      ? `${s.kind} ${s.usdc} USDC (6 dp) on ${market}`
      : `${s.kind}${'size' in s ? ` ${s.size}` : ''} on ${market}`

function countStep(address: string, s: Step) {
  bump(address, (c) => {
    if (s.kind === 'open') c.opens++
    else if (s.kind === 'close') c.closesQueue++
    else if (s.kind === 'closeAtMarket') c.closesMarket++
    else if (s.kind === 'cancel') c.cancels++
    else if (s.kind === 'deposit') c.deposits++
    else if (s.kind === 'withdraw') c.withdrawals++
  })
}

/** Fills and liquidations of our wallets since the last scan, in chunks the testnet RPC accepts. */
async function scanLogs(head: bigint) {
  const ours = new Set(accounts.map((a) => a.address.toLowerCase()))
  const from = st.logsThrough ? BigInt(st.logsThrough) + 1n : head
  const until = from + 5_000n - 1n < head ? from + 5_000n - 1n : head
  if (from > until) return
  const logs = await publicClient.getLogs({ address: books.map((b) => b.address), events: BOOK_ABI.filter((x) => x.type === 'event'), fromBlock: from, toBlock: until })
  for (const l of logs as any[]) {
    const trader = String(l.args.trader ?? '').toLowerCase()
    if (!ours.has(trader)) continue
    const address = getAddress(trader)
    if (l.eventName === 'Liquidated') {
      bump(address, (c) => c.liquidations++)
      const market = books.find((b) => b.address.toLowerCase() === String(l.address).toLowerCase())?.market
      if (market) st.memos[`${market}:${address}`] = { ...(st.memos[`${market}:${address}`] ?? freshMemo()), holdUntil: null, pendingSince: null }
      log('sim_liquidated', { trader: address, market, size: l.args.size, equity: l.args.equity, block: l.blockNumber, tx: l.transactionHash })
    } else if (l.eventName === 'Filled') {
      const source = Number(l.args.source)
      bump(address, (c) => (source === 0 ? c.fills.queue++ : source === 1 ? c.fills.resting++ : c.fills.market++))
    }
  }
  st.logsThrough = until.toString()
}

type Snapshot = { market: string; book: Address; usdc: Address; view: MarketView; wallets: WalletView[]; entry: Map<string, bigint> }
let lastSnapshot: { snaps: Snapshot[]; funderUsdc: bigint; funderGas: bigint } | null = null

async function read(): Promise<{ snaps: Snapshot[]; funderUsdc: bigint; funderGas: bigint }> {
  const addresses = accounts.map((a) => a.address)
  const gas = await Promise.all([...addresses, config.actor].map((a) => publicClient.getBalance({ address: a })))
  const snaps: Snapshot[] = []
  let funderUsdc = 0n
  for (const b of books) {
    const suite = suites.get(b.market)!
    if (!suite.usdc) throw Error(`${b.market} book reports no USDC address`)
    const usdc = suite.usdc
    const [book, rows, feeBps, balances] = await Promise.all([
      readBook(publicClient, suite),
      readBookTraders(publicClient, suite, addresses),
      publicClient.readContract({ address: b.address, abi: BOOK_ABI, functionName: 'tradeFeeBps' }),
      readMany(publicClient, [
        ...addresses.flatMap((a) => [
          { address: usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [a] },
          { address: usdc, abi: ERC20_ABI, functionName: 'allowance', args: [a, b.address] },
        ]),
        { address: usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [config.actor] },
      ]),
    ])
    if (balances.some((v) => v === undefined)) throw Error(`${b.market}: USDC balances are unreadable`)
    // Funding and the per-tick USDC count treat the wallet's USDC as one balance shared by every book
    if (snaps.length && snaps[0].usdc.toLowerCase() !== usdc.toLowerCase()) throw Error(`${b.market} book settles in a different USDC from ${snaps[0].market}`)
    funderUsdc = balances[balances.length - 1]
    if (book.mark === null) throw Error(`${b.market} book has no mark price`)
    snaps.push({
      market: b.market,
      book: b.address,
      usdc,
      view: {
        mark: book.mark,
        mid: book.mid,
        stepSize: suite.stepSize,
        minOrderSize: suite.minOrderSize,
        maxLeverage: book.params.maxLeverage,
        tradeFeeBps: Number(feeBps),
        longOI: book.longOI,
        shortOI: book.shortOI,
        maxLongOI: book.params.maxLongOI,
        maxShortOI: book.params.maxShortOI,
        queueSide: book.queue.side,
        queueTotal: book.queue.total,
        opensPaused: book.params.opensPaused,
      },
      wallets: rows.map((r, i) => ({
        address: r.trader,
        usdc: balances[2 * i],
        allowance: balances[2 * i + 1],
        gas: gas[i],
        size: r.size,
        collateral: r.collateral,
        equity: r.equity,
        waiting: r.waiting ?? 0n,
      })),
      entry: new Map(rows.map((r) => [r.trader, r.entryPrice])),
    })
  }
  return { snaps, funderUsdc, funderGas: gas[gas.length - 1] }
}

/** The funder's chain I/O for `fundTick`: broadcast with an explicit nonce, wait up to 60 s, check a pending hash. */
/** The funder's nonce, kept across ticks for the same reason as each wallet's (see sim/sender.ts) */
const funderNonces = new NonceTracker()
function funderIO(usdc: Address): FunderIO {
  const signer = funder!
  const client = funderWallet!
  return {
    async broadcast(t) {
      await requireTestnet(publicClient)
      const nonce = await funderNonces.take(() => publicClient.getTransactionCount({ address: signer.address, blockTag: 'pending' }))
      let hash: string
      try {
        if (t.token === 'gas') hash = await client.sendTransaction({ account: signer, chain, to: t.to as Address, value: t.amount, nonce } as any)
        else {
          const call = { address: usdc, abi: ERC20_ABI, functionName: 'transfer', args: [t.to, t.amount] } as const
          await publicClient.simulateContract({ ...call, account: signer.address } as any)
          hash = await client.writeContract({ ...call, account: signer, chain, nonce } as any)
        }
      } catch (error) {
        if (isNonceTooLow(error)) funderNonces.tooLow(nonce)
        throw error
      }
      funderNonces.used(nonce)
      log('tx_submitted', { from: signer.address, description: `${t.token} top-up of ${t.amount} to ${t.to}`, hash, nonce })
      return { hash, nonce }
    },
    async wait(hash) {
      try {
        const r = await publicClient.waitForTransactionReceipt({ hash: hash as Hex, timeout: 60_000 })
        return r.status
      } catch {
        funderNonces.forget()
        return null
      }
    },
    async status(p) {
      const receipt = await publicClient.getTransactionReceipt({ hash: p.hash as Hex }).then((r) => r.status, () => null)
      const known = receipt !== null || (await publicClient.getTransaction({ hash: p.hash as Hex }).then(() => true, () => false))
      const confirmedNonce = await publicClient.getTransactionCount({ address: signer.address, blockTag: 'latest' })
      return { receipt, known, confirmedNonce }
    },
  }
}

/** The funder's balances against what the wallets need, as of the last tick; in the summary as `funderLow` */
let lastFunder: FunderStatus | null = null

/**
 * This tick's top-ups over every book; returns how many landed. A funder that cannot cover what the wallets need is
 * reported (log and summary) and funds what it can; the wallets keep trading with what they hold. Observe mode plans
 * as if the funder could cover today's budget and logs.
 */
async function fund(snaps: Snapshot[], funderUsdc: bigint, funderGas: bigint, now: number): Promise<number> {
  const wallets = combineWallets(snaps.map((s) => s.wallets))
  st.ledger = rollLedger(st.ledger, now)
  const status = funderStatus(wallets, st.ledger, { usdc: funderUsdc, gas: funderGas }, sim)
  if (status.low !== (lastFunder?.low ?? false)) {
    log(status.low ? 'sim_funder_low' : 'sim_funder_ok', { funder: config.actor, ...(jsonSafe(status) as object) }, status.low ? 'warn' : 'info')
  }
  lastFunder = status
  if (config.execute && funder && funderWallet) {
    const r = await fundTick(st, wallets, { usdc: funderUsdc, gas: funderGas }, sim, funderIO(snaps[0].usdc), now, () => journal.save(), log)
    return r.landed
  }
  for (const t of planFunding(wallets, st.ledger, { usdc: sim.dailyUsdc, gas: 2n * sim.dailyGas }, sim)) {
    log('would_transact', { from: config.actor, description: `send ${t.amount} ${t.token === 'usdc' ? 'USDC (6 dp)' : 'wei of gas'} to ${t.to}` })
    log('sim_fund', { to: t.to, token: t.token, amount: t.amount, why: t.why, outcome: 'observed' })
  }
  return 0
}

/**
 * USDC each wallet has moved into a book this tick, so the next book's plan starts from what is left in the wallet
 * (the snapshot was read before the first book's rounds).
 */
type Spent = Map<string, bigint>

async function rounds(snap: Snapshot, now: number, spent: Spent) {
  const cfg = forMarket(sim, snap.market)
  for (const read of snap.wallets) {
    const used = spent.get(read.address) ?? 0n
    const w = used > 0n ? { ...read, usdc: read.usdc > used ? read.usdc - used : 0n } : read
    const key = `${snap.market}:${w.address}`
    const memo = st.memos[key] ?? freshMemo()
    const plan = planRound(w, memo, snap.view, cfg, rng, now)
    if (plan.why === 'not_due') continue
    if (plan.steps.length === 0) {
      st.memos[key] = plan.memo
      if (plan.why !== 'holding' && plan.why !== 'order_waiting') log('sim_round', { trader: w.address, market: snap.market, why: plan.why })
      continue
    }
    const sender = senders.get(w.address as Address)!
    let done = true
    /** What the step before made true, checked at the block the next one is simulated at */
    let ready: ((block: bigint) => Promise<boolean>) | undefined
    for (const step of plan.steps) {
      const label = describe(step, snap.market)
      try {
        assertStep(step, cfg)
      } catch (error) {
        skip('limit')
        log('sim_limit_refused', { trader: w.address, step: label, reason: safeError(error) }, 'warn')
        done = false
        break
      }
      let sent: StepOutcome
      try {
        sent = await sender.send(callFor(step, snap.book, snap.usdc), config.execute, VENUE_STEPS.has(step.kind) ? VENUE_GAS_FLOOR : undefined, config.execute ? ready : undefined)
      } catch (error) {
        sent = { outcome: 'failed', reason: 'read', block: null, error }
      }
      if (sent.outcome === 'observed') log('would_transact', { from: w.address, description: label, simBlock: sent.block })
      else if (sent.outcome === 'confirmed' || sent.outcome === 'reverted') {
        log(sent.outcome === 'confirmed' ? 'tx_confirmed' : 'tx_reverted', { from: w.address, description: label, hash: sent.hash, nonce: sent.nonce, block: sent.block })
        if (sent.outcome === 'confirmed') countStep(w.address, step)
        else skip('reverted')
      } else if (sent.outcome === 'skipped') {
        // PriceGate (mid and mark more than the gate apart) is the market, not a fault: try again next round
        const name = revertName(sent.error) ?? 'simulation_failed'
        const reason = name.startsWith('PriceGate') ? 'price_gate' : name
        skip(reason)
        log('sim_skip', { trader: w.address, market: snap.market, step: label, reason, simBlock: sent.block, revertData: revertData(sent.error), error: revertName(sent.error) ? undefined : safeError(sent.error) }, reason === 'price_gate' ? 'info' : 'warn')
      } else if (sent.outcome === 'failed') {
        skip(sent.reason)
        log('action_failed', { trader: w.address, step: label, reason: sent.reason, simBlock: sent.block, nonce: sender.nonces.peek, revertData: revertData(sent.error), error: safeError(sent.error) })
      }
      if (sent.outcome !== 'confirmed' && sent.outcome !== 'observed') {
        done = false
        break
      }
      if (step.kind === 'open') snap.view = afterOpen(snap.view, step.long, step.size)
      if (step.kind === 'deposit') spent.set(w.address, used + step.usdc)
      ready = readyAfter(step, w, snap)
    }
    log('sim_round', { trader: w.address, market: snap.market, why: plan.why, steps: plan.steps.map((s) => describe(s, snap.market)), done })
    // A round that did not finish keeps the old hold and order timers; only its turn moves on
    st.memos[key] = done ? plan.memo : { ...memo, nextActAt: plan.memo.nextActAt }
    journal.save()
  }
}

/** A check that `step`'s effect is readable at a block: the allowance an approve set, the margin a deposit added. */
function readyAfter(step: Step, w: WalletView, snap: Snapshot): ((block: bigint) => Promise<boolean>) | undefined {
  const owner = w.address as Address
  if (step.kind === 'approve') {
    return async (blockNumber) => (await publicClient.readContract({ address: snap.usdc, abi: ERC20_ABI, functionName: 'allowance', args: [owner, snap.book], blockNumber })) >= step.usdc
  }
  if (step.kind === 'deposit' || step.kind === 'withdraw') {
    const delta = step.usdc * 10n ** 12n
    const expected = step.kind === 'deposit' ? w.collateral + delta : w.collateral - delta
    return async (blockNumber) => {
      const [, , collateral] = (await publicClient.readContract({ address: snap.book, abi: POSITION_ABI, functionName: 'positionOf', args: [owner], blockNumber })) as readonly [bigint, bigint, bigint]
      return step.kind === 'deposit' ? collateral >= expected : collateral <= expected
    }
  }
  return undefined
}

function writeSummary(snaps: Snapshot[], head: bigint) {
  const body = jsonSafe({
    updatedAt: new Date().toISOString(),
    block: head,
    mode: off() ? 'off' : config.execute ? 'execute' : 'observe',
    chainId: RISEX_TESTNET.chainId,
    books: books,
    funder: funder?.address ?? null,
    // True when the funder cannot pay today's planned top-ups or one full top-up; the wallets keep trading regardless
    funderLow: lastFunder?.low ?? null,
    funderBalances: lastFunder ? { usdc: lastFunder.usdc, gas: lastFunder.gas, wantedUsdc: lastFunder.wantedUsdc, wantedGas: lastFunder.wantedGas, usdcLow: lastFunder.usdcLow, gasLow: lastFunder.gasLow } : null,
    limits: limitsOf(sim),
    funding: st.ledger ?? null,
    pendingFunding: st.pendingFunding ?? null,
    counts: st.counts,
    skips: st.skips,
    wallets: accounts.map((a) => ({
      address: a.address,
      gas: snaps[0]?.wallets.find((w) => w.address === a.address)?.gas ?? null,
      usdc: snaps[0]?.wallets.find((w) => w.address === a.address)?.usdc ?? null,
      positions: snaps.map((s) => {
        const w = s.wallets.find((x) => x.address === a.address)!
        return { market: s.market, size: w.size, entryPrice: s.entry.get(a.address) ?? null, collateral: w.collateral, equity: w.equity, waiting: w.waiting }
      }),
      counts: st.perWallet[a.address] ?? freshCounts(),
    })),
  })
  mkdirSync(dirname(summaryFile), { recursive: true })
  const tmp = `${summaryFile}.tmp`
  writeFileSync(tmp, JSON.stringify(body, null, 2))
  renameSync(tmp, summaryFile)
  return body
}

async function tick() {
  await requireTestnet(publicClient)
  const head = await publicClient.getBlock()
  if (off()) {
    if (lastSnapshot) writeSummary(lastSnapshot.snaps, head.number)
    health.pass(head.number, Number(head.timestamp), { simMode: 'off' })
    return
  }
  const now = Date.now()
  await scanLogs(head.number).catch((error) => log('sim_log_scan_degraded', { error: safeError(error) }, 'warn'))
  let snapshot = await read()
  // Funding counts each wallet's margin on every book; USDC is the same token on all of them. Wallets just topped up
  // are read again, so they trade with what they now hold.
  if (snapshot.snaps.length && (await fund(snapshot.snaps, snapshot.funderUsdc, snapshot.funderGas, now)) > 0) snapshot = await read()
  lastSnapshot = snapshot
  const spent: Spent = new Map()
  for (const snap of snapshot.snaps) await rounds(snap, now, spent)
  journal.save()
  writeSummary(snapshot.snaps, head.number)
  health.pass(head.number, Number(head.timestamp), { simMode: 'on', wallets: accounts.length, counts: jsonSafe(st.counts), funding: st.ledger ?? null, funderLow: lastFunder?.low ?? null })
}

for (;;) {
  try {
    await tick()
    backoff.passed()
  } catch (error) {
    backoff.failed(error)
    health.fail(safeError(error))
    log('tick_error', { error: safeError(error) })
  }
  if (config.once) break
  await new Promise((r) => setTimeout(r, Math.max(sim.tickMs, backoff.waitMs())))
}
process.exit(0)
