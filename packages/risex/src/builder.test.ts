import { describe, expect, it } from 'vitest'
import { approveBuilderHash, builderConfig } from './builder'
import { placeOrderActionHash } from './orders'

const builder = { id: 80, feePpm: 50 }

describe('builder-tagged orders', () => {
  it('rejects incomplete, fractional, out-of-range or zero configuration', () => {
    expect(builderConfig()).toBeUndefined()
    for (const fee of [undefined, '0', '-1', '0.5', '65536']) expect(() => builderConfig('3', fee)).toThrow()
    expect(() => builderConfig('', '1')).toThrow()
    expect(builderConfig('80', '50')).toEqual(builder)
  })

  it('matches the action hash for both router permit formats', () => {
    const data = 0x8000043a40e1a9b802n
    expect(placeOrderActionHash(data, { builder })).toBe(
      '0x39ebf77cb6f0f0470aeab4768b501d2ecb2e0149ea5ebe427e9e853595eed597',
    )
    expect(placeOrderActionHash(data, { builder, contractPermit: true })).toBe(
      '0x5e6856efb15ae07327e9b6c7ccb2cd3edc320f2921d7b97f3487e3d1704de26c',
    )
  })

  it('hashes builder fee approvals deterministically', () => {
    expect(approveBuilderHash(80, 50)).toMatch(/^0x[0-9a-f]{64}$/)
    expect(approveBuilderHash(80, 50)).not.toBe(approveBuilderHash(80, 0))
  })
})
