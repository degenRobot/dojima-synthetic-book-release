/**
 * Guards for testnet writes: explicit fees, so a wallet cannot price a transaction below what the node accepts and
 * leave it unsent, and a receipt wait that ends, so the page never waits forever on a transaction that was dropped.
 */

/** Tip floor: 0.01 gwei. Gas on RISE testnet is nearly free, so a generous floor costs nothing and keeps a tx moving. */
export const MIN_TIP_WEI = 10_000_000n
/** How long to wait for a receipt before telling the visitor to look at their wallet. */
export const RECEIPT_TIMEOUT_MS = 60_000

export type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }

/**
 * EIP-1559 fees from the node's base fee and suggested tip, with the tip raised to at least `minTip` and the cap at
 * twice the base fee plus the tip (room for the base fee to double before inclusion).
 */
export function feesWithFloor(baseFeePerGas: bigint | null | undefined, suggestedTip: bigint | undefined, minTip = MIN_TIP_WEI): Fees {
  const tip = suggestedTip !== undefined && suggestedTip > minTip ? suggestedTip : minTip
  const base = baseFeePerGas ?? 0n
  return { maxPriorityFeePerGas: tip, maxFeePerGas: base * 2n + tip }
}

export class ReceiptTimeout extends Error {
  constructor(label: string) {
    super(
      `${label} was sent but not confirmed within ${RECEIPT_TIMEOUT_MS / 1000} s. Open your wallet, cancel or speed up the pending transaction, then try again.`,
    )
    this.name = 'ReceiptTimeout'
  }
}

/** Resolves with `p`, or rejects with `onTimeout()` after `ms`; the timer is cleared either way. */
export function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

/**
 * Waits for `wait`, but on timeout asks `lookup` once more before giving up: a receipt that landed just as the
 * timer fired (or that the polling missed) carries on instead of telling the visitor to retry.
 */
export async function waitOrLookup<R>(wait: Promise<R>, lookup: () => Promise<R | undefined>, ms: number, onTimeout: () => Error): Promise<R> {
  try {
    return await withTimeout(wait, ms, onTimeout)
  } catch (e) {
    if (!(e instanceof ReceiptTimeout)) throw e
    const late = await lookup().catch(() => undefined)
    if (late) return late
    throw e
  }
}
