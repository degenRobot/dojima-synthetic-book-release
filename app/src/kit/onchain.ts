import { createPublicClient, getAddress, http, parseAbi, toFunctionSelector, type Address, type Hex } from 'viem'
import { riseTestnet } from '../config/chain'
import { env } from '../config/env'
import { PLACEHOLDER_IMPLEMENTATION } from '../book/addresses'

/**
 * Every testnet read goes through this one client, so the mainnet wagmi config is untouched. Reads issued in the
 * same tick are folded into one multicall3 call (a page of cards costs one request, not dozens).
 */
export const testnetClient = createPublicClient({
  chain: riseTestnet,
  batch: { multicall: { wait: 16 } },
  // The public node rate-limits bursts (HTTP 429); back off and retry instead of failing the read.
  transport: http(riseTestnet.rpcUrls.default.http[0], { retryCount: 5, retryDelay: 700 }),
})

/** ERC-1967 slots: bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1) and the admin slot. */
export const IMPLEMENTATION_SLOT: Hex = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
export const ADMIN_SLOT: Hex = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103'

/** RISEx gates router.placePerpsOrder and PerpsManager.placeOrder behind this AccessManager role. */
export const ORDER_ROLE = 14n
export const PLACE_PERPS_ORDER = toFunctionSelector('placePerpsOrder(bytes)')

export const accessManagerAbi = parseAbi([
  'function hasRole(uint64 roleId, address account) view returns (bool isMember, uint32 executionDelay)',
  'function canCall(address caller, address target, bytes4 selector) view returns (bool immediate, uint32 delay)',
  'function getTargetFunctionRole(address target, bytes4 selector) view returns (uint64)',
])

/** The low 20 bytes of a storage word, or undefined for an empty slot. */
export function slotAddress(word: Hex | undefined): Address | undefined {
  if (!word || /^0x0*$/.test(word)) return undefined
  return getAddress(`0x${word.slice(-40)}`)
}

export type RoleState = 'granted' | 'delayed' | 'waiting'

/** canCall is what the router checks; hasRole alone can be true with an execution delay that still blocks. */
export function roleState(hasRole: boolean, canCallNow: boolean, delay: number): RoleState {
  if (canCallNow) return 'granted'
  if (hasRole || delay > 0) return 'delayed'
  return 'waiting'
}

export type ProxyState = {
  proxy: Address
  implementation?: Address
  admin?: Address
  /** True while the proxy still points at the empty placeholder deployed on 11 Nov. */
  placeholder: boolean
  hasCode: boolean
  implementationHasCode: boolean
  hasRole: boolean
  executionDelay: number
  canCall: boolean
  canCallDelay: number
  /** Role the router requires for placePerpsOrder; expected 14. */
  routerRole: bigint
  role: RoleState
  block: bigint
}

export type VenueAddresses = { router: Address; accessManager: Address; usdc: Address; perpsManager: Address; collateralManager: Address; auth: Address }
let venueCache: Promise<VenueAddresses> | undefined

/**
 * RISEx's testnet contracts, from `/v1/system/config` at runtime; the AccessManager is the router's `authority()`.
 * Nothing about the venue is hard-coded in the reads that decide what the page says is blocked.
 */
export function venueAddresses(): Promise<VenueAddresses> {
  venueCache ??= (async () => {
    const r = await fetch(`${env.risexTestnetApi}/v1/system/config`, { signal: AbortSignal.timeout(10_000) })
    const body = (await r.json()) as { data?: { chain: { chain_id: string }; addresses: Record<string, string> } }
    const c = body.data
    if (!c || Number(c.chain.chain_id) !== riseTestnet.id) throw new Error('RISEx testnet system config is unavailable or names another chain')
    const router = getAddress(c.addresses.router)
    const accessManager = await testnetClient.readContract({ address: router, abi: authorityAbi, functionName: 'authority' })
    return {
      router,
      accessManager,
      usdc: getAddress(c.addresses.usdc),
      perpsManager: getAddress(c.addresses.perps_manager),
      collateralManager: getAddress(c.addresses.collateral_manager),
      auth: getAddress(c.addresses.auth),
    }
  })().catch((e) => {
    venueCache = undefined
    throw e
  })
  return venueCache
}

const authorityAbi = parseAbi(['function authority() view returns (address)'])

export async function readProxyState(proxy: Address, router?: Address, accessManager?: Address): Promise<ProxyState> {
  if (!router || !accessManager) ({ router, accessManager } = await venueAddresses())
  const [block, implWord, adminWord, code, [isMember, executionDelay], [immediate, canCallDelay], routerRole] =
    await Promise.all([
      testnetClient.getBlockNumber(),
      testnetClient.getStorageAt({ address: proxy, slot: IMPLEMENTATION_SLOT }),
      testnetClient.getStorageAt({ address: proxy, slot: ADMIN_SLOT }),
      testnetClient.getCode({ address: proxy }),
      testnetClient.readContract({ address: accessManager, abi: accessManagerAbi, functionName: 'hasRole', args: [ORDER_ROLE, proxy] }),
      testnetClient.readContract({ address: accessManager, abi: accessManagerAbi, functionName: 'canCall', args: [proxy, router, PLACE_PERPS_ORDER] }),
      testnetClient.readContract({ address: accessManager, abi: accessManagerAbi, functionName: 'getTargetFunctionRole', args: [router, PLACE_PERPS_ORDER] }),
    ])
  const implementation = slotAddress(implWord)
  const implCode = implementation ? await testnetClient.getCode({ address: implementation }) : undefined
  return {
    proxy,
    implementation,
    admin: slotAddress(adminWord),
    placeholder: implementation === PLACEHOLDER_IMPLEMENTATION,
    hasCode: !!code && code !== '0x',
    implementationHasCode: !!implCode && implCode !== '0x',
    hasRole: isMember,
    executionDelay,
    canCall: immediate,
    canCallDelay,
    routerRole,
    role: roleState(isMember, immediate, Math.max(executionDelay, canCallDelay)),
    block,
  }
}

export function explorerAddress(a: string) {
  return `${riseTestnet.blockExplorers.default.url}/address/${a}`
}
export function explorerTestnetTx(h: string) {
  return `${riseTestnet.blockExplorers.default.url}/tx/${h}`
}
