import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Address } from 'viem'
import type { BookTrader } from '@dojima/book-sdk/state'
import { COUNT_FLUSH_MS, EpisodeRecorder, MAX_ATTEMPTS, openEpisodeFile, safely, throttledReport, type EpisodeLog } from './episodes'

const W = 10n ** 18n
const A = '0x00000000000000000000000000000000000000Aa' as Address
const B = '0x00000000000000000000000000000000000000bB' as Address
const BOOK = '0xb070893EC0a416AC72ddD77D226f9513B327B1f1' as Address
const ctx = { chainId: 11155931, book: BOOK, lane: 'book', route: 'market', settings: { route: 'market' }, implementation: '0x00000000000000000000000000000000000000c0' }
const row = (trader: Address, size: bigint, liquidatable: boolean | null, equity: bigint | null = W): BookTrader => ({ trader, size, entryPrice: 1800n * W, collateral: W, equity, liquidatable, waiting: 0n, filled: 0n })
const read = (block: number) => ({ block: BigInt(block), t: 1_795_000_000 + block, mark: 1800n * W, maintenanceBps: 10 })

function recorder(log: EpisodeLog = { open: [], closed: [] }, save: () => void = () => {}) {
  const saves = { n: 0 }
  const reports: { event: string; data: any }[] = []
  const clock = { t: 1_000_000 }
  const r = new EpisodeRecorder(
    log,
    ctx,
    () => {
      save()
      saves.n++
    },
    (event, data) => reports.push({ event, data }),
    () => clock.t,
  )
  return { log, saves, reports, clock, r }
}

describe('episode legs', () => {
  it('records the first read below maintenance with the previous healthy read as the lower end, and closes when healthy', () => {
    const { log, r, saves } = recorder()
    r.observe([row(A, W, false)], read(100))
    expect(saves.n).toBe(0) // a healthy read changes nothing on disk
    r.observe([row(A, W, false)], read(101))
    r.observe([row(A, W, true, 9n * W)], read(103))
    const leg = log.open[0]
    expect(leg.id).toBe(`11155931:${BOOK.toLowerCase()}:${A.toLowerCase()}:103`)
    expect(leg.first).toMatchObject({ block: '103', blockExact: false, blockAtMost: null, maintenanceBps: 10, marginBps: '50' })
    expect(leg.lastHealthyBlock).toBe('101')
    expect(leg.readGapBlocks).toBe(2)
    r.observe([row(A, W, true)], read(104)) // still below: the same leg, and the next head bounds the first read
    expect(log.open).toHaveLength(1)
    expect(leg.first.blockAtMost).toBe('104')
    r.observe([row(A, W, false)], read(105))
    expect(log.closed[0].closed).toMatchObject({ block: '105', reason: 'healthy' })
  })

  it('the recorder’s own read pinned to the head makes that head exact', () => {
    const { log, r } = recorder()
    r.observe([row(A, W, true), row(B, W, true)], read(200))
    const fresh = r.takeNew()
    expect(fresh.map((x) => [x.trader, x.block])).toEqual([
      [A, 200n],
      [B, 200n],
    ])
    expect(r.takeNew()).toEqual([])
    r.confirm(A, 200n, row(A, W, true))
    r.confirm(B, 200n, row(B, W, false)) // crossed after the head: stays inexact
    expect(log.open.map((l) => l.first.blockExact)).toEqual([true, false])
  })

  it('a failed read is unknown: it neither marks healthy, nor opens, nor closes a leg', () => {
    const { log, r } = recorder()
    r.observe([row(A, W, false)], read(100))
    r.observe([row(A, 0n, null, null)], read(101)) // readMany gave null: size reads 0, flags null
    r.observe([row(A, W, true)], read(102))
    expect(log.open[0].lastHealthyBlock).toBe('100')
    r.observe([{ ...row(A, 0n, false, 0n), waiting: null }], read(103)) // orderOf failed
    expect(log.open).toHaveLength(1)
    r.observe([row(A, 0n, false, 0n)], read(104))
    expect(log.closed[0].closed?.reason).toBe('flat')
  })

  it('closes on flat, and on a size that grew or changed side, then opens a new leg', () => {
    const { log, r } = recorder()
    r.observe([row(A, W, true), row(B, -W, true)], read(100))
    r.observe([row(A, 0n, false, 0n), row(B, -2n * W, true)], read(101))
    expect(log.closed.map((l) => [l.trader, l.closed?.reason])).toEqual([
      [A, 'flat'],
      [B, 'size-changed'],
    ])
    expect(log.open.map((l) => [l.trader, l.first.block])).toEqual([[B, '101']])
  })

  it('refusal and retry: identical refusals collapse, and a count alone is written only by the timer', () => {
    const { log, r, saves, clock } = recorder()
    r.observe([row(A, W, true)], read(100))
    r.observe([row(A, W, true)], read(101)) // the next head bounds the first read: a material change of its own
    const before = saves.n
    r.attempt(A, { fn: 'liquidate', block: 100n, outcome: 'refused', revert: 'NothingFilled' })
    expect(saves.n).toBe(before + 1) // the first refusal is material
    r.attempt(A, { fn: 'liquidate', block: 101n, outcome: 'refused', revert: 'NothingFilled' })
    r.attempt(A, { fn: 'liquidate', block: 102n, outcome: 'refused', revert: 'NothingFilled' })
    r.observe([row(A, W, true)], read(102))
    expect(saves.n).toBe(before + 1) // counts only: not written every pass
    clock.t += COUNT_FLUSH_MS
    r.observe([row(A, W, true)], read(103))
    expect(saves.n).toBe(before + 2)
    expect(log.open[0].attempts[0]).toMatchObject({ outcome: 'refused', revert: 'NothingFilled', count: 3, block: '100', lastBlock: '102' })
    r.txEvent('tx_confirmed', { key: `liquidate:${A.toLowerCase()}`, hash: '0xabc', nonce: 7, block: 104n })
    r.attempt(A, { fn: 'liquidate', block: 104n, outcome: 'confirmed', revert: null })
    expect(log.open[0].attempts[1]).toMatchObject({ outcome: 'confirmed', hash: '0xabc', nonce: 7, receiptBlock: '104' })
  })

  it('a nonce taken by another transaction is recorded as dropped, not reverted', () => {
    const { log, r } = recorder()
    r.observe([row(A, W, true)], read(100))
    r.txEvent('tx_dropped_nonce_consumed', { key: `liquidate:${A.toLowerCase()}`, hash: '0xd0', nonce: 3 })
    r.attempt(A, { fn: 'liquidate', block: 100n, outcome: 'reverted', revert: null }) // what TxSender.send returns then
    expect(log.open[0].attempts[0]).toMatchObject({ outcome: 'dropped', hash: '0xd0' })
  })

  it('caps the attempts kept per leg and says how many were dropped', () => {
    const { log, r } = recorder()
    r.observe([row(A, W, true)], read(100))
    for (let i = 0; i < MAX_ATTEMPTS + 5; i++) r.attempt(A, { fn: i % 2 ? 'liquidate' : 'liquidateToQueue', block: BigInt(100 + i), outcome: 'refused', revert: 'OrderPending' })
    expect(log.open[0].attempts).toHaveLength(MAX_ATTEMPTS)
    expect(log.open[0].attemptsDropped).toBe(5)
  })

  it('restart: a leg left open stays open while the trader is still below on the same side, and its later receipt is matched by hash', () => {
    const first = recorder()
    first.r.observe([row(A, W, true), row(B, W, true)], read(100))
    first.r.txEvent('tx_submitted', { key: `liquidate:${A.toLowerCase()}`, hash: '0xdef', nonce: 9 })
    first.r.attempt(A, { fn: 'liquidate', block: 100n, outcome: 'pending', revert: null })
    const saved: EpisodeLog = JSON.parse(JSON.stringify(first.log))
    const second = recorder(saved)
    second.r.observe([row(A, W, true), row(B, W, false)], read(120))
    expect(saved.open.map((l) => [l.trader, l.first.block])).toEqual([[A, '100']])
    expect(saved.closed.map((l) => [l.trader, l.closed?.reason])).toEqual([[B, 'restart']])
    second.r.txEvent('tx_confirmed', { key: `liquidate:${A.toLowerCase()}`, hash: '0xdef', nonce: 9, block: 121n })
    expect(saved.open[0].attempts[0]).toMatchObject({ hash: '0xdef', outcome: 'confirmed', receiptBlock: '121' })
  })

  it('restart: a leg whose trader went flat while the keeper was down is closed, not reused for a new position', () => {
    const first = recorder()
    first.r.observe([row(A, W, true)], read(100))
    const saved: EpisodeLog = JSON.parse(JSON.stringify(first.log))
    recorder(saved).r.observe([row(A, -W, true)], read(200))
    expect(saved.closed[0].closed?.reason).toBe('restart')
    expect(saved.open[0].first).toMatchObject({ block: '200', size: (-W).toString() })
  })

  it('ignores sender events of other keys (the tend) and attempts for traders with no open leg', () => {
    const { log, r, saves } = recorder()
    r.txEvent('tx_confirmed', { key: 'tend', hash: '0x1', block: 1n })
    r.attempt(A, { fn: 'liquidate', block: 1n, outcome: 'confirmed' })
    expect(saves.n).toBe(0)
    expect(log.open).toHaveLength(0)
  })
})

describe('telemetry can never stop the keeper', () => {
  it('a save that throws is reported, keeps the record, and the next save writes it', () => {
    let failing = true
    const { log, r, reports, saves } = recorder(undefined, () => {
      if (failing) throw Error('ENOSPC: no space left on device')
    })
    expect(() => r.observe([row(A, W, true)], read(100))).not.toThrow()
    expect(() => r.attempt(A, { fn: 'liquidate', block: 100n, outcome: 'confirmed' })).not.toThrow()
    expect(reports.filter((x) => x.event === 'episodes_error').map((x) => x.data.what)).toEqual(['save', 'save'])
    expect(saves.n).toBe(0)
    failing = false
    r.observe([row(A, W, true)], read(101)) // nothing new this pass, but the unsaved record is still due
    expect(saves.n).toBe(1)
    expect(log.open[0].attempts).toHaveLength(1)
  })

  it('a pass with failing telemetry still liquidates every due trader, in order', () => {
    // The lane's loop, reduced: each due trader is sent, then recorded through `safely`, as book/main.ts does
    const reports: string[] = []
    const report = (event: string) => reports.push(event)
    const r = new EpisodeRecorder({ open: [], closed: [] }, ctx, () => {
      throw Error('disk gone')
    }, report)
    // A recorder bug, not just a failed write: the guard must hold for any throw
    ;(r as any).attempt = () => {
      throw Error('bug')
    }
    const sent: string[] = []
    safely(report, 'observe', () => r.observe([row(A, W, true), row(B, W, true)], read(100)))
    for (const t of [A, B]) {
      sent.push(t) // the liquidation transaction
      safely(report, 'attempt', () => r.attempt(t, { fn: 'liquidate', block: 100n, outcome: 'confirmed' }))
    }
    expect(sent).toEqual([A, B])
    expect(reports.filter((x) => x === 'episodes_error').length).toBeGreaterThanOrEqual(3)
  })

  it('episodes_error is logged at most once a minute per kind, with the count suppressed meanwhile', () => {
    const out: { event: string; data: any }[] = []
    const clock = { t: 0 }
    const report = throttledReport((event, data) => out.push({ event, data }), 60_000, () => clock.t)
    for (let i = 0; i < 5; i++) report('episodes_error', { what: 'save', error: 'ENOSPC' })
    report('episodes_error', { what: 'observe', error: 'bug' })
    report('episodes_file_reset', { path: 'x' })
    clock.t = 60_000
    report('episodes_error', { what: 'save', error: 'ENOSPC' })
    expect(out.map((x) => [x.event, x.data.what ?? null, x.data.suppressedSinceLast ?? null])).toEqual([
      ['episodes_error', 'save', null],
      ['episodes_error', 'observe', null],
      ['episodes_file_reset', null, null],
      ['episodes_error', 'save', 4],
    ])
  })

  it('a corrupt or foreign file at start is moved aside and the recorder starts empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'episodes-'))
    const path = join(dir, 'book-episodes.json')
    const reports: string[] = []
    writeFileSync(path, '{"scope":"book-episodes:1:0xb","state":{"open":[') // a write cut short
    const f = openEpisodeFile(path, 'book-episodes:1:0xb', (e) => reports.push(e), () => 42)
    expect(f.state).toEqual({ open: [], closed: [] })
    expect(readdirSync(dir).sort()).toEqual(['book-episodes.json.corrupt-42'])
    expect(reports).toEqual(['episodes_file_reset'])
    f.state.open.push({ id: 'x' } as any)
    f.save()
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ scope: 'book-episodes:1:0xb', state: { open: [{ id: 'x' }] } })
    // read back as written; another book's file is moved aside too
    expect(openEpisodeFile(path, 'book-episodes:1:0xb', () => {}).state.open).toHaveLength(1)
    const other = openEpisodeFile(path, 'book-episodes:1:0xother', (e) => reports.push(e), () => 43)
    expect(other.state.open).toHaveLength(0)
    expect(readdirSync(dir)).toContain('book-episodes.json.corrupt-43')
  })
})
