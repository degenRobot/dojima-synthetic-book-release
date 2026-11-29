import type { Address, Hex } from 'viem'
import { toTypedDataDomain, verifyWitnessTypes } from './eip712'
import { RISEX_TESTNET, type RisexNetwork } from './network'
import { lowestFreeSlot, type NonceSlot } from './nonces'
import { cancelOrderActionHash, packOrder, placeOrderActionHash, type OrderParams } from './orders'
import { signatureToBase64 } from './signature'
import type { Builder } from './builder'
import type {
  ApiEnvelope,
  Eip712DomainResponse,
  NonceState,
  OpenOrder,
  PerpMarket,
  PermitBody,
  PlaceOrderResponse,
  PortfolioDetails,
  SessionKeyStatusResponse,
  SystemConfig,
  TradeHistoryPage,
} from './types'

/**
 * Anything that signs EIP-712: a viem LocalAccount (a session key held in memory) or a wallet client bound to an
 * account. Typed loosely on purpose: viem's typed-data generics differ between a LocalAccount and a WalletClient.
 */
export type TypedSigner = {
  address: Address
  signTypedData(data: { domain: unknown; types: unknown; primaryType: string; message: unknown }): Promise<Hex>
}

export type RegisterSignerResult = { transaction_hash?: string; success?: boolean; [k: string]: unknown }

export const REGISTER_SIGNER_MESSAGE = 'RISEx session key'

export const registerSignerTypes = {
  RegisterSigner: [
    { name: 'account', type: 'address' },
    { name: 'signer', type: 'address' },
    { name: 'message', type: 'string' },
    { name: 'expiration', type: 'uint32' },
    { name: 'nonceAnchor', type: 'uint48' },
    { name: 'nonceBitmap', type: 'uint8' },
  ],
} as const

export const verifySignerTypes = {
  VerifySigner: [
    { name: 'account', type: 'address' },
    { name: 'nonceAnchor', type: 'uint48' },
    { name: 'nonceBitmap', type: 'uint8' },
  ],
} as const

export class RisexSessionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'RisexSessionError'
  }
}

const PERMIT_TTL_SECONDS = 60

/**
 * The session-key path of the hosted RISEx API: what a plain wallet or RISEx sub-account needs to trade with a key
 * the browser holds. The account is the trading account; `signer` is a session key registered for it. Mainnet is
 * never the default here: this client exists for the testnet showcase, and a caller must name the network. Every
 * signature checks the API's domain against that network's chain first.
 */
export class RisexSessionClient {
  private domainCache?: Promise<Eip712DomainResponse>

  constructor(
    readonly network: RisexNetwork = RISEX_TESTNET,
    readonly baseUrl: string = network.apiOrigin,
    private readonly fetcher: typeof fetch = (...a) => fetch(...a),
    private readonly expectedAuth?: Address,
  ) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.fetcher(`${this.baseUrl}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...init?.headers },
      signal: init?.signal ?? AbortSignal.timeout(15_000),
    })
    const body = (await res.json().catch(() => null)) as ApiEnvelope<T> | null
    if (!body) throw new RisexSessionError('BadResponse', `RISEx returned HTTP ${res.status} without JSON`, res.status)
    if ('error' in body) throw new RisexSessionError(body.error.code, body.error.message, res.status)
    if (!res.ok) throw new RisexSessionError('BadResponse', `RISEx returned HTTP ${res.status}`, res.status)
    return body.data
  }
  private get<T>(path: string, query?: Record<string, string>) {
    return this.request<T>(`${path}${query ? `?${new URLSearchParams(query)}` : ''}`)
  }
  private post<T>(path: string, body: unknown) {
    return this.request<T>(path, { method: 'POST', body: JSON.stringify(body) })
  }

  // ---------- Public reads ----------

  systemConfig() {
    return this.get<SystemConfig>('/v1/system/config')
  }
  eip712Domain() {
    this.domainCache ??= this.get<Eip712DomainResponse>('/v1/auth/eip712-domain').catch((e) => {
      this.domainCache = undefined
      throw e
    })
    return this.domainCache
  }
  async markets() {
    return (await this.get<{ markets: PerpMarket[] }>('/v1/markets')).markets
  }
  nonceState(account: Address) {
    return this.get<NonceState>(`/v1/nonce-state/${account}`)
  }
  portfolio(account: Address) {
    return this.get<PortfolioDetails>('/v1/portfolio/details', { account })
  }
  async openOrders(account: Address, marketId?: number) {
    const q: Record<string, string> = { account }
    if (marketId !== undefined) q.market_id = String(marketId)
    return (await this.get<{ orders: OpenOrder[] }>('/v1/orders/open', q)).orders
  }
  tradeHistory(account: Address, limit = 20) {
    return this.get<TradeHistoryPage>('/v1/trade-history', { account, page: '1', limit: String(limit) })
  }
  sessionKeyStatus(account: Address, signer: Address) {
    return this.get<SessionKeyStatusResponse>('/v1/auth/session-key-status', { account, signer })
  }
  async orderBook(marketId: number, limit = 10) {
    return this.get<{ market_id: string; bids: BookLevel[]; asks: BookLevel[] }>('/v1/orderbook', {
      market_id: String(marketId),
      limit: String(limit),
    })
  }

  // ---------- Setup ----------

  /** Testnet faucet: credits 1,000 USDC to the account's RISEx balance once per wallet and registers the account. */
  async faucet(account: Address, amount = '1000') {
    if (this.network.name !== 'testnet') throw new Error('The deposit faucet exists on RISEx testnet only')
    return this.post<Record<string, unknown>>('/v1/account/deposit', { account, amount })
  }

  /** The domain every RISEx signature uses, after checking it names this client's chain. */
  async domain() {
    const d = await this.eip712Domain()
    if (Number(d.chain_id) !== this.network.chainId)
      throw new Error(`RISEx signing domain is chain ${d.chain_id}, expected ${this.network.chainId}`)
    if (this.expectedAuth && d.verifying_contract.toLowerCase() !== this.expectedAuth.toLowerCase())
      throw new Error('RISEx authorization differs from the reviewed deployment')
    return toTypedDataDomain(d)
  }

  /**
   * Registers `key` as a session key for `account` with no gas: the account signs RegisterSigner, the key signs
   * VerifySigner, and the API relays. Both sign the current anchor and bitmap index the API reports.
   */
  async registerSigner(
    account: TypedSigner,
    key: TypedSigner,
    ttlSeconds = 24 * 3600,
    now = Math.floor(Date.now() / 1000),
  ) {
    const [domain, nonce] = await Promise.all([this.domain(), this.nonceState(account.address)])
    const nonceAnchor = Number(nonce.nonce_anchor)
    const nonceBitmap = Number(nonce.current_bitmap_index ?? 0)
    const expiration = now + ttlSeconds
    const accountSignature = await account.signTypedData({
      domain,
      types: registerSignerTypes,
      primaryType: 'RegisterSigner',
      message: {
        account: account.address,
        signer: key.address,
        message: REGISTER_SIGNER_MESSAGE,
        expiration,
        nonceAnchor,
        nonceBitmap,
      },
    })
    const signerSignature = await key.signTypedData({
      domain,
      types: verifySignerTypes,
      primaryType: 'VerifySigner',
      message: { account: account.address, nonceAnchor, nonceBitmap },
    })
    const result = await this.post<RegisterSignerResult>('/v1/auth/register-signer', {
      account: account.address,
      signer: key.address,
      message: REGISTER_SIGNER_MESSAGE,
      nonce_anchor: String(nonceAnchor),
      nonce_bitmap_index: nonceBitmap,
      expiration: String(expiration),
      account_signature: accountSignature,
      signer_signature: signerSignature,
    })
    return { ...result, expiration }
  }

  // ---------- Trading ----------

  private async permit(account: Address, key: TypedSigner, actionHash: Hex, slot?: NonceSlot): Promise<PermitBody> {
    const [domain, config, state] = await Promise.all([
      this.domain(),
      this.systemConfig(),
      slot ? undefined : this.nonceState(account),
    ])
    if (Number(config.chain.chain_id) !== this.network.chainId)
      throw new Error('RISEx system config names another chain')
    if (domain.verifyingContract?.toLowerCase() !== config.addresses.auth.toLowerCase())
      throw new Error('RISEx signing domain does not match the Authorization contract in the system config')
    if (config.is_maintenance_mode) throw new Error('RISEx is in maintenance mode')
    const s = slot ?? lowestFreeSlot(state!)
    const deadline = Math.floor(Date.now() / 1000) + PERMIT_TTL_SECONDS
    const signature = await key.signTypedData({
      domain,
      types: verifyWitnessTypes,
      primaryType: 'VerifyWitness',
      message: {
        account,
        target: config.addresses.router,
        hash: actionHash,
        nonceAnchor: s.anchor,
        nonceBitmap: s.bitmap,
        deadline,
      },
    })
    return {
      account,
      signer: key.address,
      nonce_anchor: String(s.anchor),
      nonce_bitmap_index: s.bitmap,
      deadline,
      signature: signatureToBase64(signature),
    }
  }

  /**
   * Places an order signed by a session key. `builder` tags it; leave it out for an untagged order (a builder tag
   * needs an approval the account signed with Permission.All, which a Perps-only key cannot give).
   */
  async placeOrder(
    account: Address,
    key: TypedSigner,
    order: OrderParams,
    builder?: Builder,
  ): Promise<PlaceOrderResponse> {
    const orderData = packOrder(order)
    const permit = await this.permit(account, key, placeOrderActionHash(orderData, { builder }))
    return this.post<PlaceOrderResponse>('/v1/orders/place', {
      builder_id: builder?.id ?? 0,
      builder_fee_bps: builder?.feePpm ?? 0,
      market_id: order.marketId,
      size_steps: order.sizeSteps,
      price_ticks: order.priceTicks,
      side: order.side,
      post_only: order.postOnly,
      reduce_only: order.reduceOnly,
      stp_mode: order.stpMode,
      order_type: order.orderType,
      time_in_force: order.timeInForce,
      permit,
    })
  }

  /** Cancels a resting order; `restingOrderId` is what the permit commits to, `orderId` the API's id. */
  async cancelOrder(account: Address, key: TypedSigner, marketId: number, restingOrderId: bigint, orderId: string) {
    if (restingOrderId < 0n || restingOrderId >= 1n << 40n) throw new Error('Resting order ID out of range')
    const permit = await this.permit(account, key, cancelOrderActionHash(marketId, restingOrderId))
    return this.post<{ tx_hash?: string; transaction_hash?: string; success?: boolean }>('/v1/orders/cancel', {
      market_id: marketId,
      order_id: orderId,
      permit,
    })
  }
}

export type BookLevel = { price: string; quantity: string; order_count?: number }
