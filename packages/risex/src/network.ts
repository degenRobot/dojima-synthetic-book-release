/**
 * The RISE networks this package signs for. Each one fixes the chain ID, the hosted API origin and a default RPC,
 * so a client is always pointed at one known deployment and never at an arbitrary origin or chain. Mainnet is the
 * default everywhere; testnet must be named explicitly.
 */
export type RisexNetwork = {
  readonly name: 'mainnet' | 'testnet'
  readonly chainId: number
  /** Origin of the hosted RISEx API (no trailing slash) */
  readonly apiOrigin: string
  /** Public RPC used when the caller does not pass one */
  readonly rpcUrl: string
}

export const RISEX_MAINNET: RisexNetwork = Object.freeze({
  name: 'mainnet',
  chainId: 4153,
  apiOrigin: 'https://api.rise.trade',
  rpcUrl: 'https://rpc.risechain.com',
})

export const RISEX_TESTNET: RisexNetwork = Object.freeze({
  name: 'testnet',
  chainId: 11155931,
  apiOrigin: 'https://api.testnet.rise.trade',
  rpcUrl: 'https://testnet.riselabs.xyz',
})

export const RISEX_NETWORKS: readonly RisexNetwork[] = Object.freeze([RISEX_MAINNET, RISEX_TESTNET])

/** Resolves a configured network name. Unset or empty means mainnet; anything unknown is refused. */
export function risexNetwork(name?: string | null): RisexNetwork {
  if (name === undefined || name === null || name === '') return RISEX_MAINNET
  const network = RISEX_NETWORKS.find((n) => n.name === name)
  if (!network) throw new Error(`Unknown RISEx network "${name}"; expected mainnet or testnet`)
  return network
}

/** The known network on `chainId`, or undefined */
export function risexNetworkByChainId(chainId: number): RisexNetwork | undefined {
  return RISEX_NETWORKS.find((n) => n.chainId === chainId)
}
