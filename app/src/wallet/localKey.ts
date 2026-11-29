/**
 * A wallet kept in this browser for RISE testnet: a private key in `localStorage` and an EIP-1193 provider that signs
 * with it at once, without a pop-up. It answers what the app asks of a wallet (accounts, chain id, chain switches,
 * transactions, `personal_sign`, EIP-712 typed data) and forwards reads to the testnet RPC. Testnet only: any other
 * chain is refused, for switching, for transactions and for typed data whose domain names another chain.
 *
 * The key never leaves this module except through `exportLocalKey`, which the wallet panel calls behind a click and a
 * warning. It is not put in React state, the query cache, a URL or a log; React sees only the address.
 */
import { createWalletClient, hexToBigInt, http, isHex, numberToHex, type Address, type Hex, type LocalAccount } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

export const LOCAL_KEY_CHAIN = {
  id: 11155931,
  name: 'RISE Testnet',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://testnet.riselabs.xyz'] } },
} as const

/** RISE's testnet faucet for gas, as linked from RISE's testnet details page (chain 11155931). */
export const TESTNET_ETH_FAUCET = 'https://faucet.testnet.riselabs.xyz'

const KEY = 'dojima:local-key:v1'
const CONNECTED = 'dojima:local-key:connected'

/** The storage the key lives in; `localStorage` in the browser, a stand-in in tests. */
export type KeyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
let storage: KeyStorage | undefined = typeof window !== 'undefined' ? safeLocalStorage() : undefined
function safeLocalStorage(): KeyStorage | undefined {
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}
/** Tests only: swap the storage. */
export function setKeyStorage(s: KeyStorage | undefined) {
  storage = s
  account = undefined
}

let account: LocalAccount | undefined
const listeners = new Set<() => void>()
const changed = () => listeners.forEach((l) => l())
export function onLocalKeyChange(l: () => void) {
  listeners.add(l)
  return () => void listeners.delete(l)
}

function read(): Hex | undefined {
  try {
    const v = storage?.getItem(KEY)
    return v && isHex(v) && v.length === 66 ? (v as Hex) : undefined
  } catch {
    return undefined
  }
}

function loaded(): LocalAccount | undefined {
  if (account) return account
  const k = read()
  account = k ? privateKeyToAccount(k) : undefined
  return account
}

export const hasLocalKey = () => !!read()
export const localKeyAddress = (): Address | undefined => loaded()?.address

/** Thrown when a key would be created before the warning was acknowledged. */
export class NotAcknowledged extends Error {
  constructor() {
    super('Read and acknowledge the warning before a key is created')
  }
}

/**
 * Creates a key in this browser. `acknowledged` must be true: the caller shows the warning (stored in this browser,
 * usable by anyone with this profile or any script on the page, lost when site data is cleared, testnet only) and
 * passes the visitor's click. Keeps an existing key rather than overwrite it.
 */
export function createLocalKey({ acknowledged }: { acknowledged: boolean }): Address {
  if (!acknowledged) throw new NotAcknowledged()
  if (!storage) throw new Error('This browser has no local storage for the key')
  const existing = loaded()
  if (existing) return existing.address
  storage.setItem(KEY, generatePrivateKey())
  account = undefined
  changed()
  return loaded()!.address
}

/** Replaces the key with an imported one (a 0x-prefixed 32-byte hex key). Same acknowledgement as creating one. */
export function importLocalKey(hex: string, { acknowledged }: { acknowledged: boolean }): Address {
  if (!acknowledged) throw new NotAcknowledged()
  if (!storage) throw new Error('This browser has no local storage for the key')
  const k = hex.trim().startsWith('0x') ? hex.trim() : `0x${hex.trim()}`
  if (!isHex(k) || k.length !== 66) throw new Error('A private key is 64 hex characters, with or without 0x')
  let a: LocalAccount
  try {
    a = privateKeyToAccount(k as Hex)
  } catch {
    // The library's message repeats the value entered; keep it off the screen.
    throw new Error('That is not a valid key')
  }
  storage.setItem(KEY, k)
  account = a
  changed()
  return a.address
}

/** The key, for the panel's "Export key" behind a click and a warning. Nothing else calls this. */
export function exportLocalKey(): Hex | undefined {
  return read()
}

/** Deletes the key from this browser. Funds on its address are lost unless the key was exported. */
export function removeLocalKey() {
  storage?.removeItem(KEY)
  storage?.removeItem(CONNECTED)
  account = undefined
  changed()
}

/** Whether the app should reconnect the local key on load (the visitor connected it and did not disconnect). */
export const localKeyConnected = () => {
  try {
    return storage?.getItem(CONNECTED) === '1' && hasLocalKey()
  } catch {
    return false
  }
}
export function setLocalKeyConnected(on: boolean) {
  try {
    if (on) storage?.setItem(CONNECTED, '1')
    else storage?.removeItem(CONNECTED)
  } catch {
    /* private window: no reconnect on reload */
  }
}

/** How long a sent transaction keeps the local nonce ahead of the node's pending count. */
export const IN_FLIGHT_MS = 120_000

/**
 * The nonce for the next send: the node's pending count, raised past nonces this provider sent that the node does not
 * count yet, but only while they run on from it without a gap (a gap means one never reached the node).
 */
export function nextNonce(pending: number, sent: number[]) {
  let n = pending
  for (const x of [...sent].sort((p, q) => p - q)) if (x === n) n++
  return n
}

type Req = { method: string; params?: readonly unknown[] | Record<string, unknown> }
export class ProviderError extends Error {
  constructor(
    public code: number,
    message: string,
    public data?: unknown,
  ) {
    super(message)
  }
}

/**
 * The EIP-1193 provider over the stored key. `rpc` answers reads; `fetchImpl` and `now` are swapped in tests.
 * Requests other than signing ones go to the RPC unchanged, so viem's simulate, estimate and receipt reads work as with
 * any wallet.
 *
 * Nonces: sends for one address run one at a time through a queue. Each takes the node's pending count, raised only
 * past nonces this provider sent in the last two minutes that the node does not count yet (a lagging node right after
 * a receipt). A send that is refused records nothing, and a sent one that never mines stops counting after two
 * minutes, so the local count cannot run ahead and strand later sends. Any change of key clears it all.
 */
export function localKeyProvider({ rpc = LOCAL_KEY_CHAIN.rpcUrls.default.http[0], fetchImpl, now = Date.now }: { rpc?: string; fetchImpl?: typeof fetch; now?: () => number } = {}) {
  const doFetch = fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
  let id = 0
  const sentRecently = new Map<string, { nonce: number; at: number }[]>()
  const queues = new Map<string, Promise<unknown>>()
  onLocalKeyChange(() => {
    sentRecently.clear()
    queues.clear()
  })
  const events = new Map<string, Set<(...a: unknown[]) => void>>()
  const rpcCall = async (method: string, params: unknown) => {
    for (let attempt = 0; ; attempt++) {
      const r = await doFetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: params ?? [] }) })
      // The public node rate-limits bursts; back off rather than fail the action.
      if (r.status === 429 && attempt < 6) {
        await new Promise((ok) => setTimeout(ok, 800 * (attempt + 1)))
        continue
      }
      const j = (await r.json()) as { result?: unknown; error?: { code: number; message: string; data?: unknown } }
      if (j.error) throw new ProviderError(j.error.code, j.error.message, j.error.data)
      return j.result
    }
  }
  const wallet = (a: LocalAccount) =>
    createWalletClient({ account: a, chain: LOCAL_KEY_CHAIN, transport: http(rpc, { fetchFn: doFetch as typeof fetch, retryCount: 4, retryDelay: 800 } as never) })
  const need = () => {
    const a = loaded()
    if (!a) throw new ProviderError(4100, 'No local key in this browser')
    return a
  }
  const wrongChain = (want: unknown) => new ProviderError(4902, `The local key is for RISE testnet only (chain ${LOCAL_KEY_CHAIN.id}); refused chain ${String(want)}`)
  const list = (p: Req['params']) => (Array.isArray(p) ? p : []) as unknown[]

  async function request({ method, params }: Req): Promise<unknown> {
    const ps = list(params)
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts': {
        const a = loaded()
        return a ? [a.address] : []
      }
      case 'eth_chainId':
        return numberToHex(LOCAL_KEY_CHAIN.id)
      case 'net_version':
        return String(LOCAL_KEY_CHAIN.id)
      case 'wallet_switchEthereumChain':
      case 'wallet_addEthereumChain': {
        const want = Number((ps[0] as { chainId?: string } | undefined)?.chainId)
        if (want !== LOCAL_KEY_CHAIN.id) throw wrongChain(want)
        return null
      }
      case 'wallet_requestPermissions':
      case 'wallet_getPermissions':
        return [{ parentCapability: 'eth_accounts' }]
      case 'wallet_revokePermissions':
        return null
      case 'personal_sign':
        // Nothing in the testnet app signs messages, and a silent signer must not sign sign-in messages or hashes for
        // other sites and chains.
        throw new ProviderError(4200, 'The local key does not sign messages; it signs RISE testnet transactions and typed data only')
      case 'eth_signTypedData_v4':
      case 'eth_signTypedData': {
        const a = need()
        const raw = ps[1] ?? ps[0]
        const typed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { domain?: { chainId?: unknown }; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> }
        // A domain without a chain id would give a signature valid on every chain: require RISE testnet's.
        const domainChain = typed.domain?.chainId
        if (domainChain === undefined || domainChain === null || Number(domainChain) !== LOCAL_KEY_CHAIN.id) throw wrongChain(domainChain ?? 'none')
        const { EIP712Domain: _d, ...types } = typed.types
        return a.signTypedData({ domain: typed.domain as never, types: types as never, primaryType: typed.primaryType, message: typed.message } as never)
      }
      case 'eth_sendTransaction': {
        const a = need()
        const tx = ps[0] as { to?: Address | null; data?: Hex; input?: Hex; value?: Hex; gas?: Hex; chainId?: Hex; maxFeePerGas?: Hex; maxPriorityFeePerGas?: Hex }
        if (tx.chainId !== undefined && Number(tx.chainId) !== LOCAL_KEY_CHAIN.id) throw wrongChain(tx.chainId)
        const big = (v?: Hex) => (v === undefined || v === null ? undefined : hexToBigInt(v))
        const key = a.address.toLowerCase()
        const send = async () => {
          const pending = Number(await rpcCall('eth_getTransactionCount', [a.address, 'pending']))
          const records = (sentRecently.get(key) ?? []).filter((r) => r.nonce >= pending && now() - r.at < IN_FLIGHT_MS)
          const nonce = nextNonce(pending, records.map((r) => r.nonce))
          const hash = await wallet(a).sendTransaction({
            nonce,
            to: tx.to ?? undefined,
            data: tx.data ?? tx.input,
            value: big(tx.value),
            gas: big(tx.gas),
            ...(tx.maxFeePerGas ? { maxFeePerGas: big(tx.maxFeePerGas), maxPriorityFeePerGas: big(tx.maxPriorityFeePerGas) } : {}),
          } as never)
          sentRecently.set(key, [...records, { nonce, at: now() }])
          return hash
        }
        // One send at a time per address: a second send reads the nonce only after the first was handed to the node.
        const run = (queues.get(key) ?? Promise.resolve()).then(send, send)
        queues.set(key, run.catch(() => undefined))
        return run
      }
      case 'eth_sign':
        throw new ProviderError(4200, 'eth_sign is not supported: it signs arbitrary hashes')
      default:
        return rpcCall(method, params)
    }
  }

  return {
    isDojimaLocalKey: true,
    request,
    on(event: string, fn: (...a: unknown[]) => void) {
      if (!events.has(event)) events.set(event, new Set())
      events.get(event)!.add(fn)
    },
    removeListener(event: string, fn: (...a: unknown[]) => void) {
      events.get(event)?.delete(fn)
    },
    emit(event: string, ...args: unknown[]) {
      events.get(event)?.forEach((f) => f(...args))
    },
  }
}
export type LocalKeyProvider = ReturnType<typeof localKeyProvider>
