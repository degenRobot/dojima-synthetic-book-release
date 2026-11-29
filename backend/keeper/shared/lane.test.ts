import { describe, expect, it } from 'vitest'
import { RpcRequestError, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { NonceLane, classifySyncError, nonceOf, parseNonceTooLow } from './lane'

const signer = privateKeyToAccount(`0x${'01'.repeat(32)}` as Hex)

describe('nonce lane', () => {
  it('reads the chain only while empty, allocates in order and never moves down', async () => {
    const reads: number[] = []
    let chain = 7
    const lane = new NonceLane(4, async () => {
      reads.push(chain)
      return chain
    })
    expect(await lane.allocate()).toBe(7)
    expect(await lane.allocate()).toBe(8)
    expect(reads).toEqual([7])
    lane.settle(7)
    lane.settle(8)
    // A lagging provider reports fewer transactions than the lane already sent
    chain = 3
    expect(await lane.allocate()).toBe(9)
    expect(reads).toEqual([7, 3])
    lane.settle(9)
    chain = 20
    expect(await lane.allocate()).toBe(20)
  })

  it('serialises concurrent allocations under one chain read', async () => {
    let reads = 0
    const lane = new NonceLane(4, async () => {
      reads++
      await new Promise((r) => setTimeout(r, 5))
      return 1
    })
    const nonces = await Promise.all([lane.allocate(), lane.allocate(), lane.allocate()])
    expect(nonces).toEqual([1, 2, 3])
    expect(reads).toBe(1)
    expect(lane.size).toBe(3)
  })

  it('caps the transactions in flight', async () => {
    const lane = new NonceLane(2, async () => 0)
    await lane.allocate()
    await lane.allocate()
    expect(lane.full).toBe(true)
    await expect(lane.allocate()).rejects.toThrow('signer lane is full')
    lane.settle(0)
    expect(await lane.allocate()).toBe(2)
  })

  it('hands back only the highest nonce; a lower one becomes a gap the next allocation reuses', async () => {
    const lane = new NonceLane(4, async () => 10)
    await lane.allocate() // 10
    await lane.allocate() // 11
    expect(lane.release(11)).toBe('freed')
    expect(lane.head).toBe(11)
    await lane.allocate() // 11 again
    expect(lane.release(10)).toBe('gap')
    expect(lane.pendingGaps).toEqual([10])
    expect(lane.head).toBe(12)
    expect(await lane.allocate()).toBe(10)
    expect(lane.pendingGaps).toEqual([])
    expect(await lane.allocate()).toBe(12)
    expect(() => lane.release(99)).toThrow('nonce not in flight')
  })

  it('restores journaled nonces after a restart and takes a gap for a filler', async () => {
    const lane = new NonceLane(4, async () => 0)
    lane.track(5)
    lane.track(6)
    expect(lane.size).toBe(2)
    expect(await lane.allocate()).toBe(7)
    expect(lane.release(5)).toBe('gap')
    expect(lane.takeGap()).toBe(5)
    expect(lane.takeGap()).toBeUndefined()
    expect(lane.size).toBe(3)
  })
})

describe('sync send classification', () => {
  const rpc = (error: { code: number; message: string; data?: unknown }) =>
    new RpcRequestError({ body: {}, error, url: 'http://rpc' })

  it('parses RISE nonce errors', () => {
    expect(parseNonceTooLow('nonce too low: next nonce 12, tx nonce 11')).toEqual({ next: 12, tx: 11 })
    expect(parseNonceTooLow('insufficient funds')).toBeNull()
    expect(classifySyncError(rpc({ code: -32000, message: 'nonce too low: next nonce 4, tx nonce 2' }))).toEqual({
      kind: 'nonce_too_low',
      next: 4,
      tx: 2,
    })
  })

  it('takes the hash from a receipt timeout and nothing from a malformed one', () => {
    const hash = `0x${'ab'.repeat(32)}`
    expect(classifySyncError(rpc({ code: -32002, message: 'timeout', data: { transaction_hash: hash } }))).toEqual({
      kind: 'timeout',
      hash,
    })
    expect(classifySyncError(rpc({ code: -32002, message: 'timeout', data: { transaction_hash: '0x12' } }))).toEqual({
      kind: 'timeout',
      hash: null,
    })
  })

  it('tells an unsupported method from any other failure', () => {
    expect(classifySyncError(rpc({ code: -32601, message: 'method not found' }))).toEqual({ kind: 'unsupported' })
    expect(classifySyncError(rpc({ code: -32000, message: 'insufficient funds' })).kind).toBe('error')
    expect(classifySyncError(new TypeError('fetch failed')).kind).toBe('error')
  })

  it('reads the nonce back out of signed bytes', async () => {
    const raw = await signer.signTransaction({
      chainId: 4153,
      nonce: 9,
      to: signer.address,
      value: 0n,
      gas: 21000n,
      maxFeePerGas: 10n,
      maxPriorityFeePerGas: 1n,
    })
    expect(nonceOf(raw)).toBe(9)
  })
})
