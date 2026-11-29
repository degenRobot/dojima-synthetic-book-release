// Keeper lane for the synthetic queue book on RISE testnet (idea 2).
//
//   RISEX_NETWORK=testnet KEEPER_CHAIN_ID=11155931 KEEPER_BOOK=0xb070893EC0a416AC72ddD77D226f9513B327B1f1 \
//   npx vite-node book-main.ts
//
// Observe mode by default: it reports the queue, the resting order, trader margin health and the transactions it
// would send (`tendOrder()`, `liquidate(trader)`), and sends nothing. See README "Synthetic book lane".
import { getAddress, parseAbi, toEventSelector, type Address } from 'viem'
import { RISEX_TESTNET } from '@dojima/risex'
import { QUEUE_BOOK_START_BLOCK } from '@dojima/book-sdk'
import { STATE_ABIS, readBook, readBookSuite, readBookTraders, type BookState } from '@dojima/book-sdk/state'
import { advanceDiscovery, type Discovery } from '../shared/discovery'
import { Health } from '../shared/health'
import {
  ConfigError,
  Journal,
  RpcBackoff,
  TxSender,
  acquireKeyLock,
  clients,
  exitOnConfigError,
  laneConfig,
  log,
  pollDelay,
  requireTestnet,
  revertName,
  safeError,
  serial,
  setLogContext,
  type LaneConfig,
  type TxRequest,
} from '../shared/runtime'
import { LogStream, WatchList, admissibleAddress } from '../shared/stream'
import { EpisodeRecorder, openEpisodeFile, safely, throttledReport } from './episodes'
import { DEFAULT_LIQUIDATION, DEFAULT_TEND, bookAlerts, closeIsQueued, nextMemo, planLiquidation, planTend, traderHealth, type LiquidationConfig, type RestingMemo, type TendConfig } from './core'

const env = process.env
let config: LaneConfig
let tendConfig: TendConfig
let liquidationConfig: LiquidationConfig
try {
  config = laneConfig(env, {
    journal: './state/book-journal.json',
    // The stream and the once-a-block re-read do the fast work; the poll is discovery and the safety net
    pollMs: 15_000,
    addresses: { KEEPER_BOOK: 'the SyntheticQueueBook proxy (testnet: 0xb070893EC0a416AC72ddD77D226f9513B327B1f1)' },
  })
  tendConfig = tendSettings(env)
  liquidationConfig = liquidationSettings(env)
} catch (error) {
  exitOnConfigError(error)
}

function tendSettings(e: NodeJS.ProcessEnv): TendConfig {
  const problems: string[] = []
  const int = (name: string, fallback: number, min: number, max: number) => {
    const raw = e[name]
    if (raw === undefined || raw === '') return fallback
    const v = Number(raw)
    if (!Number.isSafeInteger(v) || v < min || v > max) problems.push(`${name}="${raw}" must be an integer from ${min} to ${max}`)
    return v
  }
  const cfg = {
    repriceBps: int('KEEPER_TEND_BPS', DEFAULT_TEND.repriceBps, 0, 1000),
    repriceTicks: BigInt(int('KEEPER_TEND_TICKS', Number(DEFAULT_TEND.repriceTicks), 0, 1_000_000)),
    minIntervalMs: int('KEEPER_TEND_MIN_INTERVAL_MS', DEFAULT_TEND.minIntervalMs, 0, 600_000),
  }
  if (cfg.repriceBps === 0 && cfg.repriceTicks === 0n) problems.push('KEEPER_TEND_BPS and KEEPER_TEND_TICKS cannot both be 0: the keeper would re-price on every tick')
  if (problems.length) throw new ConfigError(problems)
  return cfg
}

function liquidationSettings(e: NodeJS.ProcessEnv): LiquidationConfig {
  const problems: string[] = []
  const route = e.KEEPER_LIQUIDATION_ROUTE || DEFAULT_LIQUIDATION.route
  if (route !== 'market' && route !== 'queue') problems.push(`KEEPER_LIQUIDATION_ROUTE="${route}" must be market or queue`)
  const int = (name: string, fallback: number, min: number, max: number) => {
    const raw = e[name]
    if (raw === undefined || raw === '') return fallback
    const v = Number(raw)
    if (!Number.isSafeInteger(v) || v < min || v > max) problems.push(`${name}="${raw}" must be an integer from ${min} to ${max}`)
    return v
  }
  const cfg = {
    route: route as LiquidationConfig['route'],
    queueTimeoutMs: int('KEEPER_LIQUIDATION_QUEUE_TIMEOUT_MS', DEFAULT_LIQUIDATION.queueTimeoutMs, 0, 3_600_000),
    queueFloorBps: int('KEEPER_LIQUIDATION_QUEUE_FLOOR_BPS', DEFAULT_LIQUIDATION.queueFloorBps, 0, 10_000),
  }
  if (problems.length) throw new ConfigError(problems)
  return cfg
}

// One process per book; a second book's lane names itself so logs, the key lock and health tell them apart
const lane = env.KEEPER_LANE ?? 'book'
setLogContext({ lane, mode: config.execute ? 'execute' : 'observe' })
const bookAddress = config.addresses.KEEPER_BOOK
// Events before the upgrade to the queue design belong to the first contract
const fromBlock = BigInt(env.KEEPER_FROM_BLOCK ?? QUEUE_BOOK_START_BLOCK.toString())
const headEvery = Number(env.KEEPER_HEAD_EVERY ?? '1')

const { publicClient, wallet } = clients(config)
await requireTestnet(publicClient)
const suite = await readBookSuite(publicClient, bookAddress)
const actor = config.actor

if (env.KEEPER_CHECK_CONFIG === 'YES') {
  log('config_ok', { book: suite.book, marketId: suite.marketId, owner: suite.owner, rpcUrls: config.rpcUrls.length, stream: config.ws ? new URL(config.ws).host : null, execute: config.execute, actor, tend: tendConfig })
  process.exit(0)
}
try {
  if (config.signer) acquireKeyLock(config.signer.address, lane)
} catch (error) {
  exitOnConfigError(error)
}
const backoff = new RpcBackoff(log)
const FILLED = 'event Filled(address indexed trader, int256 sizeDelta, uint256 price, int256 newSize, int256 realizedPnl, uint256 fee, uint8 source)'
const MISMATCH = 'event VenueMismatch(int256 expected, int256 actual)'
const FILLED_TOPIC = toEventSelector(FILLED)
const MISMATCH_TOPIC = toEventSelector(MISMATCH)
const health = new Health({ lane, mode: config.execute ? 'execute' : 'observe', maxPassAgeMs: 3 * config.pollMs + 30_000 })
if (config.healthPort !== null) {
  const server = await health.serve(config.healthPort, config.healthHost)
  log('health_listening', { host: config.healthHost, port: (server.address() as { port: number }).port })
}

type State = { discovery?: Discovery; roleStatus?: string }
let journal: Journal<State>
try {
  journal = new Journal<State>(config.journalPath, `book:${RISEX_TESTNET.chainId}:${bookAddress.toLowerCase()}:${actor.toLowerCase()}`, {})
} catch (error) {
  exitOnConfigError(error)
}
/**
 * What the lane saw of each liquidation, in its own file scoped by chain and book (not by signer, so an
 * observe-mode run and an execute-mode run of the same book share it). The API reads it beside the journals.
 * Telemetry only: every call goes through `safely`, so a failed write or a bug there is logged as `episodes_error`
 * and the lane carries on exactly as without it; a corrupt file is moved aside at start.
 */
const EIP1967_IMPLEMENTATION = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
const implementation = await publicClient
  .getStorageAt({ address: suite.book, slot: EIP1967_IMPLEMENTATION })
  .then((v) => (v && BigInt(v) !== 0n ? getAddress(`0x${v.slice(-40)}`) : null))
  .catch(() => null)
const episodeLog = throttledReport(log)
const episodesFile = openEpisodeFile(env.KEEPER_EPISODES || config.journalPath.replace(/(\.json)?$/, '-episodes.json'), `book-episodes:${RISEX_TESTNET.chainId}:${bookAddress.toLowerCase()}`, episodeLog)
const episodes = new EpisodeRecorder(
  episodesFile.state,
  { chainId: RISEX_TESTNET.chainId, book: suite.book, lane, route: liquidationConfig.route, settings: { ...liquidationConfig }, implementation },
  episodesFile.save,
  episodeLog,
)
const telemetry = (what: string, fn: () => void) => safely(episodeLog, what, fn)
// The sender reports each liquidation's hash, nonce and receipt in its own log events; the recorder keeps them
const senderLog: typeof log = (event, data, level) => {
  telemetry('txEvent', () => episodes.txEvent(event, data as Record<string, unknown> | undefined))
  log(event, data, level)
}
/**
 * The decision reads run at the latest block, unpinned as before, so the pass's head is only the lowest block they
 * can have seen. For a leg that just opened, the recorder reads that trader once more pinned to the head: below
 * maintenance there makes the head the exact upper end of the bound. Its own read, after the pass, never awaited.
 */
function confirmNewLegs() {
  const fresh = safely(episodeLog, 'takeNew', () => episodes.takeNew()) ?? []
  for (const { trader, block } of fresh)
    void readBookTraders(publicClient, suite, [trader], block)
      .then(([row]) => telemetry('confirm', () => episodes.confirm(trader, block, row)))
      .catch((error) => episodeLog('episodes_error', { what: 'confirm read', error: safeError(error) }, 'warn'))
}
const sender = new TxSender(publicClient, wallet as any, config.signer, actor, journal as Journal<unknown>, senderLog)

log('book_config', {
  network: RISEX_TESTNET.name,
  chainId: RISEX_TESTNET.chainId,
  book: suite.book,
  marketId: suite.marketId,
  owner: suite.owner,
  minOrderSize: suite.minOrderSize,
  execute: config.execute,
  actor,
  tend: tendConfig,
  liquidation: liquidationConfig,
  stream: config.ws ? new URL(config.ws).host : null,
})

/**
 * `tendOrder()` and `liquidate()` cancel and place RISEx orders inside the call, and matching costs more gas when it
 * walks more price levels than at estimate time. On 13 Nov 2026 a live trade carrying a RISEx order ran out of gas at
 * the estimate plus 20% (793,448 of 826,609); the floor leaves room for a thinner book.
 */
const VENUE_ORDER_GAS_FLOOR = 1_500_000n
/** When this keeper queued each trader's liquidation (queue route). In memory only: a restart queues again. */
const queuedLiquidations: Record<string, number> = {}

async function tx(key: string, description: string, request: TxRequest) {
  try {
    return { outcome: await sender.send(key, description, request, VENUE_ORDER_GAS_FLOOR), revert: null }
  } catch (error) {
    const revert = revertName(error)
    log(revert ? 'action_refused' : 'action_failed', { key, description, revert, error: revert ? undefined : safeError(error) })
    return { outcome: 'failed' as const, revert }
  }
}

async function discover(head: bigint) {
  try {
    const result = await advanceDiscovery(
      journal.state.discovery,
      fromBlock,
      head,
      250_000n,
      5000n, // the testnet RPC refuses wider eth_getLogs spans
      async (number) => (await publicClient.getBlock({ blockNumber: number })).hash!,
      async (start, end) => {
        // Only a fill creates a position, so only `Filled` names someone worth watching. A margin deposit or a
        // queued order does not: `depositMargin(1)` costs a millionth of a dollar and would let anyone pad the list.
        // `VenueMismatch` rides along so a mismatch the stream missed is still reported.
        const logs = await publicClient.getLogs({ address: suite.book, events: parseAbi([FILLED, MISMATCH]), fromBlock: start, toBlock: end })
        for (const l of logs) if (l.eventName === 'VenueMismatch') reportMismatch(l.args as any, l.blockNumber, l.transactionHash)
        return logs.flatMap((l) => (l.eventName === 'Filled' && l.args.trader ? [getAddress(l.args.trader)] : []))
      },
    )
    journal.state.discovery = result.discovery
    journal.save()
    return { through: result.discovery.through, complete: !result.lagging && result.discovery.through !== null && BigInt(result.discovery.through) >= head }
  } catch (error) {
    log('discovery_degraded', { reason: safeError(error) })
    return { through: journal.state.discovery?.through ?? null, complete: false }
  }
}

const mismatches = new Set<string>()
function reportMismatch(args: { expected?: bigint; actual?: bigint }, block: bigint | null, tx: string | null) {
  const id = `${tx}:${args.expected}:${args.actual}`
  if (mismatches.has(id)) return
  mismatches.add(id)
  // Reported, never acted on: RISEx moved the book's account itself (a liquidation or deleverage), and the difference
  // stays with the pool
  log('book_venue_mismatch', { expected: args.expected, actual: args.actual, block, tx }, 'warn')
}

/** True while the book has something that moves with the price: a position, or a queue (with or without an order). */
let watching = false
/**
 * Traders to read on the next pass. A trader enters from a `Filled` event (the stream, or discovery on a poll) and
 * leaves when a read finds them flat, so the per-pass cost follows open positions, not everyone who ever traded.
 * Every SWEEP_EVERY polls all discovered traders are read once more, in case an event was missed.
 */
const active = new WatchList<Address>(config.maxWatched, (trader) =>
  log('watch_list_capped', { trader, cap: config.maxWatched, action: 'trader not tracked until others close; raise KEEPER_MAX_WATCHED if these are real positions' }),
)
const SWEEP_EVERY = 20
let polls = 0
let seenDiscovered = 0
const admit = (trader: Address) => active.add(trader)
let memo: RestingMemo = null
let lastTendAt: number | null = null
let lastPlanKey = ''

function queueLog(book: BookState) {
  return { side: book.queue.side, waiting: book.queue.waiting, unsettled: book.queue.unsettled, restingPrice: book.queue.restingPrice, openOrders: book.openOrders }
}

async function pass(trigger: 'poll' | 'stream' | 'head', receivedAt?: number) {
  // The chain ID is checked on every poll and again by the sender before anything is signed
  if (trigger === 'poll') await requireTestnet(publicClient)
  const headBlock = await publicClient.getBlock()
  const head = headBlock.number
  const discovery = trigger === 'poll' ? await discover(head) : { through: journal.state.discovery?.through ?? null, complete: undefined }
  const discovered = (journal.state.discovery?.accounts ?? []).map((a) => getAddress(a))
  if (trigger === 'poll') {
    // Newly discovered traders, and on a sweep everyone, newest first so a padded history cannot crowd out today
    const sweep = polls++ % SWEEP_EVERY === 0
    for (const t of sweep ? [...discovered].reverse() : discovered.slice(seenDiscovered)) admit(t)
    seenDiscovered = discovered.length
  }
  const traders = active.values()
  const [book, rows] = await Promise.all([readBook(publicClient, suite), readBookTraders(publicClient, suite, traders)])
  const role = book.orderRole
  if (role && journal.state.roleStatus !== role.status) {
    log('order_role_changed', { from: journal.state.roleStatus ?? null, to: role.status, reason: role.reason })
    journal.state.roleStatus = role.status
    journal.save()
  }
  for (const row of rows) if (row.size === 0n) active.delete(row.trader)
  const traderRows = traderHealth(rows, book, suite, actor)
  telemetry('observe', () => episodes.observe(rows, { block: head, t: Number(headBlock.timestamp), mark: book.mark, maintenanceBps: book.params.maintenanceBps }))
  memo = nextMemo(memo, book)
  const now = Date.now()
  const tend = planTend(book, suite, role, tendConfig, memo, now, lastTendAt, headBlock.timestamp)
  watching = book.longOI !== 0n || book.shortOI !== 0n || book.queue.side !== 0
  const alerts = bookAlerts(book, traderRows, suite)
  // A per-block read with nothing new would print the same line every second: log it on a poll, on an event, or
  // when the decision changes
  const planKey = `${tend.kind}:${'why' in tend ? tend.why : ''}:${book.queue.restingPrice}:${book.queue.waiting}:${traderRows.map((t) => t.action).join(',')}:${alerts.length}`
  if (trigger !== 'head' || planKey !== lastPlanKey || tend.kind === 'tend')
    log('book_state', {
      trigger,
      block: head,
      detectMs: receivedAt !== undefined ? Date.now() - receivedAt : undefined,
      mark: book.mark,
      mid: book.mid,
      bid: book.bid,
      ask: book.ask,
      queue: queueLog(book),
      netSize: book.netSize,
      longOI: book.longOI,
      shortOI: book.shortOI,
      venueSize: book.venueSize,
      mirrorGap: book.mirrorGap,
      orderRole: role ? { status: role.status, ready: role.ready, reason: role.reason } : null,
      poolValue: book.poolValue,
      tradersPnl: book.tradersPnl,
      totalCollateral: book.totalCollateral,
      venueEquity: book.venueEquity,
      venueMaintenance: book.venueMaintenance,
      tend,
      traders: traderRows.map((t) => ({ trader: t.trader, size: t.size, notional: t.notional, equity: t.equity, marginBps: t.marginBps, maintenanceBps: book.params.maintenanceBps, waiting: t.waiting, filled: t.filled, action: t.action })),
      alerts,
      discoveryThrough: discovery.through,
      discoveryComplete: discovery.complete,
      execute: config.execute,
    })
  lastPlanKey = planKey
  health.pass(head, Number(headBlock.timestamp), {
    orderRole: role?.status ?? null,
    tend: tend.kind,
    queueSide: book.queue.side,
    openTraders: traderRows.length,
    pendingTransactions: Object.keys(journal.pending).length,
    stream: stream ? { configured: true, connected: stream.connected, reconnects: stream.stats.reconnects } : { configured: false },
  })
  // Each liquidation has its own key and so does the tend: one stuck transaction holds back only itself
  for (const key of Object.keys(journal.pending)) await sender.busy(key)
  // Liquidations first: each one re-places the resting order itself, so a tend after it may no longer be due
  let liquidated = false
  // `unfillable` is a prediction; the simulation decides, and a NothingFilled revert is reported, not retried
  const due = traderRows.filter((t) => t.action === 'liquidate' || t.action === 'unfillable')
  // forget liquidations that are over: the trader is flat, healthy again, or their queued close is gone
  for (const trader of Object.keys(queuedLiquidations)) if (!due.some((t) => t.trader.toLowerCase() === trader && closeIsQueued(t))) delete queuedLiquidations[trader]
  for (const t of due) {
    const id = t.trader.toLowerCase()
    const key = `liquidate:${id}`
    if (journal.pending[key]) continue
    const plan = planLiquidation(t, book.params.maintenanceBps, liquidationConfig, queuedLiquidations[id], now)
    if (plan.kind === 'wait') {
      // A wait is a queued close (`liquidateToQueue`), not a market liquidation
      telemetry('attempt', () => episodes.attempt(t.trader, { fn: plan.fn, block: head, outcome: 'waiting', reason: plan.reason }))
      log('book_liquidation_waiting', { trader: t.trader, size: t.size, equity: t.equity, marginBps: t.marginBps, reason: plan.reason, waitedMs: now - plan.queuedAt })
      continue
    }
    const { outcome, revert } = await tx(key, `${plan.fn} ${t.trader}`, { address: suite.book, abi: STATE_ABIS.book, functionName: plan.fn, args: [t.trader] })
    telemetry('attempt', () => episodes.attempt(t.trader, { fn: plan.fn, block: head, outcome: revert ? 'refused' : outcome, revert, reason: plan.reason }))
    if (revert === 'OrderPending') {
      // the contract says the trader's close is already first in the queue (queued before a restart): start the clock
      queuedLiquidations[id] = now
      continue
    }
    if (revert === 'NothingFilled') {
      log('book_liquidation_blocked', { trader: t.trader, size: t.size, equity: t.equity, predicted: t.action === 'unfillable', reason: 'liquidate reverts NothingFilled: under RISEx minimum, nobody waits on the other side, and the sale would not just reduce the book RISEx position' }, 'warn')
      continue
    }
    liquidated ||= outcome === 'confirmed'
    if (plan.fn === 'liquidateToQueue' && outcome === 'confirmed') queuedLiquidations[id] = now
    // The reward is credited to the keeper's own margin balance in the book; withdrawMargin pays it out
    log('book_liquidation', { trader: t.trader, size: t.size, equity: t.equity, marginBps: t.marginBps, route: plan.fn === 'liquidate' ? 'market' : 'queue', reason: plan.reason, outcome })
  }
  // After the liquidations, never before them: the recorder's own pinned read of each leg that opened this pass
  confirmNewLegs()
  if (liquidated) {
    if (!config.once) wake('head')
    return
  }
  if (tend.kind === 'tend' && !journal.pending.tend) {
    lastTendAt = now
    const { outcome } = await tx('tend', `tendOrder (${tend.why})`, { address: suite.book, abi: STATE_ABIS.book, functionName: 'tendOrder', args: [] })
    log('book_tend', { why: tend.why, reason: tend.reason, before: queueLog(book), mark: book.mark, mid: book.mid, outcome })
    if (outcome === 'confirmed') {
      const after = await readBook(publicClient, suite)
      memo = nextMemo(null, after)
      log('book_tend_result', { queue: queueLog(after), mid: after.mid, netSize: after.netSize, venueSize: after.venueSize, mirrorGap: after.mirrorGap })
    }
  } else if (tend.kind === 'report') log('book_tend_blocked', { why: tend.why, reason: tend.reason, blockedBy: tend.blockedBy }, 'warn')
  else if (tend.kind === 'wait' && !config.once) setTimeout(() => wake('head'), tend.waitMs + 50).unref()
}

const exclusive = serial()
let queued = false
function wake(kind: 'stream' | 'head', receivedAt?: number) {
  if (queued) return
  queued = true
  void exclusive(async () => {
    queued = false
    try {
      await pass(kind, receivedAt)
    } catch (error) {
      backoff.failed(error)
      log('tick_error', { trigger: kind, error: safeError(error) })
    }
  })
}

// Every book event wakes one pass. RISEx fills the resting order in its own transactions, which emit nothing on the
// book, and the mid and mark move without any event, so while a position or a queue exists the book is read once a
// block: one multicall that has the queue, the fill, best bid and ask and the mark.
const stream = config.ws
  ? new LogStream({
      url: config.ws,
      filters: () => [{ id: 'book', address: suite.book }],
      onLog: (frame) => {
        // Only the book's own Filled event names a trader to watch (see `discover`)
        const trader = admissibleAddress(frame, suite.book, FILLED_TOPIC)
        if (trader) admit(trader)
        if (frame.address.toLowerCase() === suite.book.toLowerCase() && frame.topics[0]?.toLowerCase() === MISMATCH_TOPIC.toLowerCase())
          log('book_venue_mismatch', { source: 'stream', tx: frame.transactionHash, block: frame.block }, 'warn')
        wake('stream', frame.receivedAt)
      },
      onHead: (block) => {
        if (watching && headEvery >= 1 && block % headEvery === 0 && !backoff.active) wake('head')
      },
      onReconnect: () => exclusive(() => pass('poll')),
      log,
    })
  : null

if (!config.once) stream?.start()
// While the configured stream is down its triggers are gone, so the poll takes over at the fallback interval
let degraded = false
for (;;) {
  try {
    await exclusive(() => pass('poll'))
    backoff.passed()
  } catch (error) {
    backoff.failed(error)
    health.fail(safeError(error))
    log('tick_error', { error: safeError(error) })
  }
  if (config.once) break
  const next = pollDelay(stream, config.pollMs, config.fallbackPollMs)
  next.ms = Math.max(next.ms, backoff.waitMs())
  if (next.degraded !== degraded) {
    degraded = next.degraded
    log(degraded ? 'stream_fallback_polling' : 'stream_restored', { pollMs: next.ms })
  }
  await new Promise((r) => setTimeout(r, next.ms))
}
stream?.stop()
