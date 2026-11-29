// One public RISEx websocket shared by every desk component. Subscriptions are counted per channel and
// market; the server is told the full market set for a channel whenever it changes or the socket reconnects.

export type Channel = 'orderbook' | 'trades' | 'oracle'
export type FeedStatus = 'connecting' | 'open' | 'closed'
export type FeedMessage = {
  channel?: string
  type?: string
  market_id?: string | number | null
  // Channel payloads differ; each consumer parses its own.
  data?: any
  block_number?: number
  worker_timestamp?: string
}
type Handler = (msg: FeedMessage) => void
type SocketLike = {
  readyState: number
  send(data: string): void
  close(): void
  onopen: ((e: unknown) => void) | null
  onclose: ((e: unknown) => void) | null
  onerror: ((e: unknown) => void) | null
  onmessage: ((e: { data: unknown }) => void) | null
}

const OPEN = 1
const IDLE_CLOSE_MS = 15_000
/** Quick retries after a drop, then a slow one: a refused origin fails every time. */
const FAST_RETRIES = 3
const SLOW_RETRY_MS = 180_000

export class RisexFeed {
  status: FeedStatus = 'closed'
  private socket?: SocketLike
  private subs = new Map<Channel, Map<number, Set<Handler>>>()
  private statusListeners = new Set<(s: FeedStatus) => void>()
  private attempts = 0
  private retry?: ReturnType<typeof setTimeout>
  private idle?: ReturnType<typeof setTimeout>

  constructor(
    private url: string,
    private connect: (url: string) => SocketLike = (u) => new WebSocket(u) as unknown as SocketLike,
  ) {}

  subscribe(channel: Channel, marketId: number, handler: Handler) {
    const markets = this.subs.get(channel) ?? new Map<number, Set<Handler>>()
    this.subs.set(channel, markets)
    const handlers = markets.get(marketId) ?? new Set<Handler>()
    const added = handlers.size === 0
    handlers.add(handler)
    markets.set(marketId, handlers)
    clearTimeout(this.idle)
    // While a retry is waiting (the server refused us), a new subscriber joins the wait instead of reconnecting now:
    // otherwise every component that subscribes restarts the attempt and the backoff never holds.
    if (!this.socket && this.retry === undefined) this.open()
    else if (added) this.sync(channel, true)
    return () => {
      handlers.delete(handler)
      if (handlers.size) return
      markets.delete(marketId)
      this.sync(channel, true)
      if (![...this.subs.values()].some((m) => m.size)) {
        clearTimeout(this.idle)
        this.idle = setTimeout(() => this.shutdown(), IDLE_CLOSE_MS)
      }
    }
  }

  onStatus(listener: (s: FeedStatus) => void) {
    this.statusListeners.add(listener)
    return () => void this.statusListeners.delete(listener)
  }

  private setStatus(s: FeedStatus) {
    this.status = s
    for (const l of this.statusListeners) l(s)
  }

  private open() {
    clearTimeout(this.retry)
    this.retry = undefined
    this.setStatus('connecting')
    let socket: SocketLike
    try {
      socket = this.connect(this.url)
    } catch {
      this.scheduleRetry()
      return
    }
    this.socket = socket
    socket.onopen = () => {
      this.attempts = 0
      this.setStatus('open')
      for (const channel of this.subs.keys()) this.sync(channel, false)
    }
    socket.onmessage = (e) => {
      let msg: FeedMessage
      try {
        msg = JSON.parse(String(e.data))
      } catch {
        return
      }
      this.dispatch(msg)
    }
    socket.onerror = () => socket.close()
    socket.onclose = () => {
      if (this.socket !== socket) return
      this.socket = undefined
      this.setStatus('closed')
      if ([...this.subs.values()].some((m) => m.size)) this.scheduleRetry()
    }
  }

  /**
   * 2 s, 4 s, 8 s, then every 3 minutes: an origin the server refuses (the deployed site on RISEx testnet) stays quiet
   * in the console and the network tab, and the page carries on with its polled REST reads.
   */
  private scheduleRetry() {
    if (this.retry !== undefined) return
    const n = this.attempts++
    this.retry = setTimeout(() => this.open(), n < FAST_RETRIES ? 2_000 * 2 ** n : SLOW_RETRY_MS)
  }

  private shutdown() {
    clearTimeout(this.retry)
    this.retry = undefined
    const socket = this.socket
    this.socket = undefined
    socket?.close()
    this.setStatus('closed')
  }

  /** Replaces the server-side market set for a channel. */
  private sync(channel: Channel, replace: boolean) {
    const socket = this.socket
    if (!socket || socket.readyState !== OPEN) return
    const ids = [...(this.subs.get(channel)?.keys() ?? [])]
    if (replace) socket.send(JSON.stringify({ method: 'unsubscribe', params: { channel } }))
    if (ids.length) socket.send(JSON.stringify({ method: 'subscribe', params: { channel, market_ids: ids } }))
  }

  private dispatch(msg: FeedMessage) {
    const markets = this.subs.get(msg.channel as Channel)
    if (!markets) return
    if (msg.channel === 'oracle') {
      // One oracle message carries every subscribed market under data.prices.
      for (const id of Object.keys(msg.data?.prices ?? {}))
        for (const h of markets.get(Number(id)) ?? []) h({ ...msg, market_id: id })
      return
    }
    for (const h of markets.get(Number(msg.market_id)) ?? []) h(msg)
  }
}

let shared: RisexFeed | undefined
export function sharedFeed(url: string) {
  return (shared ??= new RisexFeed(url))
}
