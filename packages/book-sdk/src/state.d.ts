import type { Abi, Address, Hex } from 'viem'

export declare const MULTICALL3: Address
export declare const ORDER_ROLE: bigint
export declare const ROUTER_PLACE_SELECTOR: Hex
export declare const PERPS_PLACE_SELECTOR: Hex
export declare const STATE_ABIS: Record<
  | 'perps'
  | 'collateral'
  | 'oracle'
  | 'book'
  | 'orders'
  | 'perpsRegistry'
  | 'accessManaged'
  | 'accessManager'
  | 'erc20',
  Abi
>
export declare const QUEUE_SIDE: { long: 1; short: -1; empty: 0 }

/** The slice of a viem public client the readers use. */
export type StateClient = {
  multicall(args: any): Promise<any[]>
  readContract(args: any): Promise<any>
}

export type OrderRole = {
  caller: Address
  target: Address
  selector: Hex
  authority: Address
  requiredRole: bigint | null
  allowed: boolean
  delay: number
  isMember: boolean | null
  status: 'ready' | 'delayed' | 'missing'
  ready: boolean
  reason: string
}

export type BookSuite = {
  book: Address
  marketId: number
  perps: Address
  collateral: Address
  oracle: Address
  owner: Address | null
  usdc: Address | null
  /** RISEx's OrdersManager; null if `getOrdersManager` reverted (best bid and ask then read as null) */
  orders: Address | null
  /** RISEx's AccessManager; null if unreadable (the order role then reads as null) */
  authority: Address | null
  /** The book that places this book's orders on RISEx; null for a book that places its own */
  orderRouter: Address | null
  /** RISEx's router, which the order router calls; null with `orderRouter` */
  venueRouter: Address | null
  stepSize: bigint
  stepPrice: bigint
  minOrderStep: bigint
  /** stepSize × minOrderStep: the smallest order RISEx accepts (0.1 ETH on testnet) */
  minOrderSize: bigint
  venueMaxLeverage: number
}

export type BookParams = {
  maxLongOI: bigint
  maxShortOI: bigint
  maxLeverage: number
  maintenanceBps: number
  winFeeBps: number
  liquidationRewardBps: number
  maxMidMarkBps: number
  marketSlippageBps: number
  poolCoverBps: number
  opensPaused: boolean
}

/** The queue against the resting order. Sizes are 1e18 ETH, the price 1e18 USD. */
export type BookQueue = {
  /** 1 longs waiting, -1 shorts waiting, 0 empty */
  side: number
  /** still waiting, after fills RISEx has made */
  waiting: bigint
  /** filled on RISEx since the last settlement; the next state-changing call turns it into positions */
  unsettled: bigint
  /** waiting + unsettled: the queue total the contract holds */
  total: bigint
  /** price of the resting order; 0 when none was placed */
  restingPrice: bigint
}

export type BookState = {
  params: BookParams
  totalShares: bigint
  totalCollateral: bigint
  netSize: bigint
  longOI: bigint
  shortOI: bigint
  queue: BookQueue
  /** the book's open orders on RISEx: 1 while an order rests, 0 otherwise */
  openOrders: bigint | null
  /** About when RISEx stops filling the resting order, unix seconds; 0 = never or none; null = the contract has no expiry */
  restingExpiry: bigint | null
  /** Life of the resting order in RISEx's 5-minute units; 0 = until cancelled; null = the contract has no expiry */
  restingTtlUnits: number | null
  mark: bigint | null
  index: bigint | null
  /** `midPrice()`: null while either side of RISEx's book is empty */
  mid: bigint | null
  bid: bigint | null
  ask: bigint | null
  venueSize: bigint | null
  /** venueSize − netSize − side × unsettled; nonzero only when RISEx moved the account itself */
  mirrorGap: bigint | null
  tradersPnl: bigint | null
  poolValue: bigint | null
  venueEquity: bigint | null
  venueMaintenance: bigint | null
  orderRole: OrderRole | null
}

export type BookTrader = {
  trader: Address
  size: bigint
  entryPrice: bigint
  collateral: bigint
  equity: bigint | null
  liquidatable: boolean | null
  /** signed ETH still waiting in the queue; null if unreadable */
  waiting: bigint | null
  /** signed ETH RISEx has filled for this trader that is not settled yet */
  filled: bigint | null
}

export declare function readMany(client: StateClient, contracts: unknown[], blockNumber?: bigint): Promise<any[]>
export declare function readOrderRole(
  client: StateClient,
  query: { caller: Address; target: Address; selector: Hex; authority?: Address },
  blockNumber?: bigint,
): Promise<OrderRole>
export declare function readBookSuite(client: StateClient, book: Address, blockNumber?: bigint): Promise<BookSuite>
export declare function readBook(client: StateClient, suite: BookSuite, blockNumber?: bigint): Promise<BookState>
export declare function readBookTraders(client: StateClient, suite: BookSuite, traders: Address[], blockNumber?: bigint): Promise<BookTrader[]>
export declare function jsonSafe(value: unknown): unknown
