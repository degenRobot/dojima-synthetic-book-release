import { getAddress, isAddress } from 'viem'
import { ABIS, decodeActivity } from './decode.mjs'

export * from './decode.mjs'

export const TESTNET_CHAIN_ID = 11155931

/** RISE testnet RPC refuses `eth_getLogs` spans above this many blocks. */
export const MAX_LOG_SPAN = 5000n

/** First block of the experiments ledger (11 Nov 2026), the synthetic book's implementation deploy. */
export const LEDGER_START_BLOCK = 59313723n

export const EXPERIMENTS = /** @type {const} */ (['syntheticBook'])

const { book: bookAbi } = ABIS

function pick(json, path) {
  let v = json
  for (const k of path.split('.')) v = v?.[k]
  return typeof v === 'string' && isAddress(v) ? getAddress(v) : undefined
}
function firstBlock(v) {
  const n = Array.isArray(v) ? v[0] : v
  return typeof n === 'number' || typeof n === 'string' ? BigInt(n) : undefined
}

export function labsSources(ledger) {
  if (ledger?.chainId !== TESTNET_CHAIN_ID) throw new Error(`addresses: chainId ${ledger?.chainId}, expected ${TESTNET_CHAIN_ID}`)
  const out = []
  const add = (experiment, contract, address, abi, fromBlock, market) => {
    if (address) out.push({ experiment, contract, address, abi, fromBlock: fromBlock ?? LEDGER_START_BLOCK, ...(market ? { market } : {}) })
  }
  add('syntheticBook', 'book', pick(ledger, 'proxies.syntheticBook'), bookAbi, LEDGER_START_BLOCK, 'ETH')
  return out
}

/**
 * The synthetic books in markets other than ETH, each its own activity source with its `market`: today the BTC book,
 * from its proxy's deploy block. Kept out of `labsSources` on purpose: the activity feed, the summary counts and the
 * app's own activity scan describe the ETH book, and a BTC book that trades thousands of times a day would crowd the
 * rest out of them. Ponder indexes both lists; the scanner keeps each market in its own capped list.
 */
export function marketSources(ledger) {
  if (ledger?.chainId !== TESTNET_CHAIN_ID) throw new Error(`addresses: chainId ${ledger?.chainId}, expected ${TESTNET_CHAIN_ID}`)
  const btc = pick(ledger, 'syntheticBookBtc.proxy')
  const from = firstBlock(ledger.syntheticBookBtc?.proxyDeployBlock)
  return btc && from ? [{ experiment: 'syntheticBook', contract: 'book', market: 'BTC', address: btc, abi: bookAbi, fromBlock: from }] : []
}

/** Newest first: block, then log index. */
export function compareActivity(a, b) {
  return b.block - a.block || b.logIndex - a.logIndex
}

/**
 * Reads and decodes every catalog log in [fromBlock, toBlock], in spans the RPC accepts.
 * `client` is a viem public client. Sources whose own start is after `toBlock` are skipped.
 */
export async function scanActivity(client, sources, fromBlock, toBlock, span = MAX_LOG_SPAN) {
  const items = []
  const byAddress = new Map(sources.map((s) => [s.address.toLowerCase(), s]))
  for (let start = fromBlock; start <= toBlock; start += span) {
    const end = start + span - 1n < toBlock ? start + span - 1n : toBlock
    const live = sources.filter((s) => s.fromBlock <= end)
    if (!live.length) continue
    const logs = await client.getLogs({ address: live.map((s) => s.address), fromBlock: start, toBlock: end })
    for (const log of logs) {
      const source = byAddress.get(log.address.toLowerCase())
      const item = source && decodeActivity(log, source)
      if (item) items.push(item)
    }
  }
  return items.sort(compareActivity)
}

export function summarize(items) {
  return { events: items.length, fills: items.filter((item) => item.kind === 'fill').length }
}
