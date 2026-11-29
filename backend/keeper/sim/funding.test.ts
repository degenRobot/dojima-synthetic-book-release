import { describe, expect, it } from 'vitest'
import { DEFAULT_SIM, freshLedger, type FundingWallet } from './core'
import { DROP_AFTER_MS, fundTick, pendingFate, releaseTransfer, type FunderIO, type FundingState, type PendingStatus } from './funding'

const USDC = 10n ** 6n
const WAD = 10n ** 18n
const NOW = Date.UTC(2026, 10, 15, 12, 0)
const A = '0x0000000000000000000000000000000000000001'
const B = '0x0000000000000000000000000000000000000002'
const empty = (address: string): FundingWallet => ({ address, usdc: 0n, gas: DEFAULT_SIM.walletGas, size: 0n, waiting: 0n, equity: 0n, collateral: 0n })
const rich = { usdc: 10_000n * USDC, gas: WAD }
const quiet = () => {}

/** A fake funder: records broadcasts, answers waits and status checks from queues. */
function fakeIO(waits: ('success' | 'reverted' | null)[], status: PendingStatus = { receipt: null, known: true, confirmedNonce: 0 }) {
  const sent: string[] = []
  let nonce = 0
  const io: FunderIO = {
    broadcast: async (t) => {
      sent.push(`${t.token}:${t.to}:${t.amount}`)
      return { hash: `0xh${sent.length}`, nonce: nonce++ }
    },
    wait: async () => (waits.length ? waits.shift()! : 'success'),
    status: async () => status,
  }
  return { io, sent, setStatus: (s: PendingStatus) => (status = s) }
}

describe('fundTick', () => {
  it('a receipt that times out leaves the transfer counted and pending, and the next tick sends nothing', async () => {
    const st: FundingState = {}
    let saves = 0
    const f = fakeIO([null])
    const first = await fundTick(st, [empty(A), empty(B)], rich, DEFAULT_SIM, f.io, NOW, () => saves++, quiet)
    expect(first).toEqual({ landed: 0, blocked: true })
    expect(f.sent).toEqual([`usdc:${A}:${200n * USDC}`])
    expect(st.ledger!.usdcToday).toBe((200n * USDC).toString())
    expect(st.pendingFunding).toMatchObject({ hash: '0xh1', to: A, token: 'usdc', amount: (200n * USDC).toString() })
    expect(saves).toBeGreaterThan(0)

    // Next tick: the wallet still reads empty (the transfer has not landed), the funder holds off entirely
    const second = await fundTick(st, [empty(A), empty(B)], rich, DEFAULT_SIM, f.io, NOW + 5_000, quiet, quiet)
    expect(second).toEqual({ landed: 0, blocked: true })
    expect(f.sent).toHaveLength(1)
    expect(st.ledger!.usdcToday).toBe((200n * USDC).toString())
  })

  it('a pending transfer that confirms is cleared and stays counted; funding resumes the tick after', async () => {
    const st: FundingState = {}
    const f = fakeIO([null])
    await fundTick(st, [empty(A)], rich, DEFAULT_SIM, f.io, NOW, quiet, quiet)
    f.setStatus({ receipt: 'success', known: true, confirmedNonce: 1 })
    expect(await fundTick(st, [empty(A), empty(B)], rich, DEFAULT_SIM, f.io, NOW + 5_000, quiet, quiet)).toEqual({ landed: 1, blocked: false })
    expect(st.pendingFunding).toBeNull()
    expect(st.ledger!.usdcToday).toBe((200n * USDC).toString())
    expect(f.sent).toHaveLength(1)
    // Next tick, with A now funded, B is topped up
    await fundTick(st, [{ ...empty(A), usdc: 200n * USDC }, empty(B)], rich, DEFAULT_SIM, f.io, NOW + 10_000, quiet, quiet)
    expect(f.sent).toEqual([`usdc:${A}:${200n * USDC}`, `usdc:${B}:${200n * USDC}`])
  })

  it('a pending transfer that reverts or is dropped gives its amount back', async () => {
    for (const s of [
      { receipt: 'reverted' as const, known: true, confirmedNonce: 1 },
      { receipt: null, known: false, confirmedNonce: 1 }, // nonce taken by another transaction
    ]) {
      const st: FundingState = {}
      const f = fakeIO([null])
      await fundTick(st, [empty(A)], rich, DEFAULT_SIM, f.io, NOW, quiet, quiet)
      f.setStatus(s)
      await fundTick(st, [empty(A)], rich, DEFAULT_SIM, f.io, NOW + 5_000, quiet, quiet)
      expect(st.pendingFunding).toBeNull()
      expect(st.ledger!.usdcToday).toBe('0')
      expect(st.ledger!.usdcTotal).toBe('0')
    }
  })

  it('pending transfers count toward the daily budget, so a run of timeouts cannot pass it', async () => {
    const st: FundingState = {}
    const wallets = Array.from({ length: 8 }, (_, i) => empty(`0x${String(i + 1).padStart(40, '0')}`))
    const f = fakeIO([])
    let sent = 0
    for (let tick = 0; tick < 20; tick++) {
      // Worst case: every receipt times out and confirms a tick later, and the wallets keep reading empty (a lagging RPC)
      f.io.wait = async () => null
      f.setStatus({ receipt: 'success', known: true, confirmedNonce: 99 })
      await fundTick(st, wallets, rich, DEFAULT_SIM, f.io, NOW + tick * 5_000, quiet, quiet)
      sent = f.sent.filter((x) => x.startsWith('usdc')).length
    }
    expect(BigInt(st.ledger!.usdcToday)).toBeLessThanOrEqual(DEFAULT_SIM.dailyUsdc)
    expect(BigInt(sent) * 200n * USDC).toBeLessThanOrEqual(DEFAULT_SIM.dailyUsdc)
  })

  it('a reverted receipt in the same tick gives the amount back and carries on', async () => {
    const st: FundingState = {}
    const f = fakeIO(['reverted', 'success'])
    const r = await fundTick(st, [empty(A), empty(B)], rich, DEFAULT_SIM, f.io, NOW, quiet, quiet)
    expect(r).toEqual({ landed: 1, blocked: false })
    expect(st.ledger!.usdcToday).toBe((200n * USDC).toString())
    expect(st.pendingFunding).toBeNull()
  })

  it('a failed broadcast records nothing', async () => {
    const st: FundingState = {}
    const f = fakeIO([])
    f.io.broadcast = async () => {
      throw Error('rpc down')
    }
    expect(await fundTick(st, [empty(A)], rich, DEFAULT_SIM, f.io, NOW, quiet, quiet)).toEqual({ landed: 0, blocked: false })
    expect(st.ledger!.usdcToday).toBe('0')
    expect(st.pendingFunding ?? null).toBeNull()
  })
})

describe('pendingFate and releaseTransfer', () => {
  const p = { nonce: 4, sentAt: NOW }
  it('reads the receipt first, then the nonce, then how long the node has not seen it', () => {
    expect(pendingFate(p, { receipt: 'success', known: true, confirmedNonce: 5 }, NOW)).toBe('confirmed')
    expect(pendingFate(p, { receipt: 'reverted', known: true, confirmedNonce: 5 }, NOW)).toBe('reverted')
    expect(pendingFate(p, { receipt: null, known: true, confirmedNonce: 5 }, NOW)).toBe('dropped')
    expect(pendingFate(p, { receipt: null, known: true, confirmedNonce: 4 }, NOW + 2 * DROP_AFTER_MS)).toBe('waiting')
    expect(pendingFate(p, { receipt: null, known: false, confirmedNonce: 4 }, NOW + 60_000)).toBe('waiting')
    expect(pendingFate(p, { receipt: null, known: false, confirmedNonce: 4 }, NOW + DROP_AFTER_MS + 1)).toBe('dropped')
  })
  it('a release after midnight leaves the new day alone', () => {
    const l = { ...freshLedger('2026-11-16'), usdcTotal: '500', transfers: 2 }
    const out = releaseTransfer(l, { hash: '0x', nonce: 1, to: A, token: 'usdc', amount: '200', day: '2026-11-15', sentAt: NOW })
    expect(out).toMatchObject({ usdcToday: '0', usdcTotal: '300', transfers: 1 })
  })
})
