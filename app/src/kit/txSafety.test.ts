import { afterEach, describe, expect, it, vi } from 'vitest'
import { MIN_TIP_WEI, ReceiptTimeout, feesWithFloor, waitOrLookup, withTimeout } from './txSafety'

describe('feesWithFloor', () => {
  it('raises a tiny suggested tip to the floor', () => {
    // The network today: base fee 9 wei, suggested tip about 12,000 wei.
    expect(feesWithFloor(9n, 12_000n)).toEqual({ maxPriorityFeePerGas: MIN_TIP_WEI, maxFeePerGas: 18n + MIN_TIP_WEI })
  })
  it('keeps a suggested tip above the floor', () => {
    expect(feesWithFloor(100n, 50_000_000n)).toEqual({ maxPriorityFeePerGas: 50_000_000n, maxFeePerGas: 50_000_200n })
  })
  it('works without a base fee or a suggestion', () => {
    expect(feesWithFloor(null, undefined)).toEqual({ maxPriorityFeePerGas: MIN_TIP_WEI, maxFeePerGas: MIN_TIP_WEI })
  })
})

describe('withTimeout', () => {
  afterEach(() => vi.useRealTimers())
  it('passes a result through', async () => {
    await expect(withTimeout(Promise.resolve(1), 1_000, () => new Error('late'))).resolves.toBe(1)
  })
  it('ends a wait that never settles with a message that says what to do', async () => {
    vi.useFakeTimers()
    const p = withTimeout(new Promise(() => {}), 60_000, () => new ReceiptTimeout('Move to wallet'))
    vi.advanceTimersByTime(60_000)
    await expect(p).rejects.toThrow(/Move to wallet was sent but not confirmed within 60 s\. Open your wallet, cancel or speed up/)
  })
})

describe('waitOrLookup', () => {
  afterEach(() => vi.useRealTimers())
  const never = () => new Promise<string>(() => {})
  it('carries on when the last lookup finds the receipt', async () => {
    vi.useFakeTimers()
    const p = waitOrLookup(never(), async () => 'receipt', 60_000, () => new ReceiptTimeout('Deposit'))
    vi.advanceTimersByTime(60_000)
    await expect(p).resolves.toBe('receipt')
  })
  it('shows the timeout when the lookup finds nothing or fails', async () => {
    vi.useFakeTimers()
    const none = waitOrLookup(never(), async () => undefined, 60_000, () => new ReceiptTimeout('Deposit'))
    const broken = waitOrLookup(never(), () => Promise.reject(new Error('not found')), 60_000, () => new ReceiptTimeout('Deposit'))
    vi.advanceTimersByTime(60_000)
    await expect(none).rejects.toBeInstanceOf(ReceiptTimeout)
    await expect(broken).rejects.toBeInstanceOf(ReceiptTimeout)
  })
  it('passes other failures straight through without a lookup', async () => {
    const lookup = vi.fn(async () => 'receipt')
    await expect(waitOrLookup(Promise.reject(new Error('reverted')), lookup, 60_000, () => new ReceiptTimeout('x'))).rejects.toThrow('reverted')
    expect(lookup).not.toHaveBeenCalled()
  })
})
