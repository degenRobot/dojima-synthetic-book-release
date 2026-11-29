import { bookApiUrl } from '../config/bookApi'
import { useQuery } from '@tanstack/react-query'
import { env } from '../config/env'

/**
 * The backend's simulated traders (`GET /book/sim`): a few wallets that open and close at random on the ETH
 * book so the queue has company. The page labels them wherever it shows other traders, so a visitor is not misled.
 * An unreachable backend means no labels, never an error.
 */
export async function loadSimWallets(base = env.bookApi): Promise<Set<string>> {
  return (await loadSimSummary(base)).wallets
}

/** The simulated traders' addresses (lower-cased) from a `/book/sim` body; empty for anything unexpected. */
export function simWalletsOf(body: unknown): Set<string> {
  const wallets = (body as { sim?: { wallets?: { address?: string }[] } } | undefined)?.sim?.wallets
  if (!Array.isArray(wallets)) return new Set()
  return new Set(wallets.map((w) => w?.address?.toLowerCase()).filter((a): a is string => typeof a === 'string' && a !== ''))
}

export type SimSummary = { wallets: Set<string>; count?: number }

/** The sim wallets and how many traders Dojima runs; `count` is undefined when the route does not say. */
export async function loadSimSummary(base = env.bookApi): Promise<SimSummary> {
  if (!base) return { wallets: new Set() }
  const r = await fetch(bookApiUrl(base, `/book/sim`))
  if (!r.ok) return { wallets: new Set() }
  const wallets = simWalletsOf(await r.json())
  return { wallets, count: wallets.size || undefined }
}

const NUMBER_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve']

/**
 * The note beside a return, fee or volume figure: most of the book's volume is Dojima's own bots, so the figure is not
 * a measure of outside demand. With a count it names how many; without one (route down, not configured) it still says it.
 */
export function simDisclosure(count?: number): string {
  if (count === undefined || !Number.isInteger(count) || count < 1) return 'Nearly all volume comes from simulated traders that Dojima runs.'
  return `Nearly all volume comes from ${NUMBER_WORDS[count] ?? count} simulated ${count === 1 ? 'trader' : 'traders'} that Dojima runs.`
}

const SIM_KEY = ['labs', 'sim-summary'] as const

function useSimSummary() {
  return useQuery({ queryKey: SIM_KEY, queryFn: () => loadSimSummary().catch((): SimSummary => ({ wallets: new Set() })), staleTime: 5 * 60_000, retry: false })
}

export function useSimWallets() {
  return useSimSummary().data?.wallets ?? new Set<string>()
}

/** How many simulated traders Dojima runs, once the route has said; undefined while loading or when it is down. */
export function useSimCount() {
  return useSimSummary().data?.count
}

export const isSim = (sims: Set<string>, a?: string) => !!a && sims.has(a.toLowerCase())
