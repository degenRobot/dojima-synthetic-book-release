import { describe, expect, it } from 'vitest'
const me = '0x0000000000000000000000000000000000000001' as const
const other = '0x0000000000000000000000000000000000000002' as const

describe('persistent account discovery', () => {
  it('advances to later ranges and invalidates orphan accounts on reorg', async () => {
    const { advanceDiscovery } = await import('./discovery')
    let revision = 0
    const hash = async (block: bigint) => `${revision}:${block}`
    const scan = async (from: bigint, to: bigint) => {
      const records =
        revision === 0
          ? ([
              [2n, me],
              [7n, other],
            ] as const)
          : ([[7n, other]] as const)
      return records.filter(([height]) => height >= from && height <= to).map(([, account]) => account)
    }
    const first = await advanceDiscovery(undefined, 1n, 10n, 5n, 2n, hash, scan)
    expect(first.discovery).toMatchObject({ through: '5', accounts: [me] })
    const second = await advanceDiscovery(first.discovery, 1n, 10n, 5n, 2n, hash, scan)
    expect(second.discovery).toMatchObject({
      through: '10',
      accounts: [me, other],
    })
    revision = 1
    const rewound = await advanceDiscovery(second.discovery, 1n, 10n, 5n, 2n, hash, scan)
    expect(rewound.rewound).toBe(true)
    expect(rewound.discovery).toMatchObject({ through: '5', accounts: [me, other] })
    const recovered = await advanceDiscovery(rewound.discovery, 1n, 10n, 5n, 2n, hash, scan)
    expect(recovered.discovery.accounts).toEqual([me, other])
  })
  it('does not commit a batch when its checkpoint changes during scanning', async () => {
    const { advanceDiscovery } = await import('./discovery')
    let calls = 0
    await expect(
      advanceDiscovery(
        undefined,
        1n,
        5n,
        5n,
        5n,
        async () => String(++calls),
        async () => [me],
      ),
    ).rejects.toThrow('chain changed')
  })
})

describe('discovery during lag', () => {
  it('preserves the cursor and watch set if an RPC head is behind the checkpoint', async () => {
    const { advanceDiscovery } = await import('./discovery')
    const saved = { from: '0', through: '100', blockHash: '0xabc', accounts: [me] }
    const result = await advanceDiscovery(
      saved,
      0n,
      99n,
      10n,
      10n,
      async () => {
        throw Error('must not look up future block')
      },
      async () => {
        throw Error('must not rescan on lag')
      },
    )
    expect(result.lagging).toBe(true)
    expect(result.discovery).toEqual(saved)
  })
})

it('a lagging head is detected while the discovery cursor is still behind', async () => {
  const { headBehindWatermark } = await import('./discovery')
  expect(headBehindWatermark(99n, '100')).toBe(true)
  expect(headBehindWatermark(100n, '100')).toBe(false)
})

it('rejects a boundary reorg between the old checkpoint and new target', async () => {
  const { advanceDiscovery } = await import('./discovery')
  const previous = { from: '1', through: '5', blockHash: 'old-5', accounts: [me] }
  let checkpointReads = 0
  const hash = async (block: bigint) =>
    block === 5n ? (++checkpointReads === 1 ? 'old-5' : 'new-5') : `block-${block}`
  await expect(advanceDiscovery(previous, 1n, 10n, 5n, 5n, hash, async () => [other])).rejects.toThrow(
    'checkpoint changed',
  )
  const replay = await advanceDiscovery(
    previous,
    1n,
    10n,
    5n,
    5n,
    async (block) => (block === 5n ? 'new-5' : `block-${block}`),
    async () => [other],
  )
  expect(replay.rewound).toBe(true)
  expect(replay.discovery.accounts).toEqual([me, other])
})
