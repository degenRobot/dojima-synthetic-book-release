// Disposable rehearsal of the simulated-traders lane in execute mode against a local Anvil fork of RISE testnet.
// Nothing here reaches the live chain: the funder is an Anvil dev key funded on the fork, and every write goes to
// the loopback fork.
//
//   anvil --host 127.0.0.1 --port 18604 --fork-url https://testnet.riselabs.xyz --auto-impersonate
//   FORK_RPC=http://127.0.0.1:18604 npx vite-node sim/rehearsal.ts
//
// A. First run on both books: the lane creates its wallets, the funder sends each one gas and USDC, and wallets open
//    on ETH and on BTC (margin approved and deposited first, half the wallet's USDC per book). Opposite sides match
//    each other in the queue.
// B. The owner raises maintenance so the open positions are under it; someone else liquidates them; maintenance is
//    put back. The next run counts the liquidations and tops the liquidated wallets back up (low-water mark raised).
// C. With holds of zero, the runs so far have closed through the queue; the next ones close at market.
// L. Limits: a run with a daily USDC budget already spent sends no USDC.
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEther } from 'viem'
import { readBook, readBookSuite, readBookTraders } from '@dojima/book-sdk/state'
import { check, devKey, fork, runLane } from '../shared/fork-kit'

const rpcUrl = process.env.FORK_RPC ?? 'http://127.0.0.1:18604'
const bookAddress = (process.env.SIM_BOOK_ETH ?? '0xb070893EC0a416AC72ddD77D226f9513B327B1f1') as `0x${string}`
const btcAddress = (process.env.SIM_BOOK_BTC ?? '0x4CebD759CE967967Ca922eA63B6FB96d8fa4B8fb') as `0x${string}`
const f = await fork(rpcUrl)
const suite = await readBookSuite(f.client as any, bookAddress)
const btcSuite = await readBookSuite(f.client as any, btcAddress)
const funder = devKey(5)
const liquidator = devKey(8).account.address
const USDC = 10n ** 6n
await f.fundGas(funder.account.address)
await f.fundUsdc(funder.account.address, 5_000n * USDC)

const work = mkdtempSync(join(tmpdir(), 'sim-rehearsal-'))
const files = { SIM_WALLETS_FILE: join(work, 'wallets.json'), SIM_SUMMARY_FILE: join(work, 'summary.json'), KEEPER_JOURNAL: join(work, 'journal.json'), KEEPER_KEY_LOCK_DIR: join(work, 'keys') }
const base = {
  ...files,
  RISE_RPC_URL: rpcUrl,
  KEEPER_EXECUTE: 'YES',
  KEEPER_TESTNET_PRIVATE_KEY: funder.privateKey,
  SIM_WALLETS: '4',
  SIM_MARKETS: 'ETH,BTC',
  SIM_SEED: '11',
  SIM_OPEN_CHANCE: '1',
  SIM_HIGH_LEVERAGE_CHANCE: '0',
  SIM_ROUND_MIN_MS: '1000',
  SIM_ROUND_MAX_MS: '1000',
  SIM_HOLD_MIN_MS: '0',
  SIM_HOLD_MAX_MS: '0',
  SIM_CANCEL_AFTER_MS: '0',
  // Anvil's base fee is far above live testnet's (73,170 wei on 15 Nov 2026), so wallets get more gas here
  SIM_WALLET_GAS_ETH: '0.05',
  SIM_LOW_GAS_ETH: '0.01',
  SIM_DAILY_GAS_ETH: '1',
}
const run = (phase: string, extra: Record<string, string> = {}) => runLane('sim/main.ts', phase, { ...base, ...extra })
const summary = () => JSON.parse(readFileSync(files.SIM_SUMMARY_FILE, 'utf8'))
const events = (lines: any[], name: string) => lines.filter((l) => l.event === name)
const pause = () => new Promise((r) => setTimeout(r, 1_100))
const report: Record<string, unknown> = {}
const startBook = await readBook(f.client as any, suite)
check(startBook.orderRole?.ready, 'the live book holds RISEx order role 14 at the fork block')

// --- A. Fund and open. Positions on the fork come only from wallets matching each other (nobody on RISEx fills the
// resting order), so the first run is repeated until two have met.
const a = await run('A-fund-and-open')
let s1 = summary()
for (let i = 0; i < 4 && s1.counts.fills.queue === 0; i++) {
  await pause()
  await run(`A-open-again-${i}`)
  s1 = summary()
}
const wallets: `0x${string}`[] = s1.wallets.map((w: any) => w.address)
check(wallets.length === 4, 'A: four wallets')
check((statSync(files.SIM_WALLETS_FILE).mode & 0o777) === 0o600, 'A: the wallet file is mode 600')
for (const name of [files.SIM_SUMMARY_FILE, files.KEEPER_JOURNAL]) check(!readFileSync(name, 'utf8').includes('privateKey'), `A: no key material in ${name}`)
check(!a.some((l) => JSON.stringify(l).includes(funder.privateKey.slice(2))), 'A: the funder key is never logged')
check(events(a, 'sim_fund').filter((l) => l.outcome === 'confirmed').length === 8, 'A: gas and USDC to each wallet')
check(s1.funding.usdcToday === (800n * USDC).toString(), 'A: 800 USDC handed out today')
check(s1.counts.opens >= 2, `A: wallets opened (${s1.counts.opens})`)
check(s1.funderLow === false && BigInt(s1.funderBalances.usdc) > 0n, 'A: the summary reports the funder as able to cover the wallets')
const rowsA = await readBookTraders(f.client as any, suite, wallets)
const btcA = await readBookTraders(f.client as any, btcSuite, wallets)
check(btcA.some((r) => r.size !== 0n || (r.waiting ?? 0n) !== 0n), 'A: wallets opened on the BTC book too')
check(btcA.every((r) => r.collateral <= 100n * 10n ** 18n + 10n ** 18n), 'A: no wallet put more than half its USDC on BTC')
report.A = { btc: btcA.map((r) => ({ size: r.size.toString(), waiting: r.waiting?.toString(), collateral: r.collateral.toString() })), opens: s1.counts.opens, deposits: s1.counts.deposits, fills: s1.counts.fills, skips: s1.skips, positions: rowsA.map((r) => ({ size: r.size.toString(), waiting: r.waiting?.toString() })) }

// --- B. Liquidations
check(s1.counts.fills.queue > 0, 'A: wallets matched each other in the queue')
const open = rowsA.filter((r) => r.size !== 0n)
check(open.length > 0, 'B: some wallet holds a position (matched in the queue)')
const params = (await readBook(f.client as any, suite)).params
const bookAbi = [
  'function setParams((uint256 maxLongOI,uint256 maxShortOI,uint16 maxLeverage,uint16 maintenanceBps,uint16 winFeeBps,uint16 liquidationRewardBps,uint16 maxMidMarkBps,uint16 marketSlippageBps,uint16 poolCoverBps,bool opensPaused) p)',
  'function liquidate(address trader) returns (uint256)',
] as const
await f.send(suite.owner!, bookAddress, bookAbi, 'setParams', [{ ...params, maxLeverage: 10, maintenanceBps: 900 }])
await f.rpc('anvil_setBalance', [liquidator, `0x${parseEther('1').toString(16)}`])
const liquidated: string[] = []
for (const r of open) {
  try {
    await f.send(liquidator, bookAddress, bookAbi, 'liquidate', [r.trader])
    liquidated.push(r.trader)
  } catch {}
}
await f.send(suite.owner!, bookAddress, bookAbi, 'setParams', [params])
check(liquidated.length > 0, 'B: at least one simulated position liquidated on the fork')
// Funding treats a wallet as busy while it has a position or an order on either book, so only liquidated wallets
// that are flat on BTC too are due a top-up
const btcB = await readBookTraders(f.client as any, btcSuite, liquidated as `0x${string}`[])
const due = liquidated.filter((_, i) => btcB[i].size === 0n && (btcB[i].waiting ?? 0n) === 0n)
await pause()
// A high-leverage wallet risks only a few USDC, so it keeps most of its 200 after a liquidation. The low-water mark is
// raised for this run so the top-up path runs: under it, a flat wallet is brought back to SIM_WALLET_USDC.
const b = await run('B-count-and-top-up', { SIM_LOW_USDC: '199.9' })
const s2 = summary()
check(s2.counts.liquidations === liquidated.length, `B: liquidations counted (${s2.counts.liquidations} of ${liquidated.length})`)
check(events(b, 'sim_liquidated').length === liquidated.length, 'B: each liquidation logged')
const toppedUp = events(b, 'sim_fund').filter((l) => l.token === 'usdc' && l.outcome === 'confirmed').map((l) => l.to.toLowerCase())
check(due.every((t) => toppedUp.includes(t.toLowerCase())), `B: liquidated wallets flat on both books topped back up (${due.length} of ${liquidated.length})`)
check(liquidated.filter((t) => !due.includes(t)).every((t) => !toppedUp.includes(t.toLowerCase())), 'B: a liquidated wallet still on the BTC book is not topped up')
check(BigInt(s2.funding.usdcToday) <= 1_000n * USDC, 'B: within the daily USDC budget')
report.B = { liquidated, due: due.length, toppedUp: toppedUp.length, usdcToday: s2.funding.usdcToday }

// --- C. Closes, at market only, so RISEx's immediate fill is exercised
let s3 = s2
for (let i = 0; i < 4 && s3.counts.closesMarket === 0; i++) {
  await pause()
  await run(`C-close-${i}`, { SIM_MARKET_CLOSE_CHANCE: '1', SIM_QUEUE_CLOSE_CHANCE: '0' })
  s3 = summary()
}
check(s3.counts.closesMarket > 0, 'C: a wallet closed at market')
check(s3.counts.closesQueue > 0 || s2.counts.closesQueue > 0 || s1.counts.closesQueue > 0, 'C: a wallet closed through the queue')
report.C = { counts: s3.counts, skips: s3.skips }

// --- L. Daily budget spent: no USDC goes out
await pause()
const l = await run('L-budget-spent', { SIM_DAILY_USDC: '1' })
check(!events(l, 'sim_fund').some((x) => x.token === 'usdc'), 'L: no USDC once the daily budget is spent')
check(events(l, 'sim_limit_refused').length === 0, 'L: nothing even reaches the last check')

console.log(JSON.stringify(report, null, 2))
console.log('sim rehearsal PASS')
process.exit(0)
