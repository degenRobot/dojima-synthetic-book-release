import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPublicClient, createWalletClient, custom, keccak256, parseAbi, parseTransaction, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { apiGate, retryAfterMs } from './api-gate'
import { Health } from './health'
import { ConfigError, Journal, RpcBackoff, TxSender, acquireKeyLock, clients, isRateLimited, laneConfig, pollDelay, testnetChain, type PendingTx } from './runtime'

const KEY = `0x${'11'.repeat(32)}` as Hex
const signer = privateKeyToAccount(KEY)
const TARGET = '0xb070893EC0a416AC72ddD77D226f9513B327B1f1'
const request = { address: TARGET, abi: parseAbi(['function tendOrder()']), functionName: 'tendOrder', args: [] } as const
const base = { RISEX_NETWORK: 'testnet', KEEPER_CHAIN_ID: '11155931' }
const defaults = { journal: './state/x.json', pollMs: 5000 }
const scratch = () => mkdtempSync(join(tmpdir(), 'keeper-runtime-'))

/** A JSON-RPC node in memory: it mines what it is sent unless told to lose it, and counts every broadcast. */
function node() {
  const state = {
    nonce: 7,
    mined: new Map<string, { status: '0x1' | '0x0'; block: number }>(),
    broadcasts: [] as Hex[],
    /** What the next sync send does: mine it, time out after accepting it, or fail before accepting it */
    sync: 'mine' as 'mine' | 'timeout' | 'refuse',
    block: 100,
  }
  const receipt = (hash: string) => {
    const m = state.mined.get(hash)
    return m
      ? { transactionHash: hash, blockNumber: `0x${m.block.toString(16)}`, blockHash: `0x${'bb'.repeat(32)}`, status: m.status, transactionIndex: '0x0', from: signer.address, to: TARGET, gasUsed: '0x5208', cumulativeGasUsed: '0x5208', effectiveGasPrice: '0x1', logs: [], logsBloom: `0x${'00'.repeat(256)}`, contractAddress: null, type: '0x2' }
      : null
  }
  const transport = custom({
    async request({ method, params }: { method: string; params?: any[] }) {
      switch (method) {
        case 'eth_chainId':
          return '0xaa39db'
        case 'eth_getTransactionCount':
          return `0x${state.nonce.toString(16)}`
        case 'eth_getTransactionByHash':
          return null
        case 'eth_call':
          return '0x'
        case 'eth_estimateGas':
          return '0x186a0'
        case 'eth_gasPrice':
        case 'eth_maxPriorityFeePerGas':
          return '0x5c04'
        case 'eth_getBlockByNumber':
          return { number: `0x${state.block.toString(16)}`, timestamp: '0x6af6bf90', baseFeePerGas: '0x7', hash: `0x${'bb'.repeat(32)}`, transactions: [] }
        case 'eth_getTransactionReceipt':
          return receipt(params![0])
        case 'eth_sendRawTransaction':
        case 'eth_sendRawTransactionSync': {
          const raw = params![0] as Hex
          const hash = keccak256(raw)
          if (method === 'eth_sendRawTransactionSync' && state.sync === 'refuse') throw Object.assign(new Error('connection reset'), { code: -32603 })
          state.broadcasts.push(raw)
          if (method === 'eth_sendRawTransactionSync' && state.sync === 'timeout') throw Object.assign(new Error('timed out waiting for receipt'), { code: -32002 })
          if (!state.mined.has(hash)) {
            state.mined.set(hash, { status: '0x1', block: ++state.block })
            state.nonce++
          }
          return method === 'eth_sendRawTransaction' ? hash : receipt(hash)
        }
        default:
          throw Object.assign(new Error(`unexpected ${method}`), { code: -32601 })
      }
    },
  })
  const chain = testnetChain('http://127.0.0.1:1')
  const publicClient = createPublicClient({ chain, transport, pollingInterval: 10 })
  const wallet = createWalletClient({ account: signer, chain, transport })
  return { state, publicClient, wallet }
}
function sender(n: ReturnType<typeof node>, path: string, execute = true) {
  const events: { event: string; data: any }[] = []
  const journal = new Journal<Record<string, never>>(path, 'test-scope', {})
  const tx = new TxSender(n.publicClient as any, execute ? (n.wallet as any) : undefined, execute ? signer : undefined, signer.address, journal as Journal<unknown>, (event, data) => void events.push({ event, data }))
  return { tx, journal, events, names: () => events.map((e) => e.event) }
}
const onDisk = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as { scope: string; pending: Record<string, PendingTx> }

describe('configuration', () => {
  it('reports every problem at once, each with what to set, and never echoes a key', () => {
    let caught: unknown
    try {
      laneConfig(
        { RISEX_NETWORK: 'mainnet', KEEPER_CHAIN_ID: '4153', KEEPER_EXECUTE: 'yes', KEEPER_PRIVATE_KEY: KEY, KEEPER_POLL_MS: 'fast', KEEPER_SHREDS_WS: 'https://x', KEEPER_BOOK: '0x12', RISE_RPC_URL: 'https://a.example, ftp://b' },
        { ...defaults, addresses: { KEEPER_BOOK: 'the SyntheticBook proxy' } },
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ConfigError)
    const problems = (caught as ConfigError).problems
    expect(problems).toHaveLength(8)
    const text = (caught as ConfigError).message
    for (const needle of ['RISEX_NETWORK=testnet', 'KEEPER_CHAIN_ID must be 11155931', 'mainnet keeper variable', 'neither YES nor NO', 'KEEPER_POLL_MS="fast"', 'ws:// or wss://', 'KEEPER_BOOK "0x12" is not an address: the SyntheticBook proxy', 'RISE_RPC_URL entry 2'])
      expect(text).toContain(needle)
    expect(text).not.toContain(KEY.slice(2, 20))
  })
  it('refuses a malformed key without showing it, and names a missing required address', () => {
    expect(() => laneConfig({ ...base, KEEPER_EXECUTE: 'YES', KEEPER_TESTNET_PRIVATE_KEY: 'abc123-not-a-key' }, defaults)).toThrow(/64 hex characters \(the value is not shown\)/)
    try {
      laneConfig({ ...base, KEEPER_EXECUTE: 'YES', KEEPER_TESTNET_PRIVATE_KEY: 'abc123-not-a-key' }, defaults)
    } catch (error) {
      expect((error as Error).message).not.toContain('abc123')
    }
    expect(() => laneConfig(base, { ...defaults, addresses: { KEEPER_BOOK: 'the SyntheticBook proxy' } })).toThrow(/KEEPER_BOOK is required: the SyntheticBook proxy/)
  })
  it('accepts a list of RPC URLs, a health port and an API budget', () => {
    const c = laneConfig({ ...base, RISE_RPC_URL: 'https://a.example , https://b.example', KEEPER_HEALTH_PORT: '9101', KEEPER_API_MAX_PER_10S: '40', KEEPER_FALLBACK_POLL_MS: '1500' }, defaults)
    expect(c).toMatchObject({ rpcUrls: ['https://a.example', 'https://b.example'], rpc: 'https://a.example', healthPort: 9101, apiMaxPer10s: 40, fallbackPollMs: 1500, healthHost: '127.0.0.1' })
    expect(laneConfig(base, defaults)).toMatchObject({ healthPort: null, apiMaxPer10s: 100, fallbackPollMs: 3000, maxWatched: 1000 })
  })
})

describe('RPC failover', () => {
  it('answers from the second RPC when the first is down', async () => {
    let firstHits = 0
    const dead = createServer((_req, res) => {
      firstHits++
      res.writeHead(503)
      res.end('unavailable')
    })
    const live = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const { id } = JSON.parse(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0xaa39db' }))
      })
    })
    await Promise.all([new Promise<void>((r) => dead.listen(0, '127.0.0.1', r)), new Promise<void>((r) => live.listen(0, '127.0.0.1', r))])
    const url = (s: typeof dead) => `http://127.0.0.1:${(s.address() as { port: number }).port}`
    try {
      const { publicClient } = clients(laneConfig({ ...base, RISE_RPC_URL: `${url(dead)},${url(live)}`, RISEX_API_URL: 'http://127.0.0.1:9' }, defaults))
      expect(await publicClient.getChainId()).toBe(11155931)
      expect(firstHits).toBeGreaterThan(0)
    } finally {
      dead.close()
      live.close()
    }
  }, 30_000)
})

describe('WebSocket failover', () => {
  it('polls at the fallback interval only while a configured stream is down', () => {
    expect(pollDelay({ connected: true }, 5000, 1000)).toEqual({ ms: 5000, degraded: false })
    expect(pollDelay({ connected: false }, 5000, 1000)).toEqual({ ms: 1000, degraded: true })
    // No stream configured (KEEPER_SHREDS_WS=off, or a local fork): the normal interval is the operator's choice
    expect(pollDelay(null, 5000, 1000)).toEqual({ ms: 5000, degraded: false })
    // The fallback never slows a poll that is already faster
    expect(pollDelay({ connected: false }, 1000, 3000).ms).toBe(1000)
  })
})

describe('journal', () => {
  it('is held by one process: a live pid in the lock refuses a second writer, a dead one is reclaimed', () => {
    const dir = scratch()
    const path = join(dir, 'journal.json')
    const first = new Journal(path, 'scope-a', {})
    first.save()
    // This process holds the lock, so a second writer on the same path is refused
    expect(() => new Journal(path, 'scope-a', {})).toThrow(/in use by pid/)
    const other = join(dir, 'other.json')
    writeFileSync(`${other}.lock`, '999999')
    expect(() => new Journal(other, 'scope-a', {})).not.toThrow()
    expect(readFileSync(`${other}.lock`, 'utf8')).toBe(String(process.pid))
  })
  it('refuses a journal written for another contract or signer', () => {
    const path = join(scratch(), 'journal.json')
    writeFileSync(path, JSON.stringify({ scope: 'book:11155931:0xother:0xsigner', pending: {}, state: {} }))
    let caught: unknown
    try {
      new Journal(path, 'book:11155931:0xmine:0xsigner', {})
    } catch (error) {
      caught = error
    }
    // A configuration error (exit code 2 with a readable line), not a stack trace
    expect(caught).toBeInstanceOf(ConfigError)
    expect((caught as Error).message).toMatch(/belongs to another contract or signer/)
  })
})

describe('transaction sender', () => {
  it('observe mode simulates and sends nothing', async () => {
    const n = node()
    const s = sender(n, join(scratch(), 'j.json'), false)
    expect(await s.tx.send('book', 'tendOrder', request)).toBe('observed')
    expect(n.state.broadcasts).toHaveLength(0)
    expect(s.names()).toEqual(['would_transact'])
  })
  it('journals the signed bytes before sending and clears them on the receipt', async () => {
    const n = node()
    const path = join(scratch(), 'j.json')
    const s = sender(n, path)
    expect(await s.tx.send('book', 'tendOrder', request)).toBe('confirmed')
    expect(n.state.broadcasts).toHaveLength(1)
    expect(onDisk(path).pending).toEqual({})
    expect(s.events.find((e) => e.event === 'tx_confirmed')!.data).toMatchObject({ key: 'book', description: 'tendOrder', nonce: 7 })
  })
  it('never signs a second transaction for a key that has one in flight', async () => {
    const n = node()
    n.state.sync = 'timeout'
    const path = join(scratch(), 'j.json')
    const s = sender(n, path)
    expect(await s.tx.send('book', 'tendOrder', request)).toBe('pending')
    const saved = onDisk(path).pending.book
    expect(saved.nonce).toBe(7)
    await expect(s.tx.send('book', 'tendOrder', request)).rejects.toThrow(/already pending/)
    expect(n.state.broadcasts).toHaveLength(1)
    // Another key is independent and takes the next nonce, never the one in flight
    n.state.sync = 'mine'
    n.state.mined.clear()
    expect(await s.tx.send('other', 'tendOrder', request)).toBe('confirmed')
    expect(s.events.filter((e) => e.event === 'tx_confirmed').at(-1)!.data.nonce).toBe(8)
  })
  it('after a crash between the journal write and the send, a restart resends the same bytes and never re-signs', async () => {
    const n = node()
    n.state.sync = 'refuse'
    const dir = scratch()
    const path = join(dir, 'j.json')
    const before = sender(n, path)
    // The send fails before the node accepts anything: the process is taken to have died here
    expect(await before.tx.send('book', 'tendOrder', request)).toBe('pending')
    const saved = onDisk(path).pending.book
    expect(n.state.broadcasts).toHaveLength(0)

    // Restart on a copy of the journal (the first process still holds its lock in this test)
    const restartPath = join(dir, 'restart.json')
    writeFileSync(restartPath, readFileSync(path))
    n.state.sync = 'mine'
    const after = sender(n, restartPath)
    expect(await after.tx.busy('book')).toBe(true)
    expect(n.state.broadcasts).toEqual([saved.raw])
    await expect(after.tx.send('book', 'tendOrder', request)).rejects.toThrow(/already pending/)
    // The rebroadcast mined: the next look finds the receipt, clears the entry and frees the key
    expect(await after.tx.busy('book')).toBe(false)
    expect(onDisk(restartPath).pending).toEqual({})
    expect(after.events.find((e) => e.event === 'tx_confirmed')!.data).toMatchObject({ hash: saved.hash, nonce: 7 })
    // A new action after recovery takes the next nonce
    expect(await after.tx.send('book', 'tendOrder', request)).toBe('confirmed')
    expect(after.events.filter((e) => e.event === 'tx_confirmed').at(-1)!.data.nonce).toBe(8)
    expect(n.state.broadcasts).toHaveLength(2)
  })
  it('signs with the gas floor when the estimate is below it, and the estimate plus 20% otherwise', async () => {
    const n = node()
    const s = sender(n, join(scratch(), 'j.json'))
    expect(await s.tx.send('tendOrder', 'tendOrder', request, 1_500_000n)).toBe('confirmed')
    expect(parseTransaction(n.state.broadcasts[0]).gas).toBe(1_500_000n)
    expect(await s.tx.send('other', 'tendOrder', request)).toBe('confirmed')
    // The mock node estimates 100,000
    expect(parseTransaction(n.state.broadcasts[1]).gas).toBe(120_000n)
  })
  it('drops an entry whose nonce another transaction consumed, instead of resending it forever (review M-5)', async () => {
    const n = node()
    n.state.sync = 'timeout'
    const dir = scratch()
    const path = join(dir, 'j.json')
    const s = sender(n, path)
    expect(await s.tx.send('liquidate:0xa', 'liquidate', request)).toBe('pending')
    const saved = onDisk(path).pending['liquidate:0xa']
    // Someone else sends from the same key and takes nonce 7; our bytes can never land
    n.state.mined.clear()
    n.state.nonce = 8
    const broadcastsBefore = n.state.broadcasts.length
    expect(await s.tx.busy('liquidate:0xa')).toBe(false)
    expect(onDisk(path).pending).toEqual({})
    expect(n.state.broadcasts).toHaveLength(broadcastsBefore)
    expect(s.events.find((e) => e.event === 'tx_dropped_nonce_consumed')!.data).toMatchObject({ key: 'liquidate:0xa', hash: saved.hash, nonce: 7, confirmedNonce: 8 })
    // The key is free again and the next transaction takes the next nonce, not the consumed one
    n.state.sync = 'mine'
    expect(await s.tx.send('liquidate:0xa', 'liquidate', request)).toBe('confirmed')
    expect(s.events.filter((e) => e.event === 'tx_confirmed').at(-1)!.data.nonce).toBe(8)
  })
  it('keeps an entry whose nonce has not been passed, and settles one that mined between the two reads', async () => {
    const n = node()
    n.state.sync = 'timeout'
    const path = join(scratch(), 'j.json')
    const s = sender(n, path)
    expect(await s.tx.send('tendOrder', 'tendOrder', request)).toBe('pending')
    const saved = onDisk(path).pending.tendOrder
    // The node accepted it (nonce 8 pending) but there is no receipt yet: it stays and is resent
    n.state.mined.delete(saved.hash)
    n.state.nonce = 7
    expect(await s.tx.busy('tendOrder')).toBe(true)
    expect(onDisk(path).pending.tendOrder.hash).toBe(saved.hash)
    // Now it mines: the receipt wins over the nonce check
    n.state.mined.set(saved.hash, { status: '0x1', block: 120 })
    n.state.nonce = 8
    expect(await s.tx.busy('tendOrder')).toBe(false)
    expect(s.names()).toContain('tx_confirmed')
    expect(s.names()).not.toContain('tx_dropped_nonce_consumed')
  })
  it('a transaction that mined while the process was down is settled from its receipt without a resend', async () => {
    const n = node()
    n.state.sync = 'timeout'
    const dir = scratch()
    const path = join(dir, 'j.json')
    const before = sender(n, path)
    expect(await before.tx.send('book', 'tendOrder', request)).toBe('pending')
    const saved = onDisk(path).pending.book
    n.state.mined.set(saved.hash, { status: '0x1', block: 101 })
    const restartPath = join(dir, 'restart.json')
    writeFileSync(restartPath, readFileSync(path))
    const after = sender(n, restartPath)
    expect(await after.tx.busy('book')).toBe(false)
    expect(n.state.broadcasts).toHaveLength(1)
    expect(after.names()).toContain('tx_confirmed')
  })
})

describe('one lane per key', () => {
  it('refuses a second lane on the same key while the first is alive, and reclaims a dead holder (review M-5)', () => {
    const dir = scratch()
    const addr = signer.address
    const path = acquireKeyLock(addr, 'book', dir)
    expect(readFileSync(path, 'utf8')).toBe(`${process.pid} book`)
    let caught: unknown
    try {
      acquireKeyLock(addr, 'session-key', dir)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ConfigError)
    expect((caught as ConfigError).message).toMatch(/already in use by the book lane/)
    // The lock names the address, never the key
    expect(path.toLowerCase()).toContain(addr.toLowerCase())
    expect(path).not.toContain(KEY.slice(2, 18))
    const other = privateKeyToAccount(`0x${'22'.repeat(32)}`).address
    writeFileSync(join(dir, `${other.toLowerCase()}.lock`), '999999 book')
    expect(() => acquireKeyLock(other, 'session-key', dir)).not.toThrow()
  })
})

describe('RPC rate limits', () => {
  it('recognises a 429 and a Cloudflare 1015 page, nested or not', () => {
    expect(isRateLimited({ status: 429 })).toBe(true)
    expect(isRateLimited(new Error('HTTP request failed. Status: 429'))).toBe(true)
    expect(isRateLimited({ shortMessage: 'RPC Request failed.', cause: { details: '<h1>Error 1015</h1> You are being rate limited' } })).toBe(true)
    expect(isRateLimited(new Error('execution reverted'))).toBe(false)
    expect(isRateLimited(undefined)).toBe(false)
  })
  it('backs off exponentially with jitter, caps at two minutes and clears after a clean pass', () => {
    let t = 0
    let r = 0.5
    const events: any[] = []
    const b = new RpcBackoff((event, data) => void events.push({ event, ...data }), () => t, () => r)
    expect(b.failed(new Error('execution reverted'))).toBe(false)
    expect(b.active).toBe(false)
    expect(b.failed({ status: 429 })).toBe(true)
    expect(b.waitMs()).toBe(2000)
    expect(b.failed({ status: 429 })).toBe(true)
    expect(b.waitMs()).toBe(4000)
    // Jitter spreads keepers behind one address: the same level gives 50% to 150% of the base
    r = 0
    b.failed({ status: 429 })
    r = 0.999
    for (let i = 0; i < 10; i++) b.failed({ status: 429 })
    expect(b.waitMs()).toBeLessThanOrEqual(180_000)
    expect(events.at(-1)).toMatchObject({ event: 'rpc_throttled', consecutive: 7 })
    t += 200_000
    expect(b.active).toBe(false)
    b.passed()
    b.failed({ status: 429 })
    expect(events.at(-1).consecutive).toBe(1)
  })
})

describe('API gate', () => {
  function harness(responses: (() => Response)[], maxPer10s = 3) {
    let t = 0
    const sleeps: number[] = []
    const calls: number[] = []
    const events: any[] = []
    const gate = apiGate({
      maxPer10s,
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms)
        t += ms
      },
      log: (event, data) => void events.push({ event, ...data }),
      fetcher: (async () => {
        calls.push(t)
        return (responses.shift() ?? (() => new Response('{}', { status: 200 })))()
      }) as typeof fetch,
    })
    return { gate, sleeps, calls, events, advance: (ms: number) => (t += ms) }
  }
  const throttled = (retryAfter?: string) => () => new Response('slow down', { status: 429, headers: retryAfter ? { 'retry-after': retryAfter } : {} })

  it('holds requests to the budget per 10 s', async () => {
    const h = harness([], 3)
    for (let i = 0; i < 4; i++) await h.gate.fetch('http://x/a')
    expect(h.calls).toEqual([0, 0, 0, 10_000])
    expect(h.sleeps).toEqual([10_000])
    expect(h.gate.stats).toMatchObject({ requests: 4, throttled: 0, waitedMs: 10_000 })
  })
  it('retries a throttled read after Retry-After and reports the backoff', async () => {
    const h = harness([throttled('2')])
    const res = await h.gate.fetch('http://x/v1/positions')
    expect(res.status).toBe(200)
    expect(h.calls).toEqual([0, 2000])
    expect(h.events[0]).toMatchObject({ event: 'api_throttled', status: 429, method: 'GET', backoffMs: 2000 })
    expect(h.gate.stats).toMatchObject({ throttled: 1, retries: 1 })
  })
  it('never resends a throttled order, and makes the next call wait out the backoff', async () => {
    const h = harness([throttled()])
    const res = await h.gate.fetch('http://x/v1/orders/place', { method: 'POST', body: '{}' })
    expect(res.status).toBe(429)
    expect(h.calls).toEqual([0])
    expect(h.gate.backoffMs()).toBe(1000)
    await h.gate.fetch('http://x/v1/positions')
    expect(h.calls).toEqual([0, 1000])
  })
  it('backs off exponentially without Retry-After and gives up after the retry limit', async () => {
    const h = harness([throttled(), throttled(), throttled()], 50)
    const res = await h.gate.fetch('http://x/v1/positions')
    expect(res.status).toBe(429)
    expect(h.calls).toEqual([0, 1000, 3000])
    expect(h.gate.backoffMs()).toBe(4000)
  })
  it('reads Retry-After as seconds or a date, capped at a minute', () => {
    expect(retryAfterMs('3', 0)).toBe(3000)
    expect(retryAfterMs('600', 0)).toBe(60_000)
    expect(retryAfterMs(new Date(5000).toUTCString(), 1000)).toBe(4000)
    expect(retryAfterMs('soon', 0)).toBeNull()
    expect(retryAfterMs(null, 0)).toBeNull()
  })
})

describe('health', () => {
  it('is healthy only while passes complete, the head is fresh and passes are not failing', () => {
    let t = 1_000_000_000_000
    const h = new Health({ lane: 'book', mode: 'observe', maxPassAgeMs: 45_000, now: () => t })
    expect(h.report()).toMatchObject({ status: 'starting', healthy: false })
    h.pass(100n, t / 1000, { hedge: 'none' })
    expect(h.report()).toMatchObject({ status: 'ok', healthy: true, lastPassBlock: '100', headAgeSec: 0, detail: { hedge: 'none' } })
    // The process is alive but no pass has finished for a minute: not healthy
    t += 60_000
    expect(h.report()).toMatchObject({ status: 'stale', healthy: false })
    expect(h.report().reasons[0]).toMatch(/last completed pass was 60s ago/)
    // Passes complete, but the RPC keeps serving a head that is five minutes old
    h.pass(100n, t / 1000 - 300)
    expect(h.report()).toMatchObject({ status: 'stale', healthy: false, headAgeSec: 300 })
    h.pass(101n, t / 1000)
    h.fail('RPC Request failed.')
    h.fail('RPC Request failed.')
    expect(h.report().healthy).toBe(true)
    h.fail('RPC Request failed.')
    expect(h.report()).toMatchObject({ status: 'error', healthy: false, consecutiveFailures: 3, lastError: 'RPC Request failed.' })
    h.pass(102n, t / 1000)
    expect(h.report()).toMatchObject({ status: 'ok', consecutiveFailures: 0, lastError: null })
  })
  it('a lane that never completes a pass goes from starting to stale', () => {
    let t = 0
    const h = new Health({ lane: 'session-key', mode: 'execute', maxPassAgeMs: 45_000, now: () => t })
    t = 46_000
    expect(h.report()).toMatchObject({ status: 'stale', healthy: false })
  })
  it('serves GET /health as 200 or 503 and nothing else', async () => {
    let t = 1_000_000_000_000
    const h = new Health({ lane: 'book', mode: 'observe', maxPassAgeMs: 45_000, now: () => t })
    const server = await h.serve(0)
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    try {
      expect((await fetch(`${url}/health`)).status).toBe(503)
      h.pass(5n, t / 1000)
      const ok = await fetch(`${url}/health`)
      expect(ok.status).toBe(200)
      expect(await ok.json()).toMatchObject({ status: 'ok', lane: 'book', mode: 'observe', lastPassBlock: '5' })
      expect((await fetch(`${url}/journal`)).status).toBe(404)
      expect((await fetch(`${url}/health`, { method: 'POST' })).status).toBe(404)
    } finally {
      server.close()
    }
  })
})
