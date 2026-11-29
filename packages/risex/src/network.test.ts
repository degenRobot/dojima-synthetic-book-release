import { describe, expect, it } from 'vitest'
import { RISEX_MAINNET, RISEX_NETWORKS, RISEX_TESTNET, risexNetwork, risexNetworkByChainId } from './network'

describe('network descriptors', () => {
  it('fixes chain, API origin and RPC for mainnet and testnet', () => {
    expect(RISEX_MAINNET).toEqual({
      name: 'mainnet',
      chainId: 4153,
      apiOrigin: 'https://api.rise.trade',
      rpcUrl: 'https://rpc.risechain.com',
    })
    expect(RISEX_TESTNET).toEqual({
      name: 'testnet',
      chainId: 11155931,
      apiOrigin: 'https://api.testnet.rise.trade',
      rpcUrl: 'https://testnet.riselabs.xyz',
    })
    expect(RISEX_NETWORKS).toHaveLength(2)
    expect(Object.isFrozen(RISEX_TESTNET)).toBe(true)
  })

  it('defaults to mainnet and refuses unknown names', () => {
    expect(risexNetwork()).toBe(RISEX_MAINNET)
    expect(risexNetwork('')).toBe(RISEX_MAINNET)
    expect(risexNetwork('mainnet')).toBe(RISEX_MAINNET)
    expect(risexNetwork('testnet')).toBe(RISEX_TESTNET)
    expect(() => risexNetwork('Testnet')).toThrow(/Unknown RISEx network/)
    expect(() => risexNetwork('devnet')).toThrow(/Unknown RISEx network/)
  })

  it('looks networks up by chain ID', () => {
    expect(risexNetworkByChainId(11155931)).toBe(RISEX_TESTNET)
    expect(risexNetworkByChainId(4153)).toBe(RISEX_MAINNET)
    expect(risexNetworkByChainId(1)).toBeUndefined()
  })
})
