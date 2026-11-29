import type { ExperimentKey } from './addresses'
import type { RoleState } from '../kit/onchain'

/**
 * What works and what does not, per experiment. The overview cards, the status table and the gaps page are all
 * rendered from this one list; the role-14 dependent rows take the role state read live from the AccessManager.
 */
export type ShowcaseKey = 'syntheticBook'


export type Experiment = {
  key: ShowcaseKey
  /** The proxy whose role 14 matters, if the order path is on chain. */
  proxy?: ExperimentKey
  number: string
  title: string
  path: string
  pitch: string
  orderPath: 'Hosted API (session key)' | 'On-chain gateway' | 'On-chain resting order'
  worksToday: string[]
  blockedByRole: string[]
  alwaysBlocked: string[]
}

export const EXPERIMENTS: Experiment[] = [
  {
    key: 'syntheticBook',
    proxy: 'syntheticBook',
    number: '2',
    title: 'Synthetic book',
    path: '/trade/eth/synthetic',
    pitch: 'Traders match each other at the RISEx mid; whatever is left waits as one resting order on RISEx, so the pool behind the book never holds a position.',
    orderPath: 'On-chain resting order',
    worksToday: ['LP deposit and withdraw', 'Trader margin in and out', 'Open: queued behind a resting order on RISEx', 'RISEx fill settled into a position', 'Close at market'],
    blockedByRole: ['The resting order and closes at market on RISEx'],
    alwaysBlocked: ['Funding is not passed through to traders', 'A resting order can fill after the market moved, at its old price, until the keeper re-prices it'],
  },
]

export const APP_EXPERIMENTS = EXPERIMENTS

export type Works = 'yes' | 'partly' | 'no' | 'unknown'

/** Whether the experiment's order path works right now, given its proxy's live role state. */
export function worksNow(e: Experiment, role?: RoleState): Works {
  if (!e.proxy) return 'yes'
  if (!role) return 'unknown'
  if (role === 'granted') return e.alwaysBlocked.length ? 'partly' : 'yes'
  return e.worksToday.length ? 'partly' : 'no'
}

export function roleLabel(role?: RoleState): string {
  if (!role) return 'Reading role 14…'
  if (role === 'granted') return 'RISEx role 14: granted'
  if (role === 'delayed') return 'RISEx role 14: scheduled, execution delay pending'
  return 'Needs RISEx role 14: not granted'
}

/** The blocker as one line, read from the live role state where it applies. */
export function blocker(e: Experiment, role?: RoleState): string {
  if (e.proxy && role !== 'granted') return roleLabel(role)
  if (e.alwaysBlocked.length) return e.alwaysBlocked[0]
  return '—'
}

export type Gap = {
  id: string
  experiment: ShowcaseKey | 'all'
  title: string
  why: string
  /** True when the gap closes once role 14 is granted to the experiment's proxy. */
  role?: ExperimentKey
}

export const GAPS: Gap[] = [
  {
    id: 'book-stale-fill',
    experiment: 'syntheticBook',
    title: 'Synthetic book: stale resting fills',
    why: 'The resting order fills at its own price however far the market has moved, and margin is checked when an order queues, not when it fills. Only the keeper re-pricing with tendOrder guards it; a 7% move before that can leave a 20× trader bankrupt on arrival, at the pool’s cost.',
  },
  {
    id: 'book-economics',
    experiment: 'syntheticBook',
    title: 'Synthetic book economics',
    why: 'Funding is not passed through to traders, and a bankrupt trader counts at negative equity until liquidated, so an LP can withdraw just before the loss lands.',
  },
]
