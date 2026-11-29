// Liveness for a keeper process. "Healthy" means the lane is doing its job now, not that the process exists:
// a pass completed recently, the chain head it read is fresh, and it is on the right chain. Served as JSON on
// KEEPER_HEALTH_PORT (GET /health → 200 or 503); nothing else is exposed and nothing can be changed through it.
import { createServer, type Server } from 'node:http'

export type HealthInputs = {
  lane: string
  mode: 'observe' | 'execute'
  /** A pass older than this many milliseconds makes the lane unhealthy */
  maxPassAgeMs: number
  /** A chain head older than this many seconds makes the lane unhealthy (RISE produces a block a second) */
  maxHeadAgeSec?: number
  now?: () => number
}

export type HealthReport = {
  status: 'ok' | 'starting' | 'stale' | 'error'
  healthy: boolean
  lane: string
  mode: 'observe' | 'execute'
  reasons: string[]
  startedAt: string
  lastPassAt: string | null
  lastPassAgeMs: number | null
  lastPassBlock: string | null
  headAgeSec: number | null
  consecutiveFailures: number
  lastError: string | null
  /** Whatever the lane wants shown: stream state, pending transactions, role readings */
  detail: Record<string, unknown>
}

export class Health {
  private readonly now: () => number
  private readonly started: number
  private lastPassAt: number | null = null
  private lastBlock: bigint | null = null
  private lastHeadTimestamp: number | null = null
  private failures = 0
  private lastError: string | null = null
  private detail: Record<string, unknown> = {}
  constructor(private readonly inputs: HealthInputs) {
    this.now = inputs.now ?? (() => Date.now())
    this.started = this.now()
  }
  /** A pass that read the chain and finished. `headTimestamp` is the block's own time, in seconds. */
  pass(block: bigint, headTimestamp: number, detail: Record<string, unknown> = {}) {
    this.lastPassAt = this.now()
    this.lastBlock = block
    this.lastHeadTimestamp = headTimestamp
    this.failures = 0
    this.lastError = null
    this.detail = detail
  }
  /** A pass that threw. The message must already be free of URLs and secrets. */
  fail(error: string) {
    this.failures++
    this.lastError = error
  }
  report(): HealthReport {
    const t = this.now()
    const reasons: string[] = []
    const passAge = this.lastPassAt === null ? null : t - this.lastPassAt
    const headAge = this.lastHeadTimestamp === null ? null : Math.max(0, Math.floor(t / 1000) - this.lastHeadTimestamp)
    let status: HealthReport['status'] = 'ok'
    if (passAge === null) {
      // No pass yet: starting for one allowance, then it is a failure to start
      status = t - this.started > this.inputs.maxPassAgeMs ? 'stale' : 'starting'
      reasons.push(status === 'starting' ? 'no pass has completed yet' : 'no pass has completed since start')
    } else if (passAge > this.inputs.maxPassAgeMs) {
      status = 'stale'
      reasons.push(`last completed pass was ${Math.round(passAge / 1000)}s ago`)
    }
    if (headAge !== null && headAge > (this.inputs.maxHeadAgeSec ?? 60)) {
      status = status === 'ok' ? 'stale' : status
      reasons.push(`the chain head this lane last read is ${headAge}s old: the RPC is lagging or the chain has stopped`)
    }
    if (this.failures >= 3) {
      status = 'error'
      reasons.push(`${this.failures} passes in a row failed`)
    }
    return {
      status,
      healthy: status === 'ok',
      lane: this.inputs.lane,
      mode: this.inputs.mode,
      reasons,
      startedAt: new Date(this.started).toISOString(),
      lastPassAt: this.lastPassAt === null ? null : new Date(this.lastPassAt).toISOString(),
      lastPassAgeMs: passAge,
      lastPassBlock: this.lastBlock === null ? null : this.lastBlock.toString(),
      headAgeSec: headAge,
      consecutiveFailures: this.failures,
      lastError: this.lastError,
      detail: this.detail,
    }
  }
  /** Serves GET /health on loopback unless `host` says otherwise. Port 0 picks a free port (tests). */
  async serve(port: number, host = '127.0.0.1'): Promise<Server> {
    const server = createServer((req, res) => {
      if (req.method !== 'GET' || new URL(req.url ?? '/', 'http://x').pathname !== '/health') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'GET /health only' }))
        return
      }
      const report = this.report()
      res.writeHead(report.healthy ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(report, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, resolve)
    })
    server.unref()
    return server
  }
}
