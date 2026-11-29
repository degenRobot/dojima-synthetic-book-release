import { parseTransaction, type Hex, type TransactionSerialized } from 'viem'

export const DEFAULT_MAX_IN_FLIGHT = 4

/** RISE's rejection, "nonce too low: next nonce N, tx nonce M". */
export function parseNonceTooLow(message: string): { next: number; tx: number } | null {
  const m = /nonce too low: next nonce (\d+), tx nonce (\d+)/i.exec(message)
  return m ? { next: Number(m[1]), tx: Number(m[2]) } : null
}

export function nonceOf(raw: Hex): number {
  const nonce = parseTransaction(raw as TransactionSerialized).nonce
  if (nonce === undefined) throw Error('signed transaction has no nonce')
  return nonce
}

/** The innermost JSON-RPC error viem wrapped, which carries the node's code, message and data. */
export function rpcError(error: unknown): { code: number; message?: string; data?: any } | null {
  let found: any = null
  for (let e: any = error, depth = 0; e && depth < 10; e = e.cause, depth++) if (typeof e.code === 'number') found = e
  return found
}

export type SyncOutcome =
  | { kind: 'receipt'; status: 'success' | 'reverted'; blockNumber: bigint; blockHash: Hex; hash: Hex }
  | { kind: 'timeout'; hash: Hex | null }
  | { kind: 'nonce_too_low'; next: number; tx: number }
  | { kind: 'unsupported' }
  | { kind: 'error'; error: unknown }

/** What an `eth_sendRawTransactionSync` rejection means for the journal. */
export function classifySyncError(error: unknown): SyncOutcome {
  const rpc = rpcError(error)
  if (!rpc) return { kind: 'error', error }
  if (rpc.code === -32601) return { kind: 'unsupported' }
  if (rpc.code === -32002) {
    const hash = rpc.data?.transaction_hash ?? rpc.data?.transactionHash
    return { kind: 'timeout', hash: typeof hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(hash) ? (hash as Hex) : null }
  }
  const low = parseNonceTooLow(String(rpc.message ?? ''))
  return low ? { kind: 'nonce_too_low', ...low } : { kind: 'error', error }
}

/**
 * One signer's nonces. `next` comes from the chain only while nothing is in flight and never moves down. Allocation
 * is synchronous under a mutex. A nonce handed back before its broadcast is simply returned when it is the highest
 * allocated; a lower one is a gap the next allocation reuses, since the chain cannot include anything above it.
 */
export class NonceLane {
  private next: number | null = null
  private readonly inFlight = new Set<number>()
  private readonly gaps: number[] = []
  private queue: Promise<unknown> = Promise.resolve()
  constructor(
    readonly max: number,
    private readonly chainNonce: () => Promise<number>,
  ) {
    if (!Number.isSafeInteger(max) || max < 1) throw Error('invalid in-flight limit')
  }
  get size() {
    return this.inFlight.size
  }
  get full() {
    return this.inFlight.size >= this.max
  }
  get pendingGaps(): readonly number[] {
    return this.gaps
  }
  /** Where the lane would allocate next, for logs; null before the first chain read. */
  get head() {
    return this.next
  }
  /** A journaled transaction already broadcast at `nonce`, e.g. after a restart. */
  track(nonce: number) {
    this.inFlight.add(nonce)
    this.observe(nonce + 1)
  }
  /** Evidence that every nonce below `n` is consumed. */
  observe(n: number) {
    if (this.next === null || n > this.next) this.next = n
  }
  async allocate(): Promise<number> {
    const previous = this.queue
    let unlock!: () => void
    const gate = new Promise<void>((resolve) => (unlock = resolve))
    this.queue = previous.then(() => gate)
    await previous
    try {
      const gap = this.gaps.shift()
      if (gap !== undefined) {
        this.inFlight.add(gap)
        return gap
      }
      if (this.full) throw Error('signer lane is full')
      if (this.inFlight.size === 0) this.observe(await this.chainNonce())
      const nonce = this.next!
      this.next = nonce + 1
      this.inFlight.add(nonce)
      return nonce
    } finally {
      unlock()
    }
  }
  /** Nothing was broadcast at `nonce`. */
  release(nonce: number): 'freed' | 'gap' {
    if (!this.inFlight.delete(nonce)) throw Error('nonce not in flight')
    if (this.next === nonce + 1) {
      this.next = nonce
      return 'freed'
    }
    this.gaps.push(nonce)
    this.gaps.sort((a, b) => a - b)
    return 'gap'
  }
  /** The transaction at `nonce` is included, or its nonce is otherwise consumed. */
  settle(nonce: number) {
    this.inFlight.delete(nonce)
    this.observe(nonce + 1)
  }
  /** A gap no action claimed, for a zero-value self-transfer. */
  takeGap(): number | undefined {
    const gap = this.gaps.shift()
    if (gap !== undefined) this.inFlight.add(gap)
    return gap
  }
}
