// What the keeper saw of each liquidation (docs/design/book-liquidation-episodes.md): when it first read a
// trader below maintenance, its previous healthy read, and every attempt, including the ones that never reach the
// chain (a refused simulation, a wait on the queue route). One record ("leg") per continuous stretch in which this
// lane saw one trader below maintenance. The chain half of an episode is rebuilt from logs elsewhere; the API joins
// the two by trader and block.
//
// Telemetry only. Nothing here may change what the keeper decides or sends, or stop it: every entry point the lane
// calls goes through `safely`, a failed write keeps the record for the next one, and a corrupt file is moved aside.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Address } from 'viem'
import type { BookTrader } from '@dojima/book-sdk/state'

export const MAX_CLOSED_LEGS = 2_000
export const MAX_ATTEMPTS = 50
/** A collapsed refusal or wait only bumps a count; such changes are written at most this often */
export const COUNT_FLUSH_MS = 60_000

export type LegAttempt = {
  fn: string
  /** Head block fetched by the pass that decided it */
  block: string
  at: number
  /** confirmed | pending | reverted | dropped | failed | observed | refused | waiting */
  outcome: string
  revert?: string | null
  reason?: string
  hash?: string
  nonce?: number
  receiptBlock?: string
  /** Identical consecutive rows (a refusal retried every pass) collapse into one */
  count?: number
  lastBlock?: string
}

export type Leg = {
  id: string
  trader: Address
  /**
   * The first read below maintenance. The lane's decision reads are made at the latest block, after the pass fetched
   * its head, so `block` (that head) is the lowest block the read can have seen. `blockExact` says a read of this
   * recorder's own, pinned to that head, also found the trader below; otherwise `blockAtMost` is the next pass's head.
   */
  first: { block: string; blockExact: boolean; blockAtMost: string | null; t: number; at: number; mark: string | null; size: string; equity: string | null; marginBps: string | null; maintenanceBps: number }
  /** Head of this process's previous healthy read of the trader (its read saw that block or a later one); null when none */
  lastHealthyBlock: string | null
  /** first.block − lastHealthyBlock: how far apart the two reads' heads were */
  readGapBlocks: number | null
  attempts: LegAttempt[]
  /** Attempts dropped past MAX_ATTEMPTS */
  attemptsDropped?: number
  closed: { block: string; at: number; reason: 'healthy' | 'flat' | 'size-changed' | 'restart' } | null
  lane: string
  route: string
  settings: Record<string, unknown>
  implementation: string | null
}

export type EpisodeLog = { open: Leg[]; closed: Leg[] }

export type RecorderContext = {
  chainId: number
  book: Address
  lane: string
  route: string
  settings: Record<string, unknown>
  implementation: string | null
}

type Read = { block: bigint; t: number; mark: bigint | null; maintenanceBps: number }
type Report = (event: string, data: object, level?: 'info' | 'warn' | 'error') => void

const key = (a: string) => a.toLowerCase()
const BPS = 10_000n
const abs = (x: bigint) => (x < 0n ? -x : x)

/**
 * `episodes_error` at most once a minute per kind (`what`), with how many were suppressed since: a full volume fails
 * every save, and would otherwise log every pass. Other events pass through.
 */
export function throttledReport(report: Report, everyMs = 60_000, now = () => Date.now()): Report {
  const last = new Map<string, { at: number; suppressed: number }>()
  return (event, data, level) => {
    if (event !== 'episodes_error') return report(event, data, level)
    const what = String((data as { what?: unknown }).what ?? '')
    const seen = last.get(what)
    const t = now()
    if (seen && t - seen.at < everyMs) {
      seen.suppressed++
      return
    }
    last.set(what, { at: t, suppressed: 0 })
    report(event, seen?.suppressed ? { ...data, suppressedSinceLast: seen.suppressed } : data, level)
  }
}

/** Runs a telemetry call; a throw is reported as `episodes_error` and never reaches the keeper */
export function safely<T>(report: Report, what: string, fn: () => T): T | undefined {
  try {
    return fn()
  } catch (error) {
    try {
      report('episodes_error', { what, error: error instanceof Error ? error.message : String(error) }, 'warn')
    } catch {}
    return undefined
  }
}

/**
 * The legs file: `{ scope, state: { open, closed } }`, written to a temporary file and renamed. A file that does not
 * parse or belongs to another chain or book is moved aside (`<path>.corrupt-<ms>`) and the recorder starts empty, so
 * a truncated write can never stop the lane from starting.
 */
export function openEpisodeFile(path: string, scope: string, report: Report, now = () => Date.now()) {
  let state: EpisodeLog = { open: [], closed: [] }
  try {
    mkdirSync(dirname(path), { recursive: true })
    if (existsSync(path)) {
      let ok = false
      try {
        const f = JSON.parse(readFileSync(path, 'utf8'))
        if (f && f.scope === scope && Array.isArray(f.state?.open) && Array.isArray(f.state?.closed)) {
          state = f.state
          ok = true
        }
      } catch {}
      if (!ok) {
        const aside = `${path}.corrupt-${now()}`
        renameSync(path, aside)
        report('episodes_file_reset', { path, movedTo: aside, reason: 'unreadable, or another chain or book' }, 'warn')
      }
    }
  } catch (error) {
    report('episodes_error', { what: 'open', error: error instanceof Error ? error.message : String(error) }, 'warn')
  }
  const save = () => {
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ scope, state }), { mode: 0o600 })
    renameSync(tmp, path)
  }
  return { state, save }
}

/**
 * The legs of one book lane. `observe` takes every trader row the lane's decision read returned; `attempt` and
 * `txEvent` add what the lane did; `confirm` takes the recorder's own read pinned to a new leg's head. A write
 * happens when something material changed, or for count-only changes at most every COUNT_FLUSH_MS; a failed write is
 * reported and kept for the next one.
 */
export class EpisodeRecorder {
  /** Head of each trader's last healthy read, by this process only */
  private healthy = new Map<string, bigint>()
  /** The sender's log events per liquidation key, so an attempt recorded after its receipt still gets its hash */
  private lastTx = new Map<string, { hash: string; nonce?: number; receiptBlock?: string; fate?: string }>()
  private restarted: Set<string>
  private dirty = false
  private counted = false
  private lastSaveAt = 0
  /** Legs opened since the last `takeNew()`, for the pinned check */
  private fresh: Leg[] = []

  constructor(
    private readonly log: EpisodeLog,
    private readonly ctx: RecorderContext,
    private readonly save: () => void,
    private readonly report: Report = () => {},
    private readonly now: () => number = () => Date.now(),
  ) {
    // Legs left open by an earlier process: kept only if the first read finds the trader still below, same side
    this.restarted = new Set(log.open.map((l) => key(l.trader)))
  }

  get open() {
    return this.log.open
  }

  private openLeg(trader: string) {
    return this.log.open.find((l) => key(l.trader) === key(trader))
  }

  private close(leg: Leg, block: bigint, reason: NonNullable<Leg['closed']>['reason']) {
    leg.closed = { block: block.toString(), at: this.now(), reason }
    this.log.open = this.log.open.filter((l) => l !== leg)
    this.log.closed.push(leg)
    if (this.log.closed.length > MAX_CLOSED_LEGS) this.log.closed.splice(0, this.log.closed.length - MAX_CLOSED_LEGS)
    this.dirty = true
  }

  /**
   * Every trader row of one decision read, whose head was `read.block`. A row with a failed read (no equity, no
   * liquidation flag or no order: `readMany` gives null, and the size then reads as zero) is unknown: it opens,
   * closes and marks healthy nothing.
   */
  observe(rows: BookTrader[], read: Read) {
    // The read after a leg opened bounds the block its first read saw
    for (const leg of this.log.open)
      if (!leg.first.blockExact && leg.first.blockAtMost === null && BigInt(leg.first.block) < read.block) {
        leg.first.blockAtMost = read.block.toString()
        this.dirty = true
      }
    for (const row of rows) {
      if (row.liquidatable === null || row.equity === null || row.waiting === null) continue
      const id = key(row.trader)
      const leg = this.openLeg(row.trader)
      const below = row.size !== 0n && row.liquidatable === true
      if (leg) {
        const was = BigInt(leg.first.size)
        const sameSide = row.size !== 0n && row.size > 0n === was > 0n
        const grew = abs(row.size) > abs(was)
        if (this.restarted.has(id)) {
          this.restarted.delete(id)
          if (!below || !sameSide || grew) this.close(leg, read.block, 'restart')
          else continue
        } else if (row.size === 0n) this.close(leg, read.block, 'flat')
        else if (!sameSide || grew) this.close(leg, read.block, 'size-changed')
        else if (!below) this.close(leg, read.block, 'healthy')
        else continue
      }
      this.restarted.delete(id)
      if (!below) {
        if (row.size !== 0n) this.healthy.set(id, read.block)
        else this.healthy.delete(id)
        continue
      }
      const notional = read.mark === null ? null : (abs(row.size) * read.mark) / 10n ** 18n
      const marginBps = notional === null || notional === 0n ? null : (row.equity * BPS) / notional
      const lastHealthy = this.healthy.get(id) ?? null
      const leg2: Leg = {
        id: `${this.ctx.chainId}:${key(this.ctx.book)}:${id}:${read.block}`,
        trader: row.trader,
        first: {
          block: read.block.toString(),
          blockExact: false,
          blockAtMost: null,
          t: read.t,
          at: this.now(),
          mark: read.mark === null ? null : read.mark.toString(),
          size: row.size.toString(),
          equity: row.equity.toString(),
          marginBps: marginBps === null ? null : marginBps.toString(),
          maintenanceBps: read.maintenanceBps,
        },
        lastHealthyBlock: lastHealthy === null ? null : lastHealthy.toString(),
        readGapBlocks: lastHealthy === null ? null : Number(read.block - lastHealthy),
        attempts: [],
        closed: null,
        lane: this.ctx.lane,
        route: this.ctx.route,
        settings: this.ctx.settings,
        implementation: this.ctx.implementation,
      }
      this.log.open.push(leg2)
      this.fresh.push(leg2)
      this.healthy.delete(id)
      this.dirty = true
    }
    this.flush()
  }

  /** Legs opened since the last call: the lane reads each once more, pinned to its head, and passes it to `confirm` */
  takeNew(): { trader: Address; block: bigint }[] {
    const out = this.fresh.map((l) => ({ trader: l.trader, block: BigInt(l.first.block) }))
    this.fresh = []
    return out
  }

  /** A read pinned to the leg's head: below maintenance there makes that head the exact upper end of the bound */
  confirm(trader: string, block: bigint, row: BookTrader | undefined) {
    const leg = this.openLeg(trader)
    if (!leg || BigInt(leg.first.block) !== block || !row || row.liquidatable !== true || row.size === 0n) return
    leg.first.blockExact = true
    this.dirty = true
    this.flush()
  }

  /** What the lane did about a trader in one pass. `liquidate:<trader>` is the sender key the tx events carry. */
  attempt(trader: string, a: Omit<LegAttempt, 'at' | 'block'> & { block: bigint }) {
    const leg = this.openLeg(trader)
    if (!leg) return
    const row: LegAttempt = { ...a, block: a.block.toString(), at: this.now() }
    const k = `liquidate:${key(trader)}`
    const tx = this.lastTx.get(k)
    if (tx && (a.outcome === 'confirmed' || a.outcome === 'pending' || a.outcome === 'reverted')) {
      Object.assign(row, { hash: tx.hash, nonce: tx.nonce, receiptBlock: tx.receiptBlock })
      // The sender's own event is the truth: a nonce taken by another transaction comes back as `reverted`
      if (tx.fate && tx.fate !== 'pending') row.outcome = tx.fate
      this.lastTx.delete(k)
    }
    const last = leg.attempts.at(-1)
    if (last && !row.hash && !last.hash && last.fn === row.fn && last.outcome === row.outcome && (last.revert ?? null) === (row.revert ?? null) && (last.reason ?? null) === (row.reason ?? null)) {
      // Only a count: written with the next material change, or by the timer
      last.count = (last.count ?? 1) + 1
      last.lastBlock = row.block
      this.counted = true
    } else {
      leg.attempts.push(row)
      if (leg.attempts.length > MAX_ATTEMPTS) {
        leg.attempts.splice(0, leg.attempts.length - MAX_ATTEMPTS)
        leg.attemptsDropped = (leg.attemptsDropped ?? 0) + 1
      }
      this.dirty = true
    }
    this.flush()
  }

  /**
   * The sender's own log events (`tx_submitted`, `tx_confirmed`, `tx_reverted`, `tx_dropped_nonce_consumed`). A
   * receipt that arrives on a later pass, or after a restart, is matched to its attempt by hash.
   */
  txEvent(event: string, data: Record<string, unknown> | undefined) {
    const k = typeof data?.key === 'string' ? data.key : null
    const hash = typeof data?.hash === 'string' ? data.hash : null
    if (!k || !k.startsWith('liquidate:') || !hash) return
    const fate = event === 'tx_confirmed' ? 'confirmed' : event === 'tx_reverted' ? 'reverted' : event === 'tx_dropped_nonce_consumed' ? 'dropped' : event === 'tx_submitted' ? 'pending' : null
    if (!fate) return
    const receiptBlock = data?.block === undefined || data.block === null ? undefined : String(data.block)
    const nonce = typeof data?.nonce === 'number' ? data.nonce : undefined
    const prior = this.lastTx.get(k)
    this.lastTx.set(k, { hash, nonce: nonce ?? prior?.nonce, receiptBlock: receiptBlock ?? prior?.receiptBlock, fate })
    for (const leg of [...this.log.open, ...this.log.closed]) {
      const a = leg.attempts.find((x) => x.hash === hash)
      if (!a) continue
      if (fate !== 'pending') a.outcome = fate
      if (receiptBlock) a.receiptBlock = receiptBlock
      this.lastTx.delete(k)
      this.dirty = true
    }
    this.flush()
  }

  /** Writes when something material changed, or count-only changes once COUNT_FLUSH_MS has passed */
  flush(force = false) {
    const due = this.dirty || force || (this.counted && this.now() - this.lastSaveAt >= COUNT_FLUSH_MS)
    if (!due) return
    try {
      this.save()
      this.dirty = false
      this.counted = false
      this.lastSaveAt = this.now()
    } catch (error) {
      // Kept dirty: the next call tries again with everything since
      this.report('episodes_error', { what: 'save', error: error instanceof Error ? error.message : String(error) }, 'warn')
    }
  }
}
