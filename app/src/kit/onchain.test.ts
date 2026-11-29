import { describe, expect, it } from 'vitest'
import { PLACEHOLDER_IMPLEMENTATION, labsAddresses, parseLabsAddresses } from '../book/addresses'
import { PLACE_PERPS_ORDER, roleState, slotAddress } from './onchain'
import raw from '../../../deploy/testnet.json'

describe('labs on-chain helpers', () => {
  it('reads an address from an ERC-1967 slot word', () => {
    expect(slotAddress('0x000000000000000000000000642c94de88585edc5248093aeaf5f937b5df6e77')).toBe(PLACEHOLDER_IMPLEMENTATION)
    expect(slotAddress('0x0000000000000000000000000000000000000000000000000000000000000000')).toBeUndefined()
    expect(slotAddress(undefined)).toBeUndefined()
  })

  it('uses the router selector RISEx gates', () => {
    expect(PLACE_PERPS_ORDER).toBe('0xf22aeaaa')
  })

  it('only calls the role granted when canCall is immediate', () => {
    expect(roleState(false, false, 0)).toBe('waiting')
    expect(roleState(true, false, 3600)).toBe('delayed')
    expect(roleState(true, true, 0)).toBe('granted')
  })
})

describe('labs addresses', () => {
  it('parses the checked-in ledger copy', () => {
    expect(labsAddresses.chainId).toBe(11155931)
    expect(labsAddresses.proxies.syntheticBook).toMatch(/^0x[0-9a-fA-F]{40}$/)
  })

  it('keeps keys siblings add and rejects a wrong chain', () => {
    const extended = { ...raw, implementations: { syntheticBook: '0x642c94De88585eDC5248093AEAf5f937B5DF6e77' } }
    expect(parseLabsAddresses(extended).extra['implementations.syntheticBook']).toBe(PLACEHOLDER_IMPLEMENTATION)
    expect(() => parseLabsAddresses({ ...raw, chainId: 4153 })).toThrow(/11155931/)
    expect(() => parseLabsAddresses({ ...raw, proxies: { ...raw.proxies, syntheticBook: 'nope' } })).toThrow(/proxies.syntheticBook/)
  })
})
