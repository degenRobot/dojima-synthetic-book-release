import { getAddress, isAddress, type Address } from 'viem'
import raw from '../../../deploy/testnet.json'

/** Experiment keys as the ledger's addresses.json names its proxies. */
export type ExperimentKey = 'syntheticBook'

export type LabsAddresses = {
  chainId: number
  proxyAdmin?: Address
  proxies: Record<ExperimentKey, Address>
  risex: {
    router: Address
    accessManager: Address
    usdc?: Address
    perpsManager?: Address
    collateralManager?: Address
    oracle?: Address
  }
  /** Every other address the sibling sessions add (implementations, helpers), flattened to `path.to.key`. */
  extra: Record<string, Address>
}

/** The empty implementation every proxy pointed at when the ledger opened (11 Nov). */
export const PLACEHOLDER_IMPLEMENTATION = getAddress('0x642c94De88585eDC5248093AEAf5f937B5DF6e77')

const KNOWN = new Set(['chainId', 'proxyAdmin', 'proxies', 'risex'])

function addr(value: unknown, where: string): Address {
  if (typeof value !== 'string' || !isAddress(value)) throw new Error(`deploy/testnet.json: ${where} is not an address`)
  return getAddress(value)
}

function flatten(value: unknown, prefix: string, out: Record<string, Address>) {
  if (typeof value === 'string' && isAddress(value)) out[prefix] = getAddress(value)
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out)
}

/** Validates the ledger file. Unknown keys are kept, so a sibling adding addresses never breaks the build. */
export function parseLabsAddresses(json: unknown): LabsAddresses {
  const j = json as Record<string, any>
  if (j?.chainId !== 11155931) throw new Error(`deploy/testnet.json: chainId ${j?.chainId}, expected 11155931`)
  const extra: Record<string, Address> = {}
  for (const [k, v] of Object.entries(j)) if (!KNOWN.has(k)) flatten(v, k, extra)
  const opt = (v: unknown, w: string) => (v === undefined ? undefined : addr(v, w))
  return {
    chainId: j.chainId,
    proxyAdmin: opt(j.proxyAdmin, 'proxyAdmin'),
    proxies: {
      syntheticBook: addr(j.proxies?.syntheticBook, 'proxies.syntheticBook'),
    },
    risex: {
      router: addr(j.risex?.router, 'risex.router'),
      accessManager: addr(j.risex?.accessManager, 'risex.accessManager'),
      usdc: opt(j.risex?.usdc, 'risex.usdc'),
      perpsManager: opt(j.risex?.perpsManager, 'risex.perpsManager'),
      collateralManager: opt(j.risex?.collateralManager, 'risex.collateralManager'),
      oracle: opt(j.risex?.oracle, 'risex.oracle'),
    },
    extra,
  }
}

export const labsAddresses = parseLabsAddresses(raw)

/** A sibling-published address by its `path.in.addresses.json`, or undefined when the ledger lacks it. */
export function labsAddress(path: string): Address | undefined {
  return labsAddresses.extra[path]
}
