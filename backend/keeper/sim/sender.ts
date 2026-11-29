// Sends one wallet's steps in order on an RPC that can lag behind its own receipts. On 15 Nov 2026 live testnet
// confirmed a deposit and, 94 ms later, signed the next step with a nonce read before that deposit was visible
// ("nonce lower than the current nonce"); another round's open was simulated about 100 ms after a withdrawal and
// reverted with an arithmetic panic that no block at or around it reproduces. So each wallet keeps its own nonce, and
// each step is simulated, estimated and sent only once the RPC's head has reached the block of the step before it,
// pinned to that block. Live testnet's RPC answers a call pinned a few blocks ahead by waiting for that block and
// refuses one far ahead with HTTP 503 (checked 15 Nov 2026), so a pinned call never reads older state. A step can
// also name a `ready` check (the deposit it builds on is visible) that must pass at that block first.

/** One contract call, in the shape viem takes. */
export type Call = { address: string; abi: readonly unknown[]; functionName: string; args: readonly unknown[] }

export type ChainIO = {
  /** `eth_getTransactionCount(address, 'pending')` */
  pendingNonce(): Promise<number>
  /** The RPC's head block number */
  head(): Promise<bigint>
  /** Throws on a revert. Runs against the state at the end of `block`. */
  simulate(call: Call, block: bigint): Promise<void>
  estimate(call: Call, block: bigint): Promise<bigint>
  /** Signs with exactly this nonce and gas and broadcasts; returns the hash */
  broadcast(call: Call, nonce: number, gas: bigint): Promise<string>
  /** The receipt, or null when it did not arrive in time */
  wait(hash: string): Promise<{ status: 'success' | 'reverted'; block: bigint } | null>
  sleep(ms: number): Promise<void>
}

export type StepOutcome =
  | { outcome: 'observed'; block: bigint }
  | { outcome: 'confirmed' | 'reverted'; hash: string; nonce: number; block: bigint }
  | { outcome: 'skipped'; reason: string; block: bigint | null; error?: unknown }
  | { outcome: 'failed'; reason: string; block: bigint | null; error: unknown }

export const STATE_WAIT_MS = 15_000
export const STATE_POLL_MS = 250

/**
 * The next nonce for one signer: the higher of what the RPC reports as pending and one past the last nonce this
 * process used. A lagging RPC can only report too low, so the local count wins until the RPC catches up. When a
 * transaction's fate is unknown (no receipt in time) the local count is forgotten, so a dropped transaction cannot
 * leave a gap that blocks every later one.
 */
export class NonceTracker {
  private next: number | null = null
  async take(readPending: () => Promise<number>): Promise<number> {
    const pending = await readPending()
    return this.next === null || pending > this.next ? pending : this.next
  }
  used(nonce: number) {
    this.next = nonce + 1
  }
  /** After "nonce too low" for `nonce`: the chain is past it, so never offer it again */
  tooLow(nonce: number) {
    if (this.next === null || this.next <= nonce) this.next = nonce + 1
  }
  forget() {
    this.next = null
  }
  get peek() {
    return this.next
  }
}

const NONCE_TOO_LOW = /nonce (provided for the transaction )?(is )?(too low|lower than)/i
export const isNonceTooLow = (error: unknown) => {
  for (let e: any = error, depth = 0; e && depth < 8; e = e.cause, depth++) if (NONCE_TOO_LOW.test(`${e.shortMessage ?? ''} ${e.details ?? ''} ${e.message ?? ''}`)) return true
  return false
}

/** An RPC error that means "that block is not here yet", as opposed to a revert */
const LAG = /header not found|unknown block|block not found|HTTP error 503|status: 503|block .* not (found|available)/i
export const isStateLag = (error: unknown) => {
  for (let e: any = error, depth = 0; e && depth < 8; e = e.cause, depth++) {
    const text = `${e.shortMessage ?? ''} ${e.details ?? ''} ${e.message ?? ''}`
    if (/revert/i.test(text)) return false
    if (LAG.test(text)) return true
  }
  return false
}

/** Waits until the RPC's head is at `target` or beyond; returns that head, or null on timeout. */
export async function awaitHead(io: Pick<ChainIO, 'head' | 'sleep'>, target: bigint, waitMs = STATE_WAIT_MS, pollMs = STATE_POLL_MS): Promise<bigint | null> {
  for (let waited = 0; ; waited += pollMs) {
    const head = await io.head()
    if (head >= target) return head
    if (waited >= waitMs) return null
    await io.sleep(pollMs)
  }
}

/**
 * One wallet's sender. Keep one per wallet for the life of the process: it remembers the wallet's next nonce and the
 * block of its last confirmed step, which every later step waits for.
 */
export class WalletSender {
  readonly nonces = new NonceTracker()
  /** Block of the last confirmed step; the next step is simulated at this block or later */
  minBlock = 0n
  constructor(
    private readonly io: ChainIO,
    private readonly opts: { stateWaitMs?: number; pollMs?: number } = {},
  ) {}

  /**
   * Simulates `call` at a head no older than the last confirmed step; with `execute`, estimates at that block, signs
   * with this wallet's nonce, sends and waits. A revert in simulation is `skipped` (the market said no); anything
   * that stops a send is `failed` with a reason for the summary.
   */
  async send(call: Call, execute: boolean, gasFloor?: bigint, ready?: (block: bigint) => Promise<boolean>): Promise<StepOutcome> {
    const waitMs = this.opts.stateWaitMs ?? STATE_WAIT_MS
    const pollMs = this.opts.pollMs ?? STATE_POLL_MS
    let block = await awaitHead(this.io, this.minBlock, waitMs, pollMs)
    if (block === null) return { outcome: 'failed', reason: 'state_lag', block: null, error: Error(`the RPC did not reach block ${this.minBlock}`) }
    // The effect this step builds on must be readable at the block it is simulated at; a lag error is waited out too
    for (let waited = 0; ; waited += pollMs) {
      try {
        if (!ready || (await ready(block))) {
          await this.io.simulate(call, block)
          break
        }
      } catch (error) {
        if (!isStateLag(error)) return { outcome: 'skipped', reason: 'simulation', block, error }
      }
      if (waited >= waitMs) return { outcome: 'failed', reason: 'state_lag', block, error: Error(`the previous step's effect was not readable by block ${block}`) }
      await this.io.sleep(pollMs)
      const head = await this.io.head()
      if (head > block) block = head
    }
    if (!execute) return { outcome: 'observed', block }
    let gas: bigint
    try {
      const estimate = await this.io.estimate(call, block)
      const scaled = (estimate * 15n) / 10n
      gas = gasFloor !== undefined && scaled < gasFloor ? gasFloor : scaled
    } catch (error) {
      return { outcome: 'failed', reason: 'estimate', block, error }
    }
    let nonce = await this.nonces.take(() => this.io.pendingNonce())
    let hash: string
    try {
      hash = await this.io.broadcast(call, nonce, gas)
    } catch (error) {
      if (!isNonceTooLow(error)) return { outcome: 'failed', reason: 'send', block, error }
      // One retry with the next nonce: the RPC's pending count lagged, our own count had not seen a send
      this.nonces.tooLow(nonce)
      nonce = await this.nonces.take(() => this.io.pendingNonce())
      try {
        hash = await this.io.broadcast(call, nonce, gas)
      } catch (again) {
        if (isNonceTooLow(again)) this.nonces.tooLow(nonce)
        return { outcome: 'failed', reason: isNonceTooLow(again) ? 'nonce_too_low' : 'send', block, error: again }
      }
    }
    this.nonces.used(nonce)
    const receipt = await this.io.wait(hash).catch(() => null)
    if (receipt === null) {
      this.nonces.forget()
      return { outcome: 'failed', reason: 'receipt_timeout', block, error: Error(`no receipt for ${hash}`) }
    }
    if (receipt.block > this.minBlock) this.minBlock = receipt.block
    return { outcome: receipt.status === 'success' ? 'confirmed' : 'reverted', hash, nonce, block: receipt.block }
  }
}
