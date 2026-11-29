import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hashTypedData, hexToBigInt, keccak256, parseTransaction, recoverAddress, recoverTypedDataAddress, type Hex } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import {
  NotAcknowledged,
  createLocalKey,
  exportLocalKey,
  hasLocalKey,
  importLocalKey,
  localKeyAddress,
  localKeyConnected,
  localKeyProvider,
  nextNonce,
  removeLocalKey,
  setKeyStorage,
  setLocalKeyConnected,
} from './localKey'

// A throwaway key made up for the test (never funded).
const KEY = `0x${'11'.repeat(32)}` as Hex
const ADDRESS = privateKeyToAccount(KEY).address

function memory() {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m }
}

/** A fake RPC: answers the reads a send needs and records raw transactions. */
function rpc() {
  const sent: Hex[] = []
  const calls: string[] = []
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    const { method, params, id } = JSON.parse(init.body)
    calls.push(method)
    const result =
      method === 'eth_chainId'
        ? '0xaa39db'
        : method === 'eth_getTransactionCount'
          ? '0x7'
          : method === 'eth_estimateGas'
            ? '0x5208'
            : method === 'eth_gasPrice' || method === 'eth_maxPriorityFeePerGas'
              ? '0x3b9aca00'
              : method === 'eth_getBlockByNumber'
                ? { baseFeePerGas: '0x1', number: '0x1' }
                : method === 'eth_sendRawTransaction'
                  ? (sent.push(params[0]), keccak256(params[0]))
                  : method === 'eth_blockNumber'
                    ? '0x10'
                    : null
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { fetchImpl, sent, calls }
}

describe('local key (testnet)', () => {
  let store: ReturnType<typeof memory>
  beforeEach(() => {
    store = memory()
    setKeyStorage(store)
  })
  afterEach(() => setKeyStorage(undefined))

  it('creates a key only after the warning is acknowledged, and keeps an existing one', () => {
    expect(() => createLocalKey({ acknowledged: false })).toThrow(NotAcknowledged)
    expect(hasLocalKey()).toBe(false)
    const a = createLocalKey({ acknowledged: true })
    expect(hasLocalKey()).toBe(true)
    expect(localKeyAddress()).toBe(a)
    expect(createLocalKey({ acknowledged: true })).toBe(a)
  })

  it('imports a key (with or without 0x), refuses junk, and removes it with the reconnect flag', () => {
    expect(() => importLocalKey(KEY, { acknowledged: false })).toThrow(NotAcknowledged)
    expect(() => importLocalKey('0x1234', { acknowledged: true })).toThrow(/64 hex/)
    expect(importLocalKey(KEY.slice(2), { acknowledged: true })).toBe(ADDRESS)
    expect(exportLocalKey()).toBe(KEY)
    setLocalKeyConnected(true)
    expect(localKeyConnected()).toBe(true)
    removeLocalKey()
    expect(hasLocalKey()).toBe(false)
    expect(localKeyAddress()).toBeUndefined()
    expect(localKeyConnected()).toBe(false)
    expect(store.m.size).toBe(0)
  })

  it('answers accounts and chain, and refuses any chain but RISE testnet', async () => {
    const p = localKeyProvider({ fetchImpl: rpc().fetchImpl })
    expect(await p.request({ method: 'eth_accounts' })).toEqual([])
    importLocalKey(KEY, { acknowledged: true })
    expect(await p.request({ method: 'eth_requestAccounts' })).toEqual([ADDRESS])
    expect(await p.request({ method: 'eth_chainId' })).toBe('0xaa39db')
    expect(await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xaa39db' }] })).toBeNull()
    await expect(p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1039' }] })).rejects.toMatchObject({ code: 4902 })
    await expect(p.request({ method: 'eth_sendTransaction', params: [{ to: ADDRESS, chainId: '0x1039' }] })).rejects.toMatchObject({ code: 4902 })
    await expect(p.request({ method: 'eth_sign', params: [ADDRESS, '0x00'] })).rejects.toMatchObject({ code: 4200 })
  })

  it('signs EIP-712 typed data for RISE testnet only: another chain or no chain id is refused', async () => {
    importLocalKey(KEY, { acknowledged: true })
    const p = localKeyProvider({ fetchImpl: rpc().fetchImpl })
    const typed = {
      domain: { name: 'Dojima', version: '1', chainId: 11155931, verifyingContract: '0x0000000000000000000000000000000000000001' },
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        Permit: [
          { name: 'account', type: 'address' },
          { name: 'nonce', type: 'uint256' },
        ],
      },
      primaryType: 'Permit',
      message: { account: ADDRESS, nonce: '1' },
    }
    const ts = (await p.request({ method: 'eth_signTypedData_v4', params: [ADDRESS, JSON.stringify(typed)] })) as Hex
    const { EIP712Domain: _d, ...types } = typed.types
    expect(await recoverTypedDataAddress({ domain: typed.domain as never, types, primaryType: 'Permit', message: typed.message as never, signature: ts })).toBe(ADDRESS)
    expect(hashTypedData({ domain: typed.domain as never, types, primaryType: 'Permit', message: typed.message as never })).toMatch(/^0x/)
    await expect(p.request({ method: 'eth_signTypedData_v4', params: [ADDRESS, JSON.stringify({ ...typed, domain: { ...typed.domain, chainId: 4153 } })] })).rejects.toMatchObject({ code: 4902 })
    // A domain with no chain id would sign for every chain.
    const { chainId: _c, ...noChain } = typed.domain
    const { chainId: _t, ...rest } = Object.fromEntries(typed.types.EIP712Domain.map((f) => [f.name, f])) as Record<string, unknown>
    await expect(
      p.request({ method: 'eth_signTypedData_v4', params: [ADDRESS, JSON.stringify({ ...typed, domain: noChain, types: { ...typed.types, EIP712Domain: Object.values(rest) } })] }),
    ).rejects.toMatchObject({ code: 4902 })
  })

  it('refuses personal_sign in either argument order: the testnet app never signs messages', async () => {
    importLocalKey(KEY, { acknowledged: true })
    const p = localKeyProvider({ fetchImpl: rpc().fetchImpl })
    const message = '0x68656c6c6f'
    await expect(p.request({ method: 'personal_sign', params: [message, ADDRESS] })).rejects.toMatchObject({ code: 4200 })
    await expect(p.request({ method: 'personal_sign', params: [ADDRESS, message] })).rejects.toMatchObject({ code: 4200 })
    // A raw 32-byte hash, the case closest to eth_sign.
    await expect(p.request({ method: 'personal_sign', params: [keccak256(message), ADDRESS] })).rejects.toMatchObject({ code: 4200 })
  })

  it('serialises concurrent sends: two at once get consecutive nonces', async () => {
    importLocalKey(KEY, { acknowledged: true })
    const r = rpc()
    const p = localKeyProvider({ fetchImpl: r.fetchImpl })
    const to = '0x0000000000000000000000000000000000000002'
    await Promise.all([0, 1, 2].map(() => p.request({ method: 'eth_sendTransaction', params: [{ from: ADDRESS, to, value: '0x0', gas: '0x5208' }] })))
    expect(r.sent.map((x) => parseTransaction(x).nonce).sort()).toEqual([7, 8, 9])
  })

  it('keeps nonces per key: a new key starts from its own pending count, and stale or refused sends stop counting', async () => {
    let clock = 1_000_000
    importLocalKey(KEY, { acknowledged: true })
    const r = rpc()
    const p = localKeyProvider({ fetchImpl: r.fetchImpl, now: () => clock })
    const to = '0x0000000000000000000000000000000000000002'
    const send = () => p.request({ method: 'eth_sendTransaction', params: [{ from: ADDRESS, to, value: '0x0', gas: '0x5208' }] })
    await send()
    await send()
    expect(parseTransaction(r.sent[1]).nonce).toBe(8)
    // Import key B: its first send uses B's pending count (7 from this node), not A's local 9.
    importLocalKey(generatePrivateKey(), { acknowledged: true })
    await send()
    expect(parseTransaction(r.sent[2]).nonce).toBe(7)
    // Sent transactions that never mined stop holding the count up after two minutes.
    await send()
    expect(parseTransaction(r.sent[3]).nonce).toBe(8)
    clock += 121_000
    await send()
    expect(parseTransaction(r.sent[4]).nonce).toBe(7)
    // A gap (a nonce the node never saw) does not carry the count past it.
    expect(nextNonce(5, [5, 6, 8])).toBe(7)
    expect(nextNonce(5, [6, 7])).toBe(5)
  })

  it('says only "That is not a valid key" for an out-of-range key, without echoing it', () => {
    // 32 bytes of 0xff is above the curve order.
    expect(() => importLocalKey('0x' + 'ff'.repeat(32), { acknowledged: true })).toThrow(/^That is not a valid key$/)
  })

  it('sends a transaction signed for RISE testnet with the pending nonce, and counts nonces up after', async () => {
    importLocalKey(KEY, { acknowledged: true })
    const r = rpc()
    const p = localKeyProvider({ fetchImpl: r.fetchImpl })
    const hash = await p.request({ method: 'eth_sendTransaction', params: [{ from: ADDRESS, to: '0x0000000000000000000000000000000000000002', value: '0x1', gas: '0x5208' }] })
    expect(hash).toBe(keccak256(r.sent[0]))
    const tx = parseTransaction(r.sent[0])
    expect(tx.chainId).toBe(11155931)
    expect(tx.nonce).toBe(7)
    expect(tx.value).toBe(1n)
    expect(await recoverAddress({ hash: keccak256(serializeUnsigned(r.sent[0])), signature: { r: tx.r!, s: tx.s!, yParity: tx.yParity! } })).toBe(ADDRESS)
    await p.request({ method: 'eth_sendTransaction', params: [{ from: ADDRESS, to: '0x0000000000000000000000000000000000000002', value: '0x0', gas: '0x5208' }] })
    expect(parseTransaction(r.sent[1]).nonce).toBe(8)
    // Reads go to the RPC unchanged.
    expect(hexToBigInt((await p.request({ method: 'eth_blockNumber' })) as Hex)).toBe(16n)
  })
})

import { serializeTransaction } from 'viem'
/** The signing payload of a signed transaction: the same fields without the signature. */
function serializeUnsigned(raw: Hex) {
  const { r: _r, s: _s, v: _v, yParity: _y, ...rest } = parseTransaction(raw)
  return serializeTransaction(rest as never)
}
