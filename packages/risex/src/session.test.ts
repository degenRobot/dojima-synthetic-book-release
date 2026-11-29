import { describe, expect, it } from 'vitest'
import { recoverTypedDataAddress, toHex, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { verifyWitnessTypes } from './eip712'
import { RISEX_MAINNET, RISEX_TESTNET } from './network'
import { placeOrderActionHash, packOrder } from './orders'
import { RisexSessionClient, registerSignerTypes, verifySignerTypes, type TypedSigner } from './session'
import { OrderType, Side, StpMode, TimeInForce } from './types'

const auth = '0x5555555555555555555555555555555555555555' as const
const router = '0x4444444444444444444444444444444444444444' as const
const wallet = privateKeyToAccount(`0x${'0a'.repeat(32)}`)
const key = privateKeyToAccount(`0x${'0b'.repeat(32)}`)
const domain = { name: 'RISEx', version: '1', chain_id: '11155931', verifying_contract: auth }
const viemDomain = { name: 'RISEx', version: '1', chainId: 11155931, verifyingContract: auth }

type Call = { path: string; method: string; body?: any }
function fakeApi(overrides: Record<string, unknown> = {}) {
  const calls: Call[] = []
  const data: Record<string, unknown> = {
    '/v1/auth/eip712-domain': domain,
    '/v1/system/config': { chain: { chain_id: '11155931' }, addresses: { auth, router }, is_maintenance_mode: false },
    [`/v1/nonce-state/${wallet.address}`]: { nonce_anchor: '7', current_bitmap_index: 3, bitmap: '0x7' },
    '/v1/auth/register-signer': { success: true, transaction_hash: '0xabc' },
    '/v1/orders/place': { order_id: '42', transaction_hash: '0xdef' },
    '/v1/orders/cancel': { transaction_hash: '0x123' },
    '/v1/account/deposit': { ok: true },
    ...overrides,
  }
  const fetcher = (async (url: string, init?: RequestInit) => {
    const u = new URL(url)
    calls.push({
      path: u.pathname,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    })
    const d = data[u.pathname]
    if (d === undefined)
      return new Response(JSON.stringify({ error: { code: 'NotFound', message: 'Not Found' } }), { status: 404 })
    if (d instanceof Error)
      return new Response(JSON.stringify({ error: { code: 'Refused', message: d.message } }), { status: 403 })
    return new Response(JSON.stringify({ data: d }), { status: 200 })
  }) as typeof fetch
  return { client: new RisexSessionClient(RISEX_TESTNET, 'https://api.example', fetcher), calls }
}

const signer = (a: typeof wallet): TypedSigner => ({
  address: a.address,
  signTypedData: (d) => a.signTypedData(d as never),
})
const order = {
  marketId: 1,
  sizeSteps: 100,
  priceTicks: 500_000,
  side: Side.Buy,
  postOnly: true,
  reduceOnly: false,
  stpMode: StpMode.ExpireMaker,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.GTC,
}

describe('RisexSessionClient', () => {
  it('registers a session key with both signatures over the reported nonce', async () => {
    const { client, calls } = fakeApi()
    const r = await client.registerSigner(signer(wallet), signer(key), 3600, 1_000)
    expect(r.expiration).toBe(4_600)
    const body = calls.find((c) => c.path === '/v1/auth/register-signer')!.body
    expect(body).toMatchObject({
      account: wallet.address,
      signer: key.address,
      nonce_anchor: '7',
      nonce_bitmap_index: 3,
      expiration: '4600',
    })
    const accountSigner = await recoverTypedDataAddress({
      domain: viemDomain,
      types: registerSignerTypes,
      primaryType: 'RegisterSigner',
      message: {
        account: wallet.address,
        signer: key.address,
        message: body.message,
        expiration: 4600,
        nonceAnchor: 7,
        nonceBitmap: 3,
      },
      signature: body.account_signature as Hex,
    })
    expect(accountSigner).toBe(wallet.address)
    const keySigner = await recoverTypedDataAddress({
      domain: viemDomain,
      types: verifySignerTypes,
      primaryType: 'VerifySigner',
      message: { account: wallet.address, nonceAnchor: 7, nonceBitmap: 3 },
      signature: body.signer_signature as Hex,
    })
    expect(keySigner).toBe(key.address)
  })

  it('signs an untagged order permit with the key, targeting the router, base64 signature', async () => {
    const { client, calls } = fakeApi()
    const r = await client.placeOrder(wallet.address, signer(key), order)
    expect(r.order_id).toBe('42')
    const body = calls.find((c) => c.path === '/v1/orders/place')!.body
    expect(body.builder_id).toBe(0)
    expect(body.permit.signer).toBe(key.address)
    expect(body.permit.nonce_anchor).toBe('7')
    expect(body.permit.nonce_bitmap_index).toBe(3)
    const sig = toHex(Uint8Array.from(atob(body.permit.signature), (c) => c.charCodeAt(0)))
    expect((sig.length - 2) / 2).toBe(65)
    const recovered = await recoverTypedDataAddress({
      domain: viemDomain,
      types: verifyWitnessTypes,
      primaryType: 'VerifyWitness',
      message: {
        account: wallet.address,
        target: router,
        hash: placeOrderActionHash(packOrder(order), {}),
        nonceAnchor: 7,
        nonceBitmap: 3,
        deadline: body.permit.deadline,
      },
      signature: sig,
    })
    expect(recovered).toBe(key.address)
  })

  it('cancels with a permit over the resting order id', async () => {
    const { client, calls } = fakeApi()
    await client.cancelOrder(wallet.address, signer(key), 1, 120_666n, 'abc')
    expect(calls.at(-1)!.body).toMatchObject({ market_id: 1, order_id: 'abc' })
    await expect(client.cancelOrder(wallet.address, signer(key), 1, 1n << 40n, 'x')).rejects.toThrow(/out of range/)
  })

  it('refuses a domain or config on another chain, and maintenance', async () => {
    await expect(
      fakeApi({ '/v1/auth/eip712-domain': { ...domain, chain_id: '4153' } }).client.placeOrder(
        wallet.address,
        signer(key),
        order,
      ),
    ).rejects.toThrow(/expected 11155931/)
    await expect(
      fakeApi({
        '/v1/system/config': {
          chain: { chain_id: '11155931' },
          addresses: { auth, router },
          is_maintenance_mode: true,
        },
      }).client.placeOrder(wallet.address, signer(key), order),
    ).rejects.toThrow(/maintenance/)
  })

  it('surfaces API errors with their code; the faucet is testnet only', async () => {
    const { client } = fakeApi({ '/v1/account/deposit': new Error('already claimed') })
    await expect(client.faucet(wallet.address)).rejects.toMatchObject({ code: 'Refused', status: 403 })
    await expect(new RisexSessionClient(RISEX_MAINNET).faucet(wallet.address)).rejects.toThrow(/testnet only/)
  })
})
