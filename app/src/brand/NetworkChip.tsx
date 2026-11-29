export type ChipNetwork = 'mainnet' | 'testnet' | 'off'

/** The short label, then a detail that phones drop to keep the header on one row. */
const LABEL: Record<ChipNetwork, [string, string?]> = {
  mainnet: ['RISE mainnet'],
  testnet: ['Testnet', ' · test funds'],
  off: ['Not configured'],
}

/**
 * Which network a page acts on, in every header: green for RISE mainnet, amber for testnet. `title` can carry the
 * longer form (the chain id, say); the colour always follows `network`.
 */
export function NetworkChip({ network, title }: { network: ChipNetwork; title?: string }) {
  const [label, detail] = LABEL[network]
  return (
    <span className="net-chip" data-network={network} title={title}>
      {label}
      {detail && <span className="net-chip-detail">{detail}</span>}
    </span>
  )
}
