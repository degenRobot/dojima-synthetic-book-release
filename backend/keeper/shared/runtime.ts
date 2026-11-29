// Shared plumbing for the testnet lanes (synthetic book and simulated traders): environment guard, structured log,
// a pid-locked journal and a transaction sender that journals signed bytes before it broadcasts.
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  BaseError,
  ContractFunctionRevertedError,
  TransactionReceiptNotFoundError,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  fallback,
  getAddress,
  http,
  isAddress,
  keccak256,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { sendRawTransactionSync } from 'viem/actions'
import { RISEX_TESTNET, risexNetwork } from '@dojima/risex'
import { DEFAULT_MAX_IN_FLIGHT, NonceLane, classifySyncError, nonceOf } from './lane'

export type Env = Record<string, string | undefined>

export type LogLevel = 'info' | 'warn' | 'error'
export type Log = (event: string, data?: object, level?: LogLevel) => void

/** Events that need a person, whatever the caller passed: an operator can alert on `level` alone. */
const ERROR_EVENTS = /^(tx_dropped_nonce_consumed|tick_error|account_error|action_failed|config_invalid|tx_send_uncertain|stream_subscribe_failed|order_failed|order_cancel_failed)$/
const WARN_EVENTS = /^(rpc_throttled|watch_list_capped|account_evicted|action_refused|tx_reverted|tx_pending|stream_disconnected|stream_stale|stream_fallback_polling|api_throttled|discovery_degraded|order_intent_unresolved|book_hedge_blocked|rpc_degraded)$/
let context: Record<string, unknown> = {}
/** Fields stamped on every line of this process: the lane and whether it may send anything. */
export function setLogContext(fields: Record<string, unknown>) {
  context = fields
}
/** One JSON object per line: `time`, `level`, `event`, the process context, then the event's own fields. */
export const log: Log = (event, data = {}, level) =>
  console.log(
    JSON.stringify(
      { time: new Date().toISOString(), level: level ?? (ERROR_EVENTS.test(event) ? 'error' : WARN_EVENTS.test(event) ? 'warn' : 'info'), event, ...context, ...data },
      (_, v) => (typeof v === 'bigint' ? v.toString() : v),
    ),
  )

export function safeError(error: unknown): string {
  const candidate = error as { shortMessage?: string; message?: string }
  return String(candidate?.shortMessage ?? candidate?.message ?? error)
    .replace(/https?:\/\/[^\s)]+/g, '[redacted-url]')
    .replace(/0x[0-9a-fA-F]{64,}/g, '[redacted-hex]')
}

/** The decoded name of a contract revert, or null when the failure was transport, not the contract. */
export function revertName(error: unknown): string | null {
  const reverted = error instanceof BaseError ? error.walk((e) => e instanceof ContractFunctionRevertedError) : null
  if (!(reverted instanceof ContractFunctionRevertedError)) return null
  return reverted.data?.errorName ?? reverted.signature ?? reverted.reason ?? 'revert'
}

export function address(value: string | undefined, name: string): Address {
  if (!value || !isAddress(value)) throw Error(`${name} must be an address`)
  return getAddress(value)
}

const LOOPBACK = ['localhost', '127.0.0.1', '::1', '[::1]']
export const isLoopback = (url: string) => LOOPBACK.includes(new URL(url).hostname)

export type LaneConfig = {
  /** Every configured RPC, in order of preference; the first is the primary */
  rpcUrls: string[]
  rpc: string
  api: string
  /** True when the API is a loopback stub in front of a local fork; live orders need their own opt-in */
  forkRelay: boolean
  execute: boolean
  signer?: PrivateKeyAccount
  actor: Address
  ws: string | null
  pollMs: number
  /** Poll interval while the WebSocket is configured but down: the stream's triggers have to be replaced */
  fallbackPollMs: number
  once: boolean
  journalPath: string
  /** Port for GET /health, or null when not served */
  healthPort: number | null
  healthHost: string
  /** Requests this process may send to the RISEx API in any 10 s */
  apiMaxPer10s: number
  /** Most accounts (or book traders) one lane will track; discovery beyond it is refused and logged */
  maxWatched: number
  /** The lane's own required addresses (KEEPER_MANAGER, KEEPER_BOOK), checksummed */
  addresses: Record<string, Address>
}

/** Every problem with the environment at once, each with what to set instead. Never contains a secret's value. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid keeper configuration (${problems.length} problem${problems.length === 1 ? '' : 's'}):\n${problems.map((p) => `  - ${p}`).join('\n')}`)
    this.name = 'ConfigError'
  }
}

const isUrl = (value: string, protocols: string[]) => {
  try {
    return protocols.includes(new URL(value).protocol)
  } catch {
    return false
  }
}

/**
 * These lanes exist for RISE testnet only. RISEX_NETWORK must say testnet and KEEPER_CHAIN_ID 11155931 (a local
 * fork keeps that chain ID). Execution needs KEEPER_EXECUTE=YES and a key in KEEPER_TESTNET_PRIVATE_KEY; the
 * mainnet variable KEEPER_PRIVATE_KEY is refused so a mainnet key can never be picked up by mistake.
 * Throws one ConfigError that lists every problem, so an operator fixes the environment in one go.
 */
export function laneConfig(env: Env, defaults: { journal: string; pollMs: number; addresses?: Record<string, string> }): LaneConfig {
  const problems: string[] = []
  const integer = (name: string, fallback: number, min: number, what: string) => {
    const raw = env[name]
    if (raw === undefined || raw === '') return fallback
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < min) problems.push(`${name}="${raw}" must be ${what}`)
    return value
  }
  let network = RISEX_TESTNET
  try {
    network = risexNetwork(env.RISEX_NETWORK) as typeof RISEX_TESTNET
    if (network.name !== 'testnet') problems.push('this lane runs on RISE testnet only: set RISEX_NETWORK=testnet')
  } catch {
    problems.push(`RISEX_NETWORK="${env.RISEX_NETWORK}" is not a known network; this lane runs on RISE testnet only: set RISEX_NETWORK=testnet`)
  }
  if (Number(env.KEEPER_CHAIN_ID) !== RISEX_TESTNET.chainId)
    problems.push(`KEEPER_CHAIN_ID must be ${RISEX_TESTNET.chainId} (RISE testnet; a local fork keeps that chain ID)${env.KEEPER_CHAIN_ID ? `, not "${env.KEEPER_CHAIN_ID}"` : ''}`)
  if (env.KEEPER_PRIVATE_KEY) problems.push('KEEPER_PRIVATE_KEY is the mainnet keeper variable; unset it. This lane reads its key from KEEPER_TESTNET_PRIVATE_KEY')

  const rpcUrls = (env.RISE_RPC_URL || RISEX_TESTNET.rpcUrl).split(',').map((u) => u.trim()).filter(Boolean)
  for (const [i, url] of rpcUrls.entries()) if (!isUrl(url, ['http:', 'https:'])) problems.push(`RISE_RPC_URL entry ${i + 1} is not an http(s) URL; give one URL or a comma-separated list (the first is preferred, the rest are fallbacks)`)
  const rpc = rpcUrls[0]
  const api = env.RISEX_API_URL || RISEX_TESTNET.apiOrigin
  let forkRelay = false
  if (!isUrl(api, ['http:', 'https:'])) problems.push('RISEX_API_URL is not an http(s) URL; leave it unset for the RISEx testnet API')
  else {
    forkRelay = new URL(api).origin !== RISEX_TESTNET.apiOrigin
    const local = rpcUrls.every((u) => isUrl(u, ['http:', 'https:']) && isLoopback(u))
    if (forkRelay && !(isLoopback(api) && local)) problems.push(`RISEX_API_URL must be ${RISEX_TESTNET.apiOrigin}, or a loopback relay in front of a loopback fork (every RISE_RPC_URL entry on 127.0.0.1)`)
  }

  const execute = env.KEEPER_EXECUTE === 'YES'
  if (env.KEEPER_EXECUTE && !['YES', 'NO'].includes(env.KEEPER_EXECUTE)) problems.push(`KEEPER_EXECUTE="${env.KEEPER_EXECUTE}" is neither YES nor NO; anything but exactly YES is observe mode, so say which you mean`)
  const pk = env.KEEPER_TESTNET_PRIVATE_KEY
  let signer: PrivateKeyAccount | undefined
  if (execute && !pk) problems.push('KEEPER_TESTNET_PRIVATE_KEY required with KEEPER_EXECUTE=YES: a testnet-only key, from a secret store or a mode-600 file')
  // The value is never echoed: a malformed key in a log is still a leaked key
  else if (execute && pk && !/^0x[0-9a-fA-F]{64}$/.test(pk)) problems.push('KEEPER_TESTNET_PRIVATE_KEY must be 0x followed by 64 hex characters (the value is not shown)')
  else if (execute && pk) signer = privateKeyToAccount(pk as Hex)

  let actor: Address = signer?.address ?? '0x000000000000000000000000000000000000dEaD'
  if (!signer && env.KEEPER_OBSERVER_ADDRESS) {
    if (isAddress(env.KEEPER_OBSERVER_ADDRESS)) actor = getAddress(env.KEEPER_OBSERVER_ADDRESS)
    else problems.push('KEEPER_OBSERVER_ADDRESS must be an address: the account observe-mode simulations are sent from (default 0x…dEaD)')
  }

  const loopback = rpcUrls.every((u) => isUrl(u, ['http:', 'https:']) && isLoopback(u))
  const ws = env.KEEPER_SHREDS_WS === 'off' ? null : env.KEEPER_SHREDS_WS || (loopback ? null : 'wss://testnet.riselabs.xyz/ws')
  if (ws && !isUrl(ws, ['ws:', 'wss:'])) problems.push('KEEPER_SHREDS_WS must be a ws:// or wss:// URL, or "off" to rely on polling alone')

  const pollMs = integer('KEEPER_POLL_MS', defaults.pollMs, 1000, 'a whole number of milliseconds, at least 1000')
  const fallbackPollMs = integer('KEEPER_FALLBACK_POLL_MS', Math.min(pollMs, 3000), 500, 'a whole number of milliseconds, at least 500')
  const maxWatched = integer('KEEPER_MAX_WATCHED', 1000, 1, 'a positive whole number of accounts or traders')
  const healthPort = env.KEEPER_HEALTH_PORT === undefined || env.KEEPER_HEALTH_PORT === '' ? null : integer('KEEPER_HEALTH_PORT', 0, 0, 'a port number (0 picks a free one)')
  if (healthPort !== null && healthPort > 65_535) problems.push(`KEEPER_HEALTH_PORT="${env.KEEPER_HEALTH_PORT}" must be a port number (0 to 65535)`)
  const apiMaxPer10s = integer('KEEPER_API_MAX_PER_10S', 100, 1, 'a positive whole number of requests per 10 s')

  const addresses: Record<string, Address> = {}
  for (const [name, hint] of Object.entries(defaults.addresses ?? {})) {
    const raw = env[name]
    if (raw && isAddress(raw)) addresses[name] = getAddress(raw)
    else problems.push(`${name} ${raw ? `"${raw}" is not an address` : 'is required'}: ${hint}`)
  }

  if (problems.length) throw new ConfigError(problems)
  return {
    rpcUrls,
    rpc,
    api,
    forkRelay,
    execute,
    signer,
    actor,
    ws,
    pollMs,
    fallbackPollMs,
    once: env.KEEPER_ONCE === 'YES',
    journalPath: env.KEEPER_JOURNAL ?? defaults.journal,
    healthPort,
    healthHost: env.KEEPER_HEALTH_HOST || '127.0.0.1',
    apiMaxPer10s,
    maxWatched,
    addresses,
  }
}

/** Prints a ConfigError as one structured line plus the readable list, and exits 2; anything else is rethrown. */
export function exitOnConfigError(error: unknown): never {
  if (!(error instanceof ConfigError)) throw error
  log('config_invalid', { problems: error.problems }, 'error')
  console.error(error.message)
  process.exit(2)
}

export const testnetChain = (rpc: string) =>
  ({
    id: RISEX_TESTNET.chainId,
    name: 'RISE testnet',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  }) as const

/**
 * Public and wallet clients over every configured RPC. With more than one URL, a request that fails on the first
 * is retried on the next (viem's fallback transport, in the configured order, no latency ranking), so a single
 * provider outage degrades to a slower keeper, not a blind one.
 */
export function clients(c: LaneConfig) {
  const chain = testnetChain(c.rpc)
  const transports = c.rpcUrls.map((url) => http(url, { timeout: 30_000 }))
  const transport = transports.length === 1 ? transports[0] : fallback(transports, { rank: false })
  const publicClient = createPublicClient({ chain, transport })
  const wallet = c.signer ? createWalletClient({ account: c.signer, chain, transport }) : undefined
  return { publicClient: publicClient as PublicClient, wallet }
}

/** Refuses anything but chain 11155931, on every tick: an RPC URL can change under a running process. */
export async function requireTestnet(publicClient: Pick<PublicClient, 'getChainId'>) {
  const id = await publicClient.getChainId()
  if (id !== RISEX_TESTNET.chainId) throw Error(`chain ID ${id}: this lane only runs on RISE testnet (${RISEX_TESTNET.chainId})`)
}

function pidAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    return e.code === 'EPERM'
  }
}

export type PendingTx = { raw: Hex; hash: Hex; nonce: number; description: string; createdAt: number }
type JournalFile<T> = { scope: string; pending: Record<string, PendingTx>; state: T }

/**
 * A JSON file one process owns. The lock names its pid, so a lock left by a dead process is reclaimed; a live pid
 * needs an operator. `state` is the lane's own data (discovery cursor, order intents).
 */
export class Journal<T> {
  private file: JournalFile<T>
  private lock: number | null = null
  constructor(
    private readonly path: string,
    scope: string,
    initial: T,
  ) {
    mkdirSync(dirname(path), { recursive: true })
    const lockPath = `${path}.lock`
    for (let attempt = 0; this.lock === null; attempt++) {
      try {
        this.lock = openSync(lockPath, 'wx', 0o600)
        writeFileSync(this.lock, String(process.pid))
      } catch (e: any) {
        if (e.code !== 'EEXIST' || attempt >= 2) throw e
        const holder = Number(readFileSync(lockPath, 'utf8').trim())
        if (!Number.isSafeInteger(holder) || holder <= 0 || pidAlive(holder))
          throw new ConfigError([`KEEPER_JOURNAL ${path} is in use by pid ${holder}: one process per journal. Stop that process, or use another journal file`])
        unlinkSync(lockPath)
      }
    }
    process.on('exit', () => {
      if (this.lock === null) return
      closeSync(this.lock)
      try {
        unlinkSync(lockPath)
      } catch {}
    })
    // A container stop is a normal exit: the lock goes, unresolved submissions stay in the journal
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(0))
    try {
      this.file = JSON.parse(readFileSync(path, 'utf8'))
      if (this.file.scope !== scope)
        throw new ConfigError([`KEEPER_JOURNAL ${path} belongs to another contract or signer (${this.file.scope}); this process is ${scope}. Point KEEPER_JOURNAL at a new file, or at the journal of that contract and signer`])
    } catch (e: any) {
      if (e.code !== 'ENOENT') throw e
      this.file = { scope, pending: {}, state: initial }
    }
  }
  get pending() {
    return this.file.pending
  }
  get state() {
    return this.file.state
  }
  save() {
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify(this.file), { mode: 0o600 })
    renameSync(tmp, this.path)
  }
}

/**
 * One process per signing key on this machine. Two lanes with the same key keep separate nonce counters and
 * journals, so their nonces collide; the second one to start is refused here. The lock is a file named after the
 * address (never the key) holding the owner's pid, reclaimed when that pid is gone. It cannot see another machine:
 * give every lane its own key.
 */
export function acquireKeyLock(signer: Address, lane: string, dir = process.env.KEEPER_KEY_LOCK_DIR || join(homedir(), '.dojima-keeper', 'keys')) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, `${signer.toLowerCase()}.lock`)
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600)
      writeFileSync(fd, `${process.pid} ${lane}`)
      process.on('exit', () => {
        closeSync(fd)
        try {
          unlinkSync(path)
        } catch {}
      })
      return path
    } catch (e: any) {
      if (e.code !== 'EEXIST' || attempt >= 2) throw e
      const [pid, holder] = readFileSync(path, 'utf8').trim().split(' ')
      if (Number.isSafeInteger(Number(pid)) && Number(pid) > 0 && pidAlive(Number(pid)))
        throw new ConfigError([`the key for ${signer} is already in use by the ${holder ?? 'another'} lane (pid ${pid}): two lanes on one key collide on nonces. Give each lane its own KEEPER_TESTNET_PRIVATE_KEY`])
      unlinkSync(path)
    }
  }
}

/** A 429 or a Cloudflare 1015 page from the RPC: the provider is rate-limiting this address. */
export function isRateLimited(error: unknown): boolean {
  for (let e: any = error, depth = 0; e && depth < 8; e = e.cause, depth++) {
    if (e.status === 429 || e.code === 429) return true
    const text = `${e.shortMessage ?? ''} ${e.message ?? ''} ${e.details ?? ''} ${typeof e.body === 'string' ? e.body : ''}`
    if (/\b429\b|too many requests|rate.?limit|error 1015/i.test(text)) return true
  }
  return false
}

/**
 * Backoff for a rate-limited RPC. Every rate-limited failure doubles the pause (2 s up to 2 minutes) with jitter of
 * ±50%, so several keepers behind one address do not retry in step; one clean pass clears it. While it is active
 * the lane skips its optional reads (the once-a-block re-read) and spaces its polls by the pause: hammering a
 * provider that has said "slow down" only extends the ban, and a banned keeper sees nothing at all.
 */
export class RpcBackoff {
  private level = 0
  private until = 0
  constructor(
    private readonly out: Log,
    private readonly now: () => number = () => Date.now(),
    private readonly random: () => number = Math.random,
  ) {}
  /** Call with every pass failure; returns true when it was a rate limit. */
  failed(error: unknown): boolean {
    if (!isRateLimited(error)) return false
    this.level = Math.min(this.level + 1, 7)
    const pause = Math.round(Math.min(120_000, 1000 * 2 ** this.level) * (0.5 + this.random()))
    this.until = Math.max(this.until, this.now() + pause)
    this.out('rpc_throttled', { pauseMs: pause, consecutive: this.level, action: 'polls spaced out and per-block re-reads skipped until the pause ends' }, 'warn')
    return true
  }
  passed() {
    this.level = 0
  }
  waitMs(): number {
    return Math.max(0, this.until - this.now())
  }
  get active(): boolean {
    return this.waitMs() > 0
  }
}

export type TxRequest = { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }
export type TxOutcome = 'observed' | 'confirmed' | 'reverted' | 'pending'

/**
 * Simulates, then (in execute mode) signs, journals and sends with `eth_sendRawTransactionSync`. One pending
 * transaction per key (an account or the book); a key with one in flight waits until its receipt is seen. An
 * uncertain send is resent byte for byte, never re-signed.
 */
export class TxSender {
  private readonly lane: NonceLane
  constructor(
    private readonly publicClient: PublicClient,
    private readonly wallet: ReturnType<typeof createWalletClient> | undefined,
    private readonly signer: PrivateKeyAccount | undefined,
    private readonly actor: Address,
    private readonly journal: Journal<unknown>,
    private readonly out: Log,
  ) {
    this.lane = new NonceLane(DEFAULT_MAX_IN_FLIGHT, () => publicClient.getTransactionCount({ address: actor, blockTag: 'pending' }))
    for (const entry of Object.values(journal.pending)) this.lane.track(entry.nonce ?? nonceOf(entry.raw))
  }
  get executing() {
    return Boolean(this.wallet && this.signer)
  }
  /** True while `key` still has a transaction without a receipt; rebroadcasts the saved bytes. */
  async busy(key: string): Promise<boolean> {
    const entry = this.journal.pending[key]
    if (!entry) return false
    try {
      const receipt = await this.publicClient.getTransactionReceipt({ hash: entry.hash })
      this.settle(key, entry, receipt.status, receipt.blockNumber)
      return false
    } catch (error) {
      if (!(error instanceof TransactionReceiptNotFoundError)) throw error
    }
    if ((await this.superseded(key, entry)) !== null) return false
    await this.publicClient.sendRawTransaction({ serializedTransaction: entry.raw }).catch(() => {})
    this.out('tx_pending', { key, hash: entry.hash, description: entry.description })
    return true
  }
  /**
   * True when the entry can never land: the signer's confirmed nonce has passed it and its own hash still has no
   * receipt, so another transaction took the nonce (a second process on the same key, a manual send). Resending
   * such bytes forever would block the key, so the entry is dropped, loudly, and the next pass decides from the
   * chain. The receipt is read again after the nonce, so a transaction that mined between the two reads is settled,
   * never dropped.
   */
  private async superseded(key: string, entry: PendingTx): Promise<null | 'confirmed' | 'reverted' | 'dropped'> {
    const confirmed = await this.publicClient.getTransactionCount({ address: this.actor, blockTag: 'latest' })
    if (confirmed <= entry.nonce) return null
    try {
      const receipt = await this.publicClient.getTransactionReceipt({ hash: entry.hash })
      this.settle(key, entry, receipt.status, receipt.blockNumber)
      return receipt.status === 'success' ? 'confirmed' : 'reverted'
    } catch (error) {
      if (!(error instanceof TransactionReceiptNotFoundError)) throw error
    }
    this.lane.settle(entry.nonce)
    this.lane.observe(confirmed)
    delete this.journal.pending[key]
    this.journal.save()
    this.out('tx_dropped_nonce_consumed', { key, description: entry.description, hash: entry.hash, nonce: entry.nonce, confirmedNonce: confirmed, action: 'entry dropped; another transaction used this nonce. Check that no other process or person is sending from this key' }, 'error')
    return 'dropped'
  }
  private settle(key: string, entry: PendingTx, status: 'success' | 'reverted', block: bigint) {
    this.lane.settle(entry.nonce)
    delete this.journal.pending[key]
    this.journal.save()
    this.out(status === 'success' ? 'tx_confirmed' : 'tx_reverted', { key, description: entry.description, hash: entry.hash, nonce: entry.nonce, block })
  }
  /** `gasFloor` is for calls whose callee needs headroom an estimate may not leave (the manager's key hook). */
  async send(key: string, description: string, request: TxRequest, gasFloor?: bigint): Promise<TxOutcome> {
    if (this.journal.pending[key]) throw Error('a transaction is already pending for this key')
    await this.publicClient.simulateContract({ ...request, account: this.actor } as any)
    if (!this.wallet || !this.signer) {
      this.out('would_transact', { key, description })
      return 'observed'
    }
    await requireTestnet(this.publicClient)
    if (this.lane.full) throw Error('signer lane is full')
    const nonce = await this.lane.allocate()
    let entry: PendingTx
    try {
      const prepared = await this.wallet.prepareTransactionRequest({
        to: request.address,
        data: encodeFunctionData(request as any),
        account: this.signer,
        chain: this.wallet.chain,
        nonce,
      } as any)
      if (gasFloor !== undefined && (prepared.gas ?? 0n) < gasFloor) prepared.gas = gasFloor
      else if (prepared.gas !== undefined) prepared.gas = (prepared.gas * 12n) / 10n
      const raw = await this.wallet.signTransaction(prepared as any)
      entry = { raw, hash: keccak256(raw), nonce, description, createdAt: Math.floor(Date.now() / 1000) }
      this.journal.pending[key] = entry
      this.journal.save()
    } catch (error) {
      this.lane.release(nonce)
      throw error
    }
    let outcome
    try {
      const r = await sendRawTransactionSync(this.publicClient, { serializedTransaction: entry.raw })
      outcome = { kind: 'receipt' as const, status: r.status, blockNumber: r.blockNumber }
    } catch (error) {
      outcome = classifySyncError(error)
    }
    if (outcome.kind === 'unsupported') {
      await this.publicClient.sendRawTransaction({ serializedTransaction: entry.raw })
      const receipt = await this.publicClient.waitForTransactionReceipt({ hash: entry.hash, timeout: 20_000 }).catch(() => null)
      outcome = receipt ? { kind: 'receipt' as const, status: receipt.status, blockNumber: receipt.blockNumber } : { kind: 'timeout' as const }
    }
    if (outcome.kind === 'receipt') {
      this.settle(key, entry, outcome.status, outcome.blockNumber)
      return outcome.status === 'success' ? 'confirmed' : 'reverted'
    }
    if (outcome.kind === 'nonce_too_low') {
      this.lane.observe(outcome.next)
      // Either our own bytes already mined (settled from the receipt) or the nonce went to something else
      const fate = await this.superseded(key, entry)
      if (fate !== null) return fate === 'confirmed' ? 'confirmed' : 'reverted'
    }
    if (outcome.kind === 'error') this.out('tx_send_uncertain', { key, description, hash: entry.hash, error: safeError(outcome.error) })
    this.out('tx_submitted', { key, description, hash: entry.hash, nonce, receipt: 'pending' })
    return 'pending'
  }
}

/**
 * How long to sleep before the next poll. A stream that is configured but down has taken its triggers with it
 * (events, the once-a-block tick), so the poll runs at the fallback interval until it is back; a stream that was
 * never configured is the operator's choice and keeps the normal interval.
 */
export function pollDelay(stream: { connected: boolean } | null, pollMs: number, fallbackPollMs: number): { ms: number; degraded: boolean } {
  const degraded = stream !== null && !stream.connected
  return { ms: degraded ? Math.min(pollMs, fallbackPollMs) : pollMs, degraded }
}

/** One task at a time: a poll, a head tick and a stream-triggered pass never interleave. */
export function serial() {
  let running: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = running.then(fn, fn)
    running = run.catch(() => {})
    return run
  }
}
