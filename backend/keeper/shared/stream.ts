// Filtered log subscriptions over RISE's WebSocket. RISE serves `eth_subscribe logs` from shreds, so a frame arrives
// milliseconds after the transaction executes and before its block (`blockHash` is null). The unfiltered stream is a
// few hundred logs a second chain-wide, so every subscription here names its contracts and, for RISEx's own
// contracts, the accounts it wants in topic 1. A `newHeads` subscription doubles as the liveness check and as a
// once-a-block trigger. Nothing is replayed after a drop: the caller's poll stays authoritative.
import { getAddress, keccak256, type Address, type Hex } from 'viem'
import { SeenLogs } from './seen-logs'

export type StreamFilter = {
  id: string
  address: Address | Address[]
  /** Standard `eth_subscribe` topic filter: position by position, an array is an OR, null matches anything */
  topics?: (Hex | Hex[] | null)[]
}
export type StreamLog = {
  filter: string
  address: Address
  topics: Hex[]
  data: Hex
  block: number
  /** Seconds, from the frame's `blockTimestamp` when RISE sends one */
  blockTimestamp: number | null
  transactionHash: Hex | null
  receivedAt: number
}
export type StreamOptions = {
  url: string
  /** Read on every (re)subscribe, so the set can follow discovered accounts */
  filters: () => StreamFilter[]
  onLog: (log: StreamLog) => void
  onHead?: (block: number) => void
  /** Missed frames are gone, so this runs a full pass before the subscriptions resume */
  onReconnect: () => Promise<void>
  log: (event: string, data?: object) => void
  backoffMs?: number
  /** A socket with no frame for this long (heads arrive every second) is treated as dead */
  staleMs?: number
}

const toInt = (v: unknown): number | null =>
  typeof v === 'number' ? v : typeof v === 'string' && /^(0x[0-9a-fA-F]+|\d+)$/.test(v) ? Number(BigInt(v)) : null

/** The account a RISEx or credit event names in its first indexed argument, or null. */
export function topicAccount(topics: readonly Hex[]): Address | null {
  const t = topics[1]
  return t && /^0x0{24}[0-9a-fA-F]{40}$/.test(t) ? getAddress(`0x${t.slice(26)}`) : null
}
/**
 * The address a frame may add to a watch list, or null. Only one event of one contract counts: the credit manager's
 * `AccountOpened` (a real account) or the book's `Traded` (a real position). Any other event with an address in
 * topic 1 is ignored, because several of them can be emitted by anyone (`OperatorSet` is permissionless and names
 * its caller; `depositMargin(1)` costs a millionth of a dollar) and would let a stranger grow the list without bound.
 */
export function admissibleAddress(frame: Pick<StreamLog, 'address' | 'topics'>, source: Address, eventTopic: Hex): Address | null {
  if (frame.address.toLowerCase() !== source.toLowerCase()) return null
  if (frame.topics[0]?.toLowerCase() !== eventTopic.toLowerCase()) return null
  return topicAccount(frame.topics)
}

/** A capped set: `add` refuses past the cap (and says so once per address) instead of growing without bound. */
export class WatchList<T extends string> {
  private readonly items = new Set<T>()
  private readonly refused = new Set<T>()
  constructor(
    readonly cap: number,
    private readonly onRefused: (item: T) => void = () => {},
  ) {}
  add(item: T): boolean {
    if (this.items.has(item)) return true
    if (this.items.size >= this.cap) {
      if (!this.refused.has(item)) {
        this.refused.add(item)
        this.onRefused(item)
      }
      return false
    }
    this.items.add(item)
    return true
  }
  delete(item: T) {
    this.items.delete(item)
  }
  has(item: T) {
    return this.items.has(item)
  }
  get size() {
    return this.items.size
  }
  values(): T[] {
    return [...this.items]
  }
}

export const accountTopic = (account: Address): Hex => `0x${'0'.repeat(24)}${account.slice(2).toLowerCase()}` as Hex

export class LogStream {
  readonly stats = { frames: 0, logs: 0, heads: 0, duplicates: 0, parseFailures: 0, reconnects: 0 }
  private readonly seen = new SeenLogs()
  private socket: WebSocket | null = null
  private stopped = true
  private attempt = 0
  private nextId = 1
  /** JSON-RPC request id → filter id (or 'heads'); subscription id → the same */
  private requests = new Map<number, string>()
  private subscriptions = new Map<string, string>()
  private lastFrame = 0
  private watchdog: ReturnType<typeof setInterval> | null = null
  constructor(private readonly opts: StreamOptions) {}
  get connected() {
    return this.socket?.readyState === WebSocket.OPEN
  }
  start() {
    this.stopped = false
    this.connect()
    const stale = this.opts.staleMs ?? 15_000
    this.watchdog = setInterval(() => {
      if (this.connected && this.lastFrame && Date.now() - this.lastFrame > stale) {
        this.opts.log('stream_stale', { silentMs: Date.now() - this.lastFrame })
        this.socket?.close()
      }
    }, Math.max(1000, stale / 3))
  }
  stop() {
    this.stopped = true
    if (this.watchdog) clearInterval(this.watchdog)
    this.socket?.close()
    this.socket = null
  }
  /** Drops the log subscriptions and opens them again from `filters()`; heads stay. */
  resubscribe() {
    const ws = this.socket
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    for (const [subscription, filter] of this.subscriptions) {
      if (filter === 'heads') continue
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method: 'eth_unsubscribe', params: [subscription] }))
      this.subscriptions.delete(subscription)
    }
    this.subscribeLogs(ws)
  }
  private subscribeLogs(ws: WebSocket) {
    for (const filter of this.opts.filters()) {
      const id = this.nextId++
      this.requests.set(id, filter.id)
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'eth_subscribe',
          params: ['logs', { address: filter.address, ...(filter.topics ? { topics: filter.topics } : {}) }],
        }),
      )
    }
  }
  private connect() {
    if (this.stopped) return
    let ws: WebSocket
    try {
      ws = new WebSocket(this.opts.url)
    } catch (error) {
      void this.dropped(null, String((error as Error)?.message ?? error))
      return
    }
    this.socket = ws
    this.requests = new Map()
    this.subscriptions = new Map()
    ws.onopen = () => {
      this.lastFrame = Date.now()
      const id = this.nextId++
      this.requests.set(id, 'heads')
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'eth_subscribe', params: ['newHeads'] }))
      this.subscribeLogs(ws)
    }
    ws.onmessage = (event) => this.handle(ws, String(event.data))
    ws.onerror = (event) => this.opts.log('stream_socket_error', { error: String((event as ErrorEvent).message ?? 'socket error') })
    ws.onclose = (event) => {
      if (this.socket === ws) this.socket = null
      if (!this.stopped) void this.dropped(event.code, event.reason)
    }
  }
  private async dropped(code: number | null, reason: string) {
    this.stats.reconnects++
    this.opts.log('stream_disconnected', { code, reason, ...this.stats })
    const delay = Math.min(30_000, (this.opts.backoffMs ?? 1000) * 2 ** Math.min(this.attempt++, 5))
    await new Promise((r) => setTimeout(r, delay))
    if (this.stopped) return
    try {
      await this.opts.onReconnect()
    } catch (error) {
      this.opts.log('stream_reconnect_pass_failed', { error: String((error as Error)?.message ?? error) })
    }
    this.connect()
  }
  private handle(ws: WebSocket, text: string) {
    this.stats.frames++
    this.lastFrame = Date.now()
    let message: any
    try {
      message = JSON.parse(text)
    } catch {
      this.stats.parseFailures++
      return
    }
    if (typeof message?.id === 'number') {
      const filter = this.requests.get(message.id)
      this.requests.delete(message.id)
      if (!filter) return // an unsubscribe acknowledgement
      if (message.error || typeof message.result !== 'string') {
        this.opts.log('stream_subscribe_failed', { filter, error: message.error ?? 'no subscription id' })
        ws.close()
        return
      }
      this.subscriptions.set(message.result, filter)
      // Only a live subscription resets the backoff
      this.attempt = 0
      this.opts.log('stream_subscribed', { filter })
      return
    }
    if (message?.method !== 'eth_subscription') return
    const filter = this.subscriptions.get(message.params?.subscription)
    const result = message.params?.result
    if (!filter || !result || typeof result !== 'object') return
    if (filter === 'heads') {
      const block = toInt(result.number)
      if (block === null) return
      this.stats.heads++
      this.opts.onHead?.(block)
      return
    }
    const block = toInt(result.blockNumber)
    if (block === null || typeof result.address !== 'string' || !Array.isArray(result.topics) || result.topics.some((t: unknown) => typeof t !== 'string')) {
      this.stats.parseFailures++
      this.opts.log('stream_parse_failed', { filter, parseFailures: this.stats.parseFailures })
      return
    }
    const position =
      typeof result.transactionHash === 'string' && toInt(result.logIndex) !== null
        ? `${result.transactionHash}:${toInt(result.logIndex)}`
        : keccak256(`0x${result.address.slice(2)}${(result.topics as string[]).map((t) => t.slice(2)).join('')}${String(result.data ?? '0x').slice(2)}`)
    if (!this.seen.add(block, position)) {
      this.stats.duplicates++
      return
    }
    this.stats.logs++
    this.opts.onLog({
      filter,
      address: getAddress(result.address),
      topics: result.topics as Hex[],
      data: (result.data ?? '0x') as Hex,
      block,
      blockTimestamp: toInt(result.blockTimestamp),
      transactionHash: typeof result.transactionHash === 'string' ? (result.transactionHash as Hex) : null,
      receivedAt: Date.now(),
    })
  }
}
