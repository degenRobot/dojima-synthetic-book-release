import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { erc20Abi, formatUnits, type Address } from 'viem'
import { useAccount } from 'wagmi'
import { shortAddr } from '../lib/format'
import { labsAddresses, type ExperimentKey } from '../book/addresses'
import { explorerAddress, readProxyState, testnetClient, type ProxyState } from './onchain'

export function useProxyState(key: ExperimentKey) {
  const { proxies } = labsAddresses
  return useQuery({
    queryKey: ['labs', 'proxy', key],
    queryFn: () => readProxyState(proxies[key]),
    refetchInterval: 30_000,
  })
}

export function AddrLink({ a }: { a?: Address }) {
  if (!a) return <span className="muted">—</span>
  return (
    <a className="mono" href={explorerAddress(a)} target="_blank" rel="noreferrer" title={a}>
      {shortAddr(a)} ↗
    </a>
  )
}

const ROLE_COPY: Record<ProxyState['role'], [string, string]> = {
  granted: ['good', 'Order role granted'],
  delayed: ['warn', 'Order role scheduled (execution delay)'],
  waiting: ['warn', 'Waiting for order role'],
}

export function RoleBadge({ state }: { state?: ProxyState }) {
  if (!state) return <span className="labs-badge labs-badge-muted">Reading…</span>
  const [tone, text] = ROLE_COPY[state.role]
  return <span className={`labs-badge labs-badge-${tone}`}>{text}</span>
}

/** The on-chain facts every experiment shares: proxy, implementation, admin and RISEx role 14. */
export function ProxyStatusCard({ k }: { k: ExperimentKey }) {
  const q = useProxyState(k)
  const s = q.data
  return (
    <section className="card labs-status">
      <div className="card-head">
        <h2>{{ syntheticBook: 'Synthetic book' }[k]}</h2>
        <RoleBadge state={s} />
      </div>
      {q.isError && <div className="notice notice-bad">Could not read testnet: {q.error.message}</div>}
      <dl className="labs-facts">
        <dt>Proxy</dt>
        <dd>
          <AddrLink a={labsAddresses.proxies[k]} />
        </dd>
        <dt>Implementation (ERC-1967)</dt>
        <dd>
          <AddrLink a={s?.implementation} />{' '}
          {s?.placeholder && <span className="labs-badge labs-badge-muted">empty placeholder</span>}
          {s && !s.placeholder && s.implementation && !s.implementationHasCode && (
            <span className="labs-badge labs-badge-bad">no code</span>
          )}
        </dd>
        <dt>Proxy admin</dt>
        <dd>
          <AddrLink a={s?.admin} />
        </dd>
        <dt>
          <code>hasRole(14, proxy)</code>
        </dt>
        <dd>{s ? `${s.hasRole}${s.executionDelay ? `, delay ${s.executionDelay}s` : ''}` : '…'}</dd>
        <dt>
          <code>canCall(proxy, router, placePerpsOrder)</code>
        </dt>
        <dd>{s ? `${s.canCall}${s.canCallDelay ? `, delay ${s.canCallDelay}s` : ''}` : '…'}</dd>
        <dt>Router role for placePerpsOrder</dt>
        <dd>{s ? s.routerRole.toString() : '…'}</dd>
        <dt>Block</dt>
        <dd>{s ? s.block.toString() : '…'}</dd>
      </dl>
      {s && s.role !== 'granted' && (
        <div className="notice notice-warn">
          Waiting for order role. RISEx only lets callers holding AccessManager role 14 reach{' '}
          <code>placePerpsOrder</code>; until RISE grants it to this proxy, any order the experiment forwards to the
          router reverts. Reads, deposits, lending and hook registration do not need it.
        </div>
      )}
      {s?.placeholder && (
        <div className="notice notice-bad">
          The proxy points at the empty placeholder implementation again. Every action below will revert.
        </div>
      )}
    </section>
  )
}

/** Testnet USDC held by the connected wallet and by an experiment contract. */
export function UsdcBalances({ holder, holderLabel }: { holder: Address; holderLabel: string }) {
  const { address } = useAccount()
  const usdc = labsAddresses.risex.usdc
  const q = useQuery({
    enabled: !!usdc,
    queryKey: ['labs', 'usdc', holder, address],
    queryFn: async () => {
      const decimals = await testnetClient.readContract({ address: usdc!, abi: erc20Abi, functionName: 'decimals' })
      const [h, w] = await Promise.all([
        testnetClient.readContract({ address: usdc!, abi: erc20Abi, functionName: 'balanceOf', args: [holder] }),
        address
          ? testnetClient.readContract({ address: usdc!, abi: erc20Abi, functionName: 'balanceOf', args: [address] })
          : Promise.resolve(undefined),
      ])
      return { decimals, h, w }
    },
    refetchInterval: 30_000,
  })
  const fmt = (v?: bigint) => (v === undefined || !q.data ? '—' : Number(formatUnits(v, q.data.decimals)).toLocaleString())
  return (
    <div className="labs-metrics">
      <Metric label={`${holderLabel} USDC`} value={fmt(q.data?.h)} />
      <Metric label="Your testnet USDC" value={address ? fmt(q.data?.w) : 'No wallet'} />
    </div>
  )
}

export function Metric({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="labs-metric">
      <span className="metric-label">{label}</span>
      <strong>{value}</strong>
      {sub && <span className="stat-sub">{sub}</span>}
    </div>
  )
}

export { ActionCard, type Field } from './ticket'
