import type { Abi, Address, Hex, PublicClient } from 'viem'

export declare const TESTNET_CHAIN_ID: 11155931
export declare const MAX_LOG_SPAN: bigint
export declare const LEDGER_START_BLOCK: bigint
/** Block of the synthetic book's upgrade to the queue design; book events before it are the first design's. */
export declare const QUEUE_BOOK_START_BLOCK: bigint
/** RISEx's testnet ETH market: price tick, size step and minimum order, all 1e18-scaled. */
export declare const BOOK_MARKET: { marketId: 2; stepPrice: bigint; stepSize: bigint; minOrderSize: bigint; sizeDigits: number; queueFrom: bigint }
export declare const BOOK_MARKETS: Record<'ETH' | 'BTC', { marketId: number; stepPrice: bigint; stepSize: bigint; minOrderSize: bigint; sizeDigits: number; queueFrom: bigint }>
export declare const FILL_SOURCES: readonly ['queue', 'resting', 'market']
export type FillSource = (typeof FILL_SOURCES)[number]
export declare const EXPERIMENTS: readonly ['syntheticBook']
export type Experiment = (typeof EXPERIMENTS)[number]
export declare const ABIS: Record<'book', Abi>

export type ActivityKind =
  | 'open'
  | 'fund'
  | 'withdraw'
  | 'close'
  | 'liquidation'
  | 'lp'
  | 'order'
  | 'queue'
  | 'cancel'
  | 'fill'
  | 'resting'
  | 'alert'
  | 'admin'

export type LabsSource = {
  experiment: Experiment
  contract: 'book'
  address: Address
  abi: Abi
  fromBlock: bigint
  /** Books only: the RISEx market the book trades */
  market?: BookMarket
}

export type BookMarket = 'ETH' | 'BTC'

export type Activity = {
  id: string
  experiment: Experiment
  contract: LabsSource['contract']
  event: string
  block: number
  tx: Hex
  logIndex: number
  kind: ActivityKind
  label: string
  account?: Address
  actor?: Address
  amount?: string
  /** Synthetic book only: 'v0' for the first design's events (before QUEUE_BOOK_START_BLOCK), 'queue' after. */
  era?: 'v0' | 'queue'
  /** Synthetic book only: the book's market */
  market?: BookMarket
  /** `Filled` only. Integers as decimal strings: sizes and prices 1e18-scaled, PnL and fee 1e18 USD. */
  fill?: { source: FillSource; sizeDelta: string; price: string; newSize: string; realizedPnl: string; fee: string }
  /** `RestingPlaced` only: the order RISEx now holds, size and price 1e18-scaled. */
  resting?: { buy: boolean; size: string; price: string }
}

export type LabsSummary = { events: number; fills: number }

type LogLike = { address: Address; data: Hex; topics: readonly Hex[] | [Hex, ...Hex[]] | []; blockNumber: bigint | null; transactionHash: Hex | null; logIndex: number | null }

export declare function usdc6(v: bigint | number | string): string
export declare function exact(v: bigint | number | string, decimals: number): string
export declare function wad(v: bigint | number | string, digits?: number): string
export declare function labsSources(ledger: unknown): LabsSource[]
export declare function marketSources(ledger: unknown): LabsSource[]
export declare function decodeActivity(log: LogLike, source: LabsSource): Activity | undefined
export declare function compareActivity(a: Activity, b: Activity): number
export declare function scanActivity(
  client: Pick<PublicClient, 'getLogs'>,
  sources: LabsSource[],
  fromBlock: bigint,
  toBlock: bigint,
  span?: bigint,
): Promise<Activity[]>
export declare function summarize(items: Activity[]): LabsSummary
