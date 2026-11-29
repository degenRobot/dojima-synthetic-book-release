// The funder's side of a tick, with its I/O injected so it can be tested. A transfer counts against the daily budget
// from the moment it has a hash, and is kept in the journal as pending until a receipt settles it. While one is
// pending the funder sends nothing else, so a receipt that times out can never be followed by a second top-up for
// the same shortfall.
import type { Log } from '../shared/runtime'
import { assertTransfer, holdingOf, planFunding, recordTransfer, rollLedger, type FundingLedger, type FundingWallet, type SimConfig, type Transfer } from './core'

/** A funder transfer that has a hash and no receipt yet. Amounts as decimal strings (JSON). */
export type PendingFunding = { hash: string; nonce: number; to: string; token: 'usdc' | 'gas'; amount: string; day: string; sentAt: number }
export type FundingState = { ledger?: FundingLedger; pendingFunding?: PendingFunding | null }

/** What the chain says about a pending transfer: its receipt, whether the node knows the transaction, and the funder's mined nonce. */
export type PendingStatus = { receipt: 'success' | 'reverted' | null; known: boolean; confirmedNonce: number }
export type PendingFate = 'confirmed' | 'reverted' | 'dropped' | 'waiting'

/** A transfer the node has not seen for this long, whose nonce is still unused, is treated as dropped */
export const DROP_AFTER_MS = 600_000

export function pendingFate(p: Pick<PendingFunding, 'nonce' | 'sentAt'>, s: PendingStatus, now: number): PendingFate {
  if (s.receipt === 'success') return 'confirmed'
  if (s.receipt === 'reverted') return 'reverted'
  // The nonce went to another transaction, so this one can never land
  if (s.confirmedNonce > p.nonce) return 'dropped'
  if (!s.known && now - p.sentAt > DROP_AFTER_MS) return 'dropped'
  return 'waiting'
}

/** Takes a transfer that will never land back out of the ledger (today's count only if it is still that day). */
export function releaseTransfer(l: FundingLedger, p: PendingFunding): FundingLedger {
  const amount = BigInt(p.amount)
  const sub = (v: string) => {
    const n = BigInt(v) - amount
    return (n > 0n ? n : 0n).toString()
  }
  const sameDay = l.day === p.day
  return p.token === 'usdc'
    ? { ...l, usdcToday: sameDay ? sub(l.usdcToday) : l.usdcToday, usdcTotal: sub(l.usdcTotal), transfers: Math.max(0, l.transfers - 1) }
    : { ...l, gasToday: sameDay ? sub(l.gasToday) : l.gasToday, gasTotal: sub(l.gasTotal), transfers: Math.max(0, l.transfers - 1) }
}

export type FunderIO = {
  /** Signs and broadcasts; returns as soon as the transaction has a hash */
  broadcast(t: Transfer): Promise<{ hash: string; nonce: number }>
  /** Waits for the receipt; null when it did not arrive in time */
  wait(hash: string): Promise<'success' | 'reverted' | null>
  status(p: PendingFunding): Promise<PendingStatus>
}

export type FundingResult = { landed: number; blocked: boolean }

/**
 * One tick of funding. With a transfer pending it only checks on it: confirmed clears it, reverted or dropped also
 * releases its amount, waiting keeps the funder idle. Either way nothing new is planned in the same tick, because the
 * wallet balances were read before the check. Otherwise it plans top-ups and sends them one at a time, each checked
 * against the ledger as it stands just before signing (earlier transfers in the tick included), recorded and saved
 * as pending as soon as it has a hash. A receipt that times out ends the tick with that transfer pending.
 */
export async function fundTick(
  st: FundingState,
  wallets: FundingWallet[],
  funder: { usdc: bigint; gas: bigint },
  cfg: SimConfig,
  io: FunderIO,
  now: number,
  save: () => void,
  log: Log,
): Promise<FundingResult> {
  st.ledger = rollLedger(st.ledger, now)
  const pending = st.pendingFunding
  if (pending) {
    const fate = pendingFate(pending, await io.status(pending), now)
    if (fate === 'waiting') {
      log('sim_fund_waiting', { hash: pending.hash, to: pending.to, token: pending.token, amount: pending.amount, ageMs: now - pending.sentAt })
      return { landed: 0, blocked: true }
    }
    if (fate !== 'confirmed') st.ledger = releaseTransfer(st.ledger, pending)
    st.pendingFunding = null
    save()
    log(fate === 'confirmed' ? 'sim_fund' : 'sim_fund_released', { hash: pending.hash, to: pending.to, token: pending.token, amount: pending.amount, outcome: fate }, fate === 'confirmed' ? 'info' : 'warn')
    return { landed: fate === 'confirmed' ? 1 : 0, blocked: false }
  }
  let landed = 0
  for (const t of planFunding(wallets, st.ledger, funder, cfg)) {
    const w = wallets.find((x) => x.address === t.to)
    if (!w) continue
    const holdingAfter = (t.token === 'usdc' ? holdingOf(w) : w.gas) + t.amount
    try {
      assertTransfer(t, st.ledger, cfg, holdingAfter)
    } catch (error) {
      log('sim_limit_refused', { to: t.to, token: t.token, amount: t.amount, reason: (error as Error).message }, 'warn')
      continue
    }
    let sent: { hash: string; nonce: number }
    try {
      sent = await io.broadcast(t)
    } catch (error) {
      log('action_failed', { description: `${t.token} top-up to ${t.to}`, error: (error as Error).message })
      return { landed, blocked: false }
    }
    st.ledger = recordTransfer(st.ledger, t)
    st.pendingFunding = { hash: sent.hash, nonce: sent.nonce, to: t.to, token: t.token, amount: t.amount.toString(), day: st.ledger.day, sentAt: now }
    save()
    const receipt = await io.wait(sent.hash).catch(() => null)
    if (receipt === null) {
      log('sim_fund_pending', { hash: sent.hash, to: t.to, token: t.token, amount: t.amount, why: t.why, action: 'counted against the limits; the funder sends nothing else until a receipt settles it' }, 'warn')
      return { landed, blocked: true }
    }
    if (receipt === 'reverted') st.ledger = releaseTransfer(st.ledger, st.pendingFunding)
    else landed++
    st.pendingFunding = null
    save()
    log('sim_fund', { hash: sent.hash, to: t.to, token: t.token, amount: t.amount, why: t.why, outcome: receipt === 'success' ? 'confirmed' : 'reverted' })
  }
  return { landed, blocked: false }
}
