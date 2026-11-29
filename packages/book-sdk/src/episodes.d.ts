export declare const SOURCES: readonly ['queue', 'resting', 'market']
export declare const EPISODE_EVENTS: string[]

export type EpisodeRow = {
  event: string
  block: bigint
  logIndex: number
  tx: string
  trader: string | null
  [k: string]: unknown
} | null

export type EpisodeAttempt = {
  tx: string
  block: bigint
  logIndex: number
  kind: 'market' | 'queue-match' | 'queue-wait'
  closed?: bigint
  queued?: bigint
  equity?: bigint
  reward?: bigint
  liquidator: string | null
}

export type EpisodeFill = {
  tx: string
  block: bigint
  logIndex: number
  source: 'queue' | 'resting' | 'market' | 'unknown'
  via: 'liquidate' | 'queue'
  delta: bigint
  price: bigint
  pnl: bigint
  fee: bigint
  badDebt: bigint
}

export type Episode = {
  key: string
  chainId: number
  book: string
  market: string
  trader: string
  lifecycle: { open: string; openBlock: bigint; openKnown: boolean }
  n: number
  /** Where this episode's stretch of the lifecycle starts: the previous episode's end, or the open; null if unknown */
  stretchFrom: bigint | null
  startBlock: bigint
  endBlock: bigint | null
  status: 'open' | 'partial' | 'queued' | 'completed' | 'intervened' | 'topped-up'
  sizeAtStart: bigint | null
  long: boolean | null
  sizeLeft: bigint | null
  attempts: EpisodeAttempt[]
  fills: EpisodeFill[]
  badDebt: bigint
  unattributed: bigint
  /** What closed a `topped-up` episode: the deposit (USDC, 6 decimals) */
  closedBy?: { event: 'MarginDeposited'; tx: string; amount: bigint }
}

export declare function episodeRow(r: { event: string; block: bigint | number | string; logIndex: number; tx: string; args: unknown }): EpisodeRow
export declare function deriveEpisodes(rows: EpisodeRow[], meta: { chainId: number; book: string; market: string }): Episode[]
export declare function episodeTotals(e: Episode): { closed: bigint; value: bigint; price: bigint | null; fees: bigint; pnl: bigint; reward: bigint; badDebt: bigint }
// biome-ignore lint/suspicious/noExplicitAny: a JSON-ready copy of an Episode
export declare function plainEpisode(e: Episode): Record<string, any>
