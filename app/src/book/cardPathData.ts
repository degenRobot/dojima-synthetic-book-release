import { candleRangePath, parseCandles, type SeriesPoint } from '@dojima/risex'
import { useQuery } from '@tanstack/react-query'
import { createPublicClient, http, parseAbi, type Address } from 'viem'
import type { CardModel } from '../pnl/pnlCardDraw'
import { env } from '../config/env'
import { testnetClient } from '../kit/onchain'
import { CONTEXT_SHARE, buildPath, pathInterval, straight, type PathSource } from './cardPath'
import { markSamples } from './liveMark'
import { heldFor } from './synCard'

/** What the line on the card is, said in the dialog's notes. */
export const PATH_NOTE: Record<PathSource, string> = {
  candles: 'The line is RISEx’s trade prices across the hold (testnet candles), from the entry to the exit, with a little either side drawn faintly.',
  marks: 'The line is the synthetic book’s own mark across the hold (read from chain, or as this page watched it): RISEx testnet traded too little for its candles to be used.',
  straight: 'The line runs straight from entry to exit: RISEx testnet traded too little during the hold, and this page did not watch the mark for long enough.',
}

const markAbi = parseAbi(['function markPrice() view returns (uint256)'])

/** At most this many past-block reads per card: the path is small on the card. */
export const MAX_CHAIN_READS = 60

/**
 * Past-block reads go out as one JSON-RPC batch (one HTTP request). Multicall cannot help here: it reads every call
 * at a single block, and each point is a different block. RISE testnet answers a 60-call batch in about 0.15 s.
 */
const batchClient = createPublicClient({ transport: http(env.riseTestnetRpc, { batch: { batchSize: MAX_CHAIN_READS, wait: 0 } }) })

/** Evenly spaced whole blocks from `from` to `to`, at most `n` of them. */
export function pickBlocks(from: number, to: number, n: number) {
  if (to < from || n <= 0) return []
  if (to - from + 1 <= n) return Array.from({ length: to - from + 1 }, (_, i) => from + i)
  return Array.from({ length: n }, (_, i) => Math.round(from + (i * (to - from)) / (n - 1)))
}

/**
 * The book's own mark at past blocks, read from chain: 48 points across the hold and 6 either side, at most
 * `MAX_CHAIN_READS` reads in one batched request; a failed read is skipped.
 */
async function chainMarks(book: Address, openBlock: number, endBlock: number, openedAt: number, end: number, head: number) {
  const span = Math.max(1, endBlock - openBlock)
  const at = (b: number) => openedAt + ((b - openBlock) / span) * (end - openedAt)
  const side = Math.max(3, Math.round(span * CONTEXT_SHARE))
  const inside = pickBlocks(openBlock + 1, endBlock - 1, 48)
  const before = pickBlocks(Math.max(1, openBlock - side), openBlock, 6)
  const after = pickBlocks(endBlock, Math.min(head, endBlock + side), 6)
  const blocks = [...before, ...inside, ...after].slice(0, MAX_CHAIN_READS)
  const got = await Promise.all(
    blocks.map((b) =>
      batchClient
        .readContract({ address: book, abi: markAbi, functionName: 'markPrice', blockNumber: BigInt(b) })
        .then((m) => ({ block: b, time: at(b), value: Number(m) / 1e18 }))
        .catch(() => undefined),
    ),
  )
  const ok = got.filter((g): g is { block: number; time: number; value: number } => !!g && g.value > 0)
  const strip = ({ time, value }: { time: number; value: number }): SeriesPoint => ({ time, value })
  return {
    marks: ok.filter((g) => g.block > openBlock && g.block < endBlock).map(strip),
    context: ok.filter((g) => g.block <= openBlock || g.block >= endBlock).map(strip),
  }
}

/**
 * The book's own mark over the last `seconds`, read at `n` evenly spaced past blocks in one batched request: the seed
 * for focus mode's line before this page started watching. Block times are interpolated between the head and a block
 * `seconds` back, so it is as coarse as `seconds / n` (15 s by default) and drawn apart from the live ticks.
 */
export async function recentChainMarks(book: Address, seconds = 900, n = 60): Promise<SeriesPoint[]> {
  const head = await testnetClient.getBlock()
  const headN = Number(head.number)
  const headT = Number(head.timestamp)
  // Blocks per second, from a block a guessed `seconds` back (one block a second), then the block that far back.
  const probe = Math.max(1, headN - seconds)
  const probeT = await blockTime(probe)
  const rate = headT > probeT ? (headN - probe) / (headT - probeT) : 1
  const from = Math.max(1, Math.round(headN - seconds * rate))
  const time = (b: number) => headT - (headN - b) / rate
  const got = await Promise.all(
    pickBlocks(from, headN, n).map((b) =>
      batchClient
        .readContract({ address: book, abi: markAbi, functionName: 'markPrice', blockNumber: BigInt(b) })
        .then((m) => ({ time: time(b), value: Number(m) / 1e18 }))
        .catch(() => undefined),
    ),
  )
  return got.filter((g): g is SeriesPoint => !!g && g.value > 0)
}

const blockTime = async (block: number) => Number((await testnetClient.getBlock({ blockNumber: BigInt(block) })).timestamp)

/**
 * The card with its real price path: block times for the hold, RISEx testnet candles for it (the same REST source as
 * the Trade page's chart), and the page's own mark samples as the fallback. While it loads, or when nothing usable
 * comes back, the card keeps its straight line, so it always opens.
 */
export function useCardWithPath(model: CardModel | undefined, marketId: number, book: Address | undefined) {
  const span = model?.variant?.span
  const q = useQuery({
    enabled: !!model && !!span,
    queryKey: ['labs', 'card-path', marketId, span?.openBlock, span?.endBlock ?? 'open', model?.entryPrice, span?.endBlock ? model?.exitPrice : 'live'],
    // A finished hold never changes. An open one is kept for a minute per position, so opening the card again does
    // not read the chain again; the line's end still follows the mark the card shows.
    staleTime: span?.endBlock ? Infinity : 60_000,
    gcTime: 10 * 60_000,
    retry: 1,
    queryFn: async () => {
      const openedAt = await blockTime(span!.openBlock)
      const end = span!.endBlock ? await blockTime(span!.endBlock) : Date.now() / 1000
      const hold = Math.max(60, end - openedAt)
      const interval = pathInterval(hold)
      const margin = Math.max(hold * CONTEXT_SHARE, interval.seconds * 3)
      let candles
      try {
        const r = await fetch(env.risexTestnetApi + candleRangePath(marketId, interval, openedAt - margin, end + margin), { signal: AbortSignal.timeout(8_000) })
        candles = r.ok ? parseCandles(await r.json()) : undefined
      } catch {
        candles = undefined
      }
      const base = { openedAt, end, entry: model!.entryPrice, exit: model!.exitPrice }
      const first = buildPath({ ...base, candles, interval, marks: markSamples(book) })
      if (first.source !== 'straight' || !book) return { openedAt, end, ...first }
      // RISEx traded too little and the page did not watch long enough: the book's own mark, read at past blocks.
      const head = Number(await testnetClient.getBlockNumber())
      const chain = await chainMarks(book, span!.openBlock, span!.endBlock ?? head, openedAt, end, head)
      return { openedAt, end, ...buildPath({ ...base, marks: chain.marks, marksContext: chain.context }) }
    },
  })
  if (!model) return { model: undefined, source: undefined as PathSource | undefined }
  if (!q.data) return { model, source: q.isLoading ? undefined : ('straight' as PathSource) }
  const { openedAt, end, series, context, source } = q.data
  const path = source === 'straight' ? straight(openedAt, end, model.entryPrice, model.exitPrice) : { series, context }
  // An open position's line ends at the mark the card shows now, which moves on after the path was read.
  if (!span?.endBlock && path.series.length) path.series = [...path.series.slice(0, -1), { time: Math.max(end, path.series.at(-1)!.time), value: model.exitPrice }]
  const note = PATH_NOTE[source]
  const variant = model.variant ? { ...model.variant, notes: [...model.variant.notes, note] } : undefined
  return { model: { ...model, series: path.series, context: path.context, closedAt: end, held: heldFor(end - openedAt), variant }, source }
}
