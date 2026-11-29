import type { Address } from 'viem'

/** Every RISEx REST response wraps its payload in `data`; errors come back as `error`. */
export type ApiEnvelope<T> = { data: T; request_id?: string } | { error: ApiErrorBody; request_id?: string }
export type ApiErrorBody = { code: string; message: string }

export type SystemConfig = {
  chain: { name: string; chain_id: string; block_time: string }
  addresses: {
    router: Address
    auth: Address
    perps_manager: Address
    fee_manager: Address
    orders_manager: Address
    collateral_manager: Address
    usdc: Address
    oracle: Address
    operator_hub: Address
  }
  is_maintenance_mode: boolean
  maintenance_message: string
}

export type Eip712DomainResponse = {
  name: string
  version: string
  chain_id: string
  verifying_contract: Address
}

export type MarketConfig = {
  name: string
  step_size: string
  step_price: string
  max_leverage: string
  min_order_size: string
  unlocked: boolean
  match_price_band: string
}

export type PerpMarket = {
  market_id: string
  config: MarketConfig
  display_name: string
  last_price: string
  mark_price: string
  index_price: string
  change_24h: string
  active: boolean
  reduce_only: boolean
  /** 24h quote volume in USDC */
  quote_volume_24h?: string
  /** Open interest in base units */
  open_interest?: string
  /** Hourly rate as a fraction */
  current_funding_rate?: string
  /** Nanoseconds since epoch */
  next_funding_time?: string
  /** crypto, commodity, stocks or index_etf */
  category?: string
}

export type NonceState = {
  nonce_anchor: string
  current_bitmap_index: number
  /** Used-slot bitmap of the current anchor, hex */
  bitmap: string
}

export type PortfolioSummary = {
  collateral_margin_balance: string
  cross_margin_balance: string
  margin_usage: string
  account_leverage: string
  in_liquidation: boolean
  free_collateral: string
  total_account_value: string
  total_notional: string
  usdc_balance: string
  total_unrealized_pnl: string
  total_initial_margin: string
  total_maintenance_margin: string
  margin_health: string
  risk_level: string
}

export type PortfolioPosition = {
  market_id: string
  market_name: string
  /** Signed base size as a decimal string */
  size: string
  side: number
  avg_entry_price: string
  mark_price: string
  leverage: string
  unrealized_pnl: string
  liquidation_price: string
  margin_mode: number
}

export type PortfolioDetails = {
  account: Address
  summary: PortfolioSummary
  positions: PortfolioPosition[]
}

/** One side of a fill, as `/v1/trade-history` reports it for an account. Times are nanoseconds. */
export type AccountTrade = {
  id: string
  market_id: string
  /** The account's own side: BUY or SELL */
  side: string
  price: string
  size: string
  /** Everything the fill charged, the builder's share included */
  fee: string
  time: string
  blockchain_data: { block_number: string; tx_hash: string; log_index: string }
  is_liquidation?: boolean
}

export type TradeHistoryPage = { trades: AccountTrade[]; has_next_page: boolean }

/** Positive `funding_payment` is paid by the account, negative is received. */
export type FundingPayment = {
  market_id: string
  funding_payment: string
  block_number: string
  block_time: string
}

export type FundingPaymentPage = { records: FundingPayment[]; has_next_page: boolean }

export enum SessionKeyStatus {
  NotExist = 0,
  Active = 1,
  Expired = 2,
  Revoked = 3,
}

export type SessionKeyStatusResponse = { status: SessionKeyStatus; status_description: string }

export enum Side {
  Buy = 0,
  Sell = 1,
}

export enum OrderType {
  Market = 0,
  Limit = 1,
}

export enum TimeInForce {
  GTC = 0,
  GTT = 1,
  FOK = 2,
  IOC = 3,
}

export enum StpMode {
  ExpireMaker = 0,
  ExpireTaker = 1,
  ExpireBoth = 2,
}

export type PermitBody = {
  account: Address
  signer: Address
  nonce_anchor: string
  nonce_bitmap_index: number
  deadline: number
  /** Base64 ECDSA signature, or an ERC-1271 envelope when supported by the relay. */
  signature: string
}

export type PlaceOrderBody = {
  builder_id: number
  builder_fee_bps: number
  market_id: number
  size_steps: number
  price_ticks: number
  side: Side
  post_only: boolean
  reduce_only: boolean
  stp_mode: StpMode
  order_type: OrderType
  time_in_force: TimeInForce
  permit: PermitBody
}

export type CancelOrderBody = {
  market_id: number
  order_id: string
  permit: PermitBody
}

/** Only the fields the keeper relies on; `resting_order_id` is what a cancel hash commits to. */
export type OpenOrder = {
  order_id: string
  resting_order_id: string | number
  market_id?: string | number
  [key: string]: unknown
}

/** The API reference names the hash `tx_hash`; older responses used `transaction_hash`. */
export type PlaceOrderResponse = {
  order_id?: string
  tx_hash?: string
  transaction_hash?: string
  [key: string]: unknown
}

export type VenueOrderStatus =
  | 'ORDER_STATUS_NONE'
  | 'ORDER_STATUS_OPEN'
  | 'ORDER_STATUS_FILLED'
  | 'ORDER_STATUS_CANCELLED'
/** `GET /v1/orders/by-id/{order_id}`: the venue's view of one order. Sizes and prices are base and quote units. */
export type VenueOrder = {
  id: string
  status: VenueOrderStatus
  sender: string
  market_id: string
  size: string
  filled_size: string
  avg_price: string
  reduce_only: boolean
  cancel_reason?: string
  block_number?: string
  tx_hash?: string
  [key: string]: unknown
}
