import type { Address } from 'viem'

export type Discovery = {
  from: string
  through: string | null
  blockHash: string | null
  accounts: Address[]
}
/** A checkpoint hash anchors the cache; a changed chain invalidates it without touching pending work. */
export async function advanceDiscovery(
  previous: Discovery | undefined,
  from: bigint,
  head: bigint,
  maxBlocks: bigint,
  chunk: bigint,
  blockHash: (block: bigint) => Promise<string>,
  opened: (from: bigint, to: bigint) => Promise<Address[]>,
): Promise<{ discovery: Discovery; rewound: boolean; lagging: boolean }> {
  if (from < 0n || maxBlocks < 1n || chunk < 1n) throw Error('invalid discovery bounds')
  let state: Discovery = previous ?? {
    from: from.toString(),
    through: null,
    blockHash: null,
    accounts: [],
  }
  let rewound = false
  if (state.through !== null && BigInt(state.through) > head)
    return { discovery: state, rewound: false, lagging: true }
  if (state.from !== from.toString()) {
    state = {
      from: from.toString(),
      through: null,
      blockHash: null,
      accounts: state.accounts,
    }
    rewound = true
  }
  if (state.through !== null) {
    const checkpoint = BigInt(state.through)
    if (checkpoint > head) return { discovery: state, rewound: false, lagging: true }
    if (checkpoint < from || !state.blockHash || (await blockHash(checkpoint)) !== state.blockHash) {
      state = {
        from: from.toString(),
        through: null,
        blockHash: null,
        accounts: state.accounts,
      }
      rewound = true
    }
  }
  const start = state.through === null ? from : BigInt(state.through) + 1n
  if (start > head) return { discovery: state, rewound, lagging: false }
  const target = start + maxBlocks - 1n < head ? start + maxBlocks - 1n : head
  const before = await blockHash(target)
  const accounts = new Set(state.accounts.map((a) => a.toLowerCase() as Address))
  for (let cursor = start; cursor <= target; cursor += chunk) {
    const end = cursor + chunk - 1n < target ? cursor + chunk - 1n : target
    for (const account of await opened(cursor, end)) accounts.add(account.toLowerCase() as Address)
    if (accounts.size > 100000) throw Error('discovery account limit exceeded')
  }
  if ((await blockHash(target)) !== before) throw Error('chain changed during discovery scan')
  if (
    !rewound &&
    previous?.through !== null &&
    previous?.through !== undefined &&
    previous.blockHash &&
    (await blockHash(BigInt(previous.through))) !== previous.blockHash
  )
    throw Error('discovery checkpoint changed during scan; replay required')
  return {
    discovery: {
      from: from.toString(),
      through: target.toString(),
      blockHash: before,
      accounts: [...accounts],
    },
    rewound,
    lagging: false,
  }
}

/** A head below any prior observed head may be stale even when discovery is still catching up. */
export function headBehindWatermark(head: bigint, highestHead: string | undefined): boolean {
  return highestHead !== undefined && head < BigInt(highestHead)
}
