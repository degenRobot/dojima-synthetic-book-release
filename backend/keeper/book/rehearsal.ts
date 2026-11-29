// Disposable rehearsal of the synthetic queue book's keeper lane against a local Anvil fork of RISE testnet. Nothing
// here reaches the live chain: every write goes to the loopback fork, impersonating accounts on it.
//
//   anvil --host 127.0.0.1 --port 18603 --fork-url https://testnet.riselabs.xyz --auto-impersonate
//   FORK_RPC=http://127.0.0.1:18603 npx vite-node book-rehearsal.ts
//
// The fork's oracle is live testnet's and cannot be moved, so prices move the way they move on RISEx: through orders.
// A stand-in RISEx trader ("venue", an Anvil dev key given order role 14 the way the contract fork tests do) fills the
// book's resting order and moves the best bid.
//
// A. A trader opens 0.2 ETH long: it queues and the book rests a buy at the mid. Observe mode: nothing to do.
// B. The venue sells 0.1 ETH into the resting buy (a partial fill, in RISEx's own transaction). Observe mode reports
//    the unsettled fill and simulates `tendOrder()`; execute mode sends it, and the trader holds 0.1 ETH.
// C. The venue posts a higher bid, moving the mid away from the resting order: execute mode re-prices it, and a
//    second run sends nothing (the order is current again).
// R. Crash recovery: a signed `tendOrder()` is left in the journal as if the process died between the journal write
//    and the send. The next start resends those exact bytes, the one after settles them, the nonce moves by one.
// D. The venue fills the rest; the keeper settles it. The owner raises maintenance over the trader's margin (the mark
//    cannot move on the fork): the keeper liquidates on RISEx and is credited the reward; the book is flat again.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWalletClient, encodeFunctionData, http, keccak256 } from 'viem'
import { STATE_ABIS, readBook, readBookSuite, readBookTraders } from '@dojima/book-sdk/state'
import { TESTNET, check, devKey, fork, runLane } from '../shared/fork-kit'

const rpcUrl = process.env.FORK_RPC ?? 'http://127.0.0.1:18603'
const bookAddress = (process.env.KEEPER_BOOK ?? '0xb070893EC0a416AC72ddD77D226f9513B327B1f1') as `0x${string}`
const f = await fork(rpcUrl)
const suite = await readBookSuite(f.client as any, bookAddress)
const keeper = devKey(6)
const trader = devKey(7).account.address
const venue = devKey(9).account.address
const WAD = 10n ** 18n
const TENTH = WAD / 10n
const bookAbi = [
  'function depositMargin(uint256 amount)',
  'function open(bool long, uint256 size)',
  'function setParams((uint256 maxLongOI,uint256 maxShortOI,uint16 maxLeverage,uint16 maintenanceBps,uint16 winFeeBps,uint16 liquidationRewardBps,uint16 maxMidMarkBps,uint16 marketSlippageBps,uint16 poolCoverBps,bool opensPaused) p)',
] as const
const erc20 = ['function approve(address,uint256) returns (bool)'] as const
const perpsPlace = [
  'function placeOrder((uint16 marketId,uint32 sizeSteps,uint24 priceTicks,uint16 ttlUnits,uint8 side,uint8 stpMode,uint8 orderType,bool postOnly,bool reduceOnly,uint8 timeInForce,uint8 headerVersion,uint16 builderId) p) returns (uint56)',
] as const
const collateral = ['function deposit(address account,address token,uint256 amount)'] as const
/** A RISEx order from the venue: an immediate sell, or a resting post-only buy */
const venueOrder = (buy: boolean, size: bigint, tick: bigint, rest: boolean) =>
  f.send(venue, suite.perps, perpsPlace, 'placeOrder', [
    {
      marketId: suite.marketId,
      sizeSteps: Number(size / suite.stepSize),
      priceTicks: Number(tick),
      ttlUnits: 0,
      side: buy ? 0 : 1,
      stpMode: 0,
      orderType: 1, // limit
      postOnly: rest,
      reduceOnly: false,
      timeInForce: rest ? 0 : 3, // GoodTillCancelled, ImmediateOrCancel
      headerVersion: 0,
      builderId: 0,
    },
  ])

const work = mkdtempSync(join(tmpdir(), 'book-rehearsal-'))
const head = await f.client.getBlockNumber()
const state = () => readBook(f.client as any, suite)
const traderRow = async () => (await readBookTraders(f.client as any, suite, [trader]))[0]
const start = await state()
check(start.queue.side === 0 && start.netSize === 0n, 'the live book is flat with an empty queue at the fork block')
check(start.orderRole?.ready, 'the live book holds RISEx order role 14')
check(start.bid !== null && start.ask !== null, 'RISEx has a two-sided book at the fork block')

// The tolerance sits between what our own order does to the mid (a quarter of the spread) and the move in C (three
// quarters of it), in ticks, since the fork's mark never moves
const spreadTicks = (start.ask! - start.bid!) / suite.stepPrice
check(spreadTicks >= 16n, `the spread is wide enough to move inside (${spreadTicks} ticks)`)
const tolTicks = (spreadTicks * 5n) / 16n
const laneEnv = { RISE_RPC_URL: rpcUrl, KEEPER_BOOK: bookAddress, KEEPER_FROM_BLOCK: String(head), KEEPER_SHREDS_WS: 'off', KEEPER_TEND_BPS: '0', KEEPER_TEND_TICKS: String(tolTicks) }
const observe = (phase: string) => runLane('book/main.ts', phase, { ...laneEnv, KEEPER_JOURNAL: join(work, 'observe.json') })
const execute = (phase: string) =>
  runLane('book/main.ts', phase, { ...laneEnv, KEEPER_JOURNAL: join(work, 'execute.json'), KEEPER_EXECUTE: 'YES', KEEPER_TESTNET_PRIVATE_KEY: keeper.privateKey })
const event = (lines: any[], name: string) => lines.filter((l) => l.event === name)
const tendOf = (lines: any[]) => event(lines, 'book_state').at(-1)?.tend
const report: Record<string, unknown> = { forkBlock: head.toString(), book: bookAddress, spreadTicks: spreadTicks.toString(), toleranceTicks: tolTicks.toString() }

await f.fundGas(keeper.account.address)
// 25 USDC carries 0.2 ETH at 20x (19.4 at a mark near 1,940)
const margin = 25_000_000n
await f.fundUsdc(trader, margin)
await f.send(trader, TESTNET.usdc, erc20, 'approve', [bookAddress, margin])
await f.send(trader, bookAddress, bookAbi, 'depositMargin', [margin])
await f.setOrderRole(venue, true)
await f.fundUsdc(venue, 50_000_000_000n)
await f.send(venue, TESTNET.usdc, erc20, 'approve', [TESTNET.collateral, 50_000_000_000n])
await f.send(venue, TESTNET.collateral, collateral, 'deposit', [venue, TESTNET.usdc, 50_000_000_000n])

// --- A. Queue and resting order
await f.send(trader, bookAddress, bookAbi, 'open', [true, 2n * TENTH])
const a0 = await state()
check(a0.queue.side === 1 && a0.queue.waiting === 2n * TENTH && a0.openOrders === 1n, 'A: the long waits behind one resting buy')
const a = await observe('A-observe-queued')
check(tendOf(a)?.kind === 'none', 'A: a current order needs nothing')
report.A = { restingPrice: a0.queue.restingPrice.toString(), bid: a0.bid!.toString(), ask: a0.ask!.toString(), tend: tendOf(a) }

// --- B. RISEx fills half of it; the keeper settles
await venueOrder(false, TENTH, a0.queue.restingPrice / suite.stepPrice, false)
const b0 = await state()
check(b0.queue.unsettled === TENTH && b0.queue.waiting === TENTH, 'B: the view shows 0.1 ETH filled and unsettled')
check((await traderRow()).filled === TENTH, 'B: orderOf reports the trader filled before anyone transacts')
const bObs = await observe('B-observe-unsettled')
check(tendOf(bObs)?.kind === 'tend' && tendOf(bObs)?.why === 'settle', 'B: observe names the settlement')
check(event(bObs, 'would_transact').some((l) => /^tendOrder/.test(l.description)), 'B: observe simulates tendOrder and sends nothing')
check((await state()).queue.unsettled === TENTH, 'B: observe changed nothing')
const b = await execute('B-execute-settle')
check(event(b, 'tx_confirmed').some((l) => /^tendOrder \(settle\)/.test(l.description)), 'B: tendOrder confirmed')
const b1 = await state()
const bRow = await traderRow()
check(bRow.size === TENTH && bRow.entryPrice === a0.queue.restingPrice, 'B: the trader holds 0.1 ETH at the resting price')
check(b1.queue.unsettled === 0n && b1.queue.waiting === TENTH && b1.openOrders === 1n, 'B: 0.1 ETH still waits behind a re-placed order')
check(b1.netSize === b1.venueSize && b1.mirrorGap === 0n, 'B: traders net equals the RISEx position')
report.B = { tend: event(b, 'book_tend')[0], position: { size: bRow.size.toString(), entry: bRow.entryPrice.toString() }, venueSize: b1.venueSize!.toString() }

// --- C. The mid moves; the keeper re-prices
const c0 = await state()
const restTick = c0.queue.restingPrice / suite.stepPrice
const askTick = c0.ask! / suite.stepPrice
check(askTick - restTick >= 4n, 'C: room between the resting buy and the ask')
await venueOrder(true, TENTH, restTick + (askTick - restTick) / 2n, true)
const cObs = await observe('C-observe-mid-moved')
check(tendOf(cObs)?.kind === 'tend' && tendOf(cObs)?.why === 'mid-moved', 'C: observe sees the mid move away from the order')
const c = await execute('C-execute-reprice')
check(event(c, 'tx_confirmed').some((l) => /^tendOrder \(mid-moved\)/.test(l.description)), 'C: re-priced')
const c1 = await state()
check(c1.queue.restingPrice > c0.queue.restingPrice && c1.openOrders === 1n && c1.queue.waiting === TENTH, 'C: the resting buy moved up with the market')
const cAgain = await execute('C-execute-again')
check(tendOf(cAgain)?.kind === 'none' && event(cAgain, 'tx_confirmed').length === 0, 'C: a current order is left alone (no spam)')
report.C = { before: c0.queue.restingPrice.toString(), after: c1.queue.restingPrice.toString(), tend: event(c, 'book_tend')[0]?.reason, again: tendOf(cAgain) }

// --- R. Crash recovery from the journal
{
  const journalPath = join(work, 'execute.json')
  const keeperWallet = createWalletClient({ account: keeper.account, chain: f.chain, transport: http(rpcUrl) })
  const nonce = await f.client.getTransactionCount({ address: keeper.account.address })
  const prepared = await keeperWallet.prepareTransactionRequest({ to: bookAddress, data: encodeFunctionData({ abi: STATE_ABIS.book, functionName: 'tendOrder' }), nonce, gas: 1_500_000n })
  const raw = await keeperWallet.signTransaction(prepared)
  const hash = keccak256(raw)
  const journal = JSON.parse(readFileSync(journalPath, 'utf8'))
  journal.pending.tend = { raw, hash, nonce, description: 'tendOrder (settle)', createdAt: Math.floor(Date.now() / 1000) }
  writeFileSync(journalPath, JSON.stringify(journal), { mode: 0o600 })
  check((await f.client.getTransaction({ hash }).catch(() => null)) === null, 'R: the node has never seen the journaled transaction')
  const r1 = await execute('R-restart-with-pending')
  check(event(r1, 'tx_pending')[0]?.hash === hash, 'R: the restart resends the journaled bytes')
  check(event(r1, 'tx_confirmed').length === 0 && !r1.some((l) => l.event === 'would_transact'), 'R: nothing new is signed while one is in flight')
  const r2 = await execute('R-restart-settles')
  check(event(r2, 'tx_confirmed')[0]?.hash === hash, 'R: the next start settles it from its receipt')
  check((await f.client.getTransactionCount({ address: keeper.account.address })) === nonce + 1, 'R: the nonce moved by exactly one')
  check(Object.keys(JSON.parse(readFileSync(journalPath, 'utf8')).pending).length === 0, 'R: the journal is clear')
  report.R = { journaledHash: hash, nonce, firstStart: 'tx_pending (resent byte for byte)', secondStart: 'tx_confirmed' }
}

// --- D. The rest fills; then a liquidation
const d0 = await state()
await venueOrder(false, TENTH, d0.queue.restingPrice / suite.stepPrice, false)
const dSettle = await execute('D-execute-settle-rest')
check(event(dSettle, 'tx_confirmed').some((l) => /^tendOrder \(settle\)/.test(l.description)), 'D: the second fill is settled')
const d1 = await state()
check(d1.queue.side === 0 && d1.openOrders === 0n && d1.netSize === 2n * TENTH && d1.venueSize === 2n * TENTH, 'D: queue empty, trader long 0.2 ETH, mirrored on RISEx')
check(tendOf(await observe('D-observe-empty'))?.kind === 'none', 'D: an empty queue needs no tend')
// Maintenance 9% of about 388 USD is about 35, over the trader's 25: liquidatable at the same mark
await f.send(suite.owner!, bookAddress, bookAbi, 'setParams', [{ ...d1.params, maxLeverage: 10, maintenanceBps: 900 }])
const dObs = await observe('D-observe-liquidatable')
const row = event(dObs, 'book_state')[0].traders.find((t: any) => t.trader.toLowerCase() === trader.toLowerCase())
check(row?.action === 'liquidate', 'D: observe mode names the liquidation')
check(event(dObs, 'would_transact').some((l) => /^liquidate/.test(l.description)), 'D: observe simulates it and sends nothing')
const d = await execute('D-execute-liquidate')
check(event(d, 'tx_confirmed').some((l) => /^liquidate/.test(l.description)), 'D: liquidation confirmed')
const [after, keeperRow] = await readBookTraders(f.client as any, suite, [trader, keeper.account.address])
check(after.size === 0n, 'D: the trader is closed out')
check(keeperRow.collateral > 0n, 'D: the keeper is credited the liquidation reward')
const end = await state()
check(end.netSize === 0n && end.venueSize === 0n && end.mirrorGap === 0n, 'D: the book is flat on both sides')
report.D = {
  traderBefore: { equity: row.equity, marginBps: row.marginBps, maintenanceBps: row.maintenanceBps },
  liquidation: event(d, 'book_liquidation')[0],
  keeperReward: keeperRow.collateral.toString(),
  poolValueStart: start.poolValue?.toString(),
  poolValueEnd: end.poolValue?.toString(),
}
console.log(JSON.stringify(report, null, 2))
console.log('book rehearsal PASS')
