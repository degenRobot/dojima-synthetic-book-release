import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadSimSummary, loadSimWallets, simDisclosure, simWalletsOf } from './sim'

const A = '0xAbCdEf0000000000000000000000000000000001'
const B = '0x0000000000000000000000000000000000000002'

describe('simWalletsOf', () => {
  it('lower-cases the wallets the route lists', () => {
    expect([...simWalletsOf({ sim: { wallets: [{ address: A }, { address: B }] } })]).toEqual([A.toLowerCase(), B])
  })
  it.each([[undefined], [null], [{}], [{ sim: {} }], [{ sim: { wallets: 'x' } }], [{ sim: { wallets: [{}, null, { address: '' }] } }]])('is empty for %j', (body) => {
    expect(simWalletsOf(body).size).toBe(0)
  })
})

describe('simDisclosure', () => {
  it('names the number from the route', () => {
    expect(simDisclosure(10)).toBe('Nearly all volume comes from ten simulated traders that Dojima runs.')
    expect(simDisclosure(1)).toBe('Nearly all volume comes from one simulated trader that Dojima runs.')
    expect(simDisclosure(25)).toBe('Nearly all volume comes from 25 simulated traders that Dojima runs.')
  })
  it('still says it with no number', () => {
    for (const c of [undefined, 0, -1, 2.5, Number.NaN]) expect(simDisclosure(c)).toBe('Nearly all volume comes from simulated traders that Dojima runs.')
  })
})

describe('loadSimSummary', () => {
  afterEach(() => vi.unstubAllGlobals())
  const answer = (ok: boolean, body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok, json: async () => body })))

  it('counts the wallets from /book/sim', async () => {
    answer(true, { sim: { wallets: Array.from({ length: 10 }, (_, i) => ({ address: `0x${String(i + 1).padStart(40, '0')}` })) } })
    const s = await loadSimSummary('https://x.test')
    expect(s.count).toBe(10)
    expect(s.wallets.size).toBe(10)
    expect(fetch).toHaveBeenCalledWith('https://x.test/book/sim')
  })
  it('has no count when the route is down, unconfigured or empty', async () => {
    answer(false, {})
    expect((await loadSimSummary('https://x.test')).count).toBeUndefined()
    answer(true, { sim: { configured: false, wallets: [] } })
    expect((await loadSimSummary('https://x.test')).count).toBeUndefined()
    expect((await loadSimSummary('')).count).toBeUndefined()
  })
  it('keeps loadSimWallets as the set', async () => {
    answer(true, { sim: { wallets: [{ address: A }] } })
    expect([...(await loadSimWallets('https://x.test'))]).toEqual([A.toLowerCase()])
  })
})
