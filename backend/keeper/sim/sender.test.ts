import { describe, expect, it } from 'vitest'
import { NonceTracker, WalletSender, awaitHead, isNonceTooLow, isStateLag, type Call, type ChainIO } from './sender'

const CALL: Call = { address: '0xb070893EC0a416AC72ddD77D226f9513B327B1f1', abi: [], functionName: 'open', args: [true, 1n] }
const tooLow = () => Object.assign(Error('Nonce provided for the transaction is lower than the current nonce of the account.'), { shortMessage: 'nonce too low' })

/**
 * A chain whose RPC lags the way live testnet did: after a receipt, `head` and the pending nonce keep answering the
 * old values for a few reads. The chain itself refuses a nonce below its count, like a node does.
 */
function laggingChain(opts: { headLag?: number; nonceLag?: number; startBlock?: bigint; startNonce?: number } = {}) {
  const chain = { block: opts.startBlock ?? 100n, nonce: opts.startNonce ?? 0 }
  let headReadsBehind = 0
  let nonceReadsBehind = 0
  let staleHead = chain.block
  let staleNonce = chain.nonce
  const log = { simulatedAt: [] as bigint[], estimatedAt: [] as bigint[], sentNonces: [] as number[], sleeps: 0 }
  let waitResult: 'success' | 'reverted' | null = 'success'
  let simulateError: Error | null = null
  const io: ChainIO = {
    pendingNonce: async () => (nonceReadsBehind-- > 0 ? staleNonce : chain.nonce),
    head: async () => (headReadsBehind-- > 0 ? staleHead : chain.block),
    simulate: async (_call, block) => {
      log.simulatedAt.push(block)
      if (simulateError) throw simulateError
    },
    estimate: async (_call, block) => {
      log.estimatedAt.push(block)
      return 100_000n
    },
    broadcast: async (_call, nonce) => {
      if (nonce < chain.nonce) throw tooLow()
      log.sentNonces.push(nonce)
      return `0x${nonce}`
    },
    wait: async () => {
      if (waitResult === null) return null
      staleHead = chain.block
      staleNonce = chain.nonce
      chain.block += 1n
      chain.nonce += 1
      headReadsBehind = opts.headLag ?? 0
      nonceReadsBehind = opts.nonceLag ?? 0
      return { status: waitResult, block: chain.block }
    },
    sleep: async () => {
      log.sleeps++
    },
  }
  return {
    io,
    chain,
    log,
    setWait: (r: typeof waitResult) => (waitResult = r),
    failSimulation: (e: Error | null) => (simulateError = e),
  }
}

describe('nonce sequence', () => {
  it('a second step right after a receipt uses the next nonce even while the RPC still reports the old one', async () => {
    const c = laggingChain({ nonceLag: 5 })
    const s = new WalletSender(c.io)
    expect((await s.send(CALL, true)).outcome).toBe('confirmed')
    expect((await s.send(CALL, true)).outcome).toBe('confirmed')
    expect((await s.send(CALL, true)).outcome).toBe('confirmed')
    expect(c.log.sentNonces).toEqual([0, 1, 2])
  })

  it('a nonce the chain says is too low is retried once with the next one', async () => {
    const c = laggingChain({ startNonce: 4 })
    c.io.pendingNonce = async () => 3 // the RPC is one behind and stays there
    const s = new WalletSender(c.io)
    const r = await s.send(CALL, true)
    expect(r).toMatchObject({ outcome: 'confirmed', nonce: 4 })
    expect(c.log.sentNonces).toEqual([4])
  })

  it('without a receipt the local nonce is forgotten, so a dropped transaction leaves no gap', async () => {
    const c = laggingChain()
    const s = new WalletSender(c.io)
    c.setWait(null)
    expect(await s.send(CALL, true)).toMatchObject({ outcome: 'failed', reason: 'receipt_timeout' })
    expect(s.nonces.peek).toBeNull()
    // The transaction was dropped: the chain is still at nonce 0, and the next send reuses it
    c.setWait('success')
    expect(await s.send(CALL, true)).toMatchObject({ outcome: 'confirmed', nonce: 0 })
  })

  it('the tracker takes the higher of the RPC and its own count', async () => {
    const t = new NonceTracker()
    expect(await t.take(async () => 7)).toBe(7)
    t.used(7)
    expect(await t.take(async () => 7)).toBe(8)
    expect(await t.take(async () => 10)).toBe(10)
    t.tooLow(10)
    expect(await t.take(async () => 9)).toBe(11)
  })

  it('recognises the node messages for a nonce below the account count', () => {
    expect(isNonceTooLow(tooLow())).toBe(true)
    expect(isNonceTooLow({ shortMessage: 'x', cause: { details: 'nonce too low' } })).toBe(true)
    expect(isNonceTooLow(Error('execution reverted'))).toBe(false)
  })
})

describe('wait for state', () => {
  it('the next step is simulated and estimated only once the head reaches the previous receipt, and pinned to it', async () => {
    const c = laggingChain({ headLag: 3 })
    const s = new WalletSender(c.io, { pollMs: 1 })
    const first = await s.send(CALL, true)
    expect(first).toMatchObject({ outcome: 'confirmed', block: 101n })
    await s.send(CALL, true)
    // First step at the start head; second step waited out three stale reads and ran at the receipt's block
    expect(c.log.simulatedAt).toEqual([100n, 101n])
    expect(c.log.estimatedAt).toEqual([100n, 101n])
    expect(c.log.sleeps).toBe(3)
    expect(s.minBlock).toBe(102n)
  })

  it('a head that never catches up fails the step before anything is simulated or signed', async () => {
    const c = laggingChain({ headLag: 1_000 })
    const s = new WalletSender(c.io, { stateWaitMs: 10, pollMs: 1 })
    await s.send(CALL, true)
    const r = await s.send(CALL, true)
    expect(r).toMatchObject({ outcome: 'failed', reason: 'state_lag' })
    expect(c.log.simulatedAt).toHaveLength(1)
    expect(c.log.sentNonces).toEqual([0])
  })

  it('a ready check that fails at first is polled until the effect is readable, then the step runs at that block', async () => {
    const c = laggingChain()
    const s = new WalletSender(c.io, { pollMs: 1 })
    let checks = 0
    const r = await s.send(CALL, true, undefined, async () => ++checks >= 3)
    expect(r.outcome).toBe('confirmed')
    expect(checks).toBe(3)
    expect(c.log.simulatedAt).toEqual([100n])
  })

  it('a ready check that never passes fails the step as state lag, with nothing signed', async () => {
    const c = laggingChain()
    const r = await new WalletSender(c.io, { stateWaitMs: 5, pollMs: 1 }).send(CALL, true, undefined, async () => false)
    expect(r).toMatchObject({ outcome: 'failed', reason: 'state_lag' })
    expect(c.log.simulatedAt).toEqual([])
    expect(c.log.sentNonces).toEqual([])
  })

  it('a lag error from a pinned simulation is retried, not counted as a revert', async () => {
    const c = laggingChain()
    let calls = 0
    c.io.simulate = async () => {
      if (calls++ === 0) throw Object.assign(Error('HTTP request failed'), { details: 'HTTP error 503 with body: {"error":{"code":-32603}}' })
    }
    expect((await new WalletSender(c.io, { pollMs: 1 }).send(CALL, true)).outcome).toBe('confirmed')
    expect(calls).toBe(2)
    expect(isStateLag(Error('execution reverted: header not found'))).toBe(false)
    expect(isStateLag({ details: 'header not found' })).toBe(true)
  })

  it('awaitHead returns the first head at or past the target', async () => {
    const heads = [5n, 6n, 9n]
    const io = { head: async () => heads.shift() ?? 9n, sleep: async () => {} }
    expect(await awaitHead(io, 8n, 100, 1)).toBe(9n)
    expect(await awaitHead({ head: async () => 1n, sleep: async () => {} }, 8n, 3, 1)).toBeNull()
  })
})

describe('outcomes', () => {
  it('a simulation revert is a skip and nothing is signed', async () => {
    const c = laggingChain()
    c.failSimulation(Error('PriceGate'))
    const r = await new WalletSender(c.io).send(CALL, true)
    expect(r).toMatchObject({ outcome: 'skipped', reason: 'simulation', block: 100n })
    expect(c.log.sentNonces).toEqual([])
  })
  it('observe mode simulates and signs nothing', async () => {
    const c = laggingChain()
    expect(await new WalletSender(c.io).send(CALL, false)).toEqual({ outcome: 'observed', block: 100n })
    expect(c.log.sentNonces).toEqual([])
    expect(c.log.estimatedAt).toEqual([])
  })
  it('a reverted receipt still moves the block the next step waits for', async () => {
    const c = laggingChain()
    c.setWait('reverted')
    const s = new WalletSender(c.io)
    expect(await s.send(CALL, true)).toMatchObject({ outcome: 'reverted', nonce: 0 })
    expect(s.minBlock).toBe(101n)
    expect(s.nonces.peek).toBe(1)
  })
})
