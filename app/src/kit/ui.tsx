import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { TESTNET_ETH_FAUCET } from '../wallet/localKey'

/** True inside a Ticket: action components render as a bare pane instead of their own card. */
const TicketContext = createContext(false)
export const useInTicket = () => useContext(TicketContext)

/** Renders action components bare, as in a ticket pane, inside a panel (a Cancel button beside an order). */
export function Bare({ children }: { children: ReactNode }) {
  return <TicketContext.Provider value={true}>{children}</TicketContext.Provider>
}

/** A button that copies an address to the clipboard and says so for a moment, or says the copy failed. */
export function CopyAddress({ address, label = 'Copy address' }: { address: string; label?: string }) {
  const [state, setState] = useState<'copied' | 'failed'>()
  const timer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <button
      type="button"
      className="p-btn-sm"
      data-testid="copy-address"
      title={state === 'failed' ? 'The browser blocked copying: select the address and copy it by hand' : undefined}
      onClick={async () => {
        let next: 'copied' | 'failed' = 'failed'
        try {
          await navigator.clipboard.writeText(address)
          next = 'copied'
        } catch {
          // No clipboard (an insecure page, a blocked permission): say so rather than claim a copy.
        }
        setState(next)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setState(undefined), next === 'copied' ? 1200 : 3000)
      }}
    >
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed: select it below' : label}
    </button>
  )
}

/**
 * What to do when the connected address has no testnet ETH: the faucet (gas only comes from RISE's), and the address
 * to paste there. Shown under a ticket button that is disabled for want of gas, so the reason is not a dead end.
 */
export function NoGasHelp({ address }: { address: string }) {
  return (
    <div className="p-nogas" data-testid="no-gas-help">
      <p className="fine">
        Every transaction needs a little testnet ETH for gas. RISE’s faucet is free: copy your address, then paste it there.
      </p>
      <div className="lk-actions">
        <a className="p-btn-sm" href={TESTNET_ETH_FAUCET} target="_blank" rel="noreferrer" data-testid="gas-faucet-link">
          Get testnet ETH ↗
        </a>
        <CopyAddress address={address} />
      </div>
      <code className="mono p-nogas-addr">{address}</code>
    </div>
  )
}

/** Page title row: name, one line of what it does, and an optional control on the right. */
export function PageHead({ title, sub, chip, right }: { title: string; sub: string; chip?: ReactNode; right?: ReactNode }) {
  return (
    <header className="p-head">
      <div>
        <div className="p-title">
          <h1>{title}</h1>
          {chip}
        </div>
        <p>{sub}</p>
      </div>
      {right && <div className="p-head-right">{right}</div>}
    </header>
  )
}

/** A quiet status pill that links to the Details page instead of explaining in place. */
export function StatusChip({ tone, children, href = '#/home' }: { tone: 'good' | 'warn' | 'muted'; children: ReactNode; href?: string | null }) {
  if (!href)
    return (
      <span className={`p-chip p-chip-${tone}`}>
        <span className="p-chip-dot" />
        {children}
      </span>
    )
  return (
    <a className={`p-chip p-chip-${tone}`} href={href} title="How it works, and what is still pending">
      <span className="p-chip-dot" />
      {children}
    </a>
  )
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="p-stat labs-metric">
      <span className="p-stat-label">{label}</span>
      <strong>{value}</strong>
      {sub && <span className="p-stat-sub">{sub}</span>}
    </div>
  )
}

/** The headline numbers of a page, in one strip. */
export function StatRow({ children, className, testid }: { children: ReactNode; className?: string; testid?: string }) {
  return (
    <div className={`p-stats${className ? ` ${className}` : ''}`} data-testid={testid}>
      {children}
    </div>
  )
}

export function Panel({ title, right, children, testid }: { title: string; right?: ReactNode; children: ReactNode; testid?: string }) {
  return (
    <section className="p-panel" data-testid={testid}>
      <div className="p-panel-head">
        <h2>{title}</h2>
        {right}
      </div>
      {children}
    </section>
  )
}

/** Rows of label and value, for an account or pool summary. */
export function Rows({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="p-rows">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

export type TicketTab = { id: string; label: string; content: ReactNode }

/** The one place a page acts from: a card with a tab per action, like an exchange's order ticket. */
export function Ticket({ tabs, initial, active: controlled, onActive }: { tabs: TicketTab[]; initial?: string; active?: string; onActive?: (id: string) => void }) {
  const [own, setOwn] = useState(initial ?? tabs[0].id)
  const active = controlled ?? own
  const setActive = onActive ?? setOwn
  const current = tabs.find((t) => t.id === active) ?? tabs[0]
  const base = useId()
  function onKey(e: React.KeyboardEvent) {
    const i = tabs.findIndex((t) => t.id === current.id)
    const next = e.key === 'ArrowRight' ? (i + 1) % tabs.length : e.key === 'ArrowLeft' ? (i - 1 + tabs.length) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1
    if (next < 0) return
    e.preventDefault()
    setActive(tabs[next].id)
    document.getElementById(`${base}-${tabs[next].id}`)?.focus()
  }
  return (
    <aside className="p-ticket" data-testid="ticket" id="ticket">
      <div className="p-ticket-tabs" role="tablist" aria-label="Actions" onKeyDown={onKey}>
        {tabs.map((t) => (
          <button
            key={t.id}
            id={`${base}-${t.id}`}
            role="tab"
            aria-selected={t.id === current.id}
            aria-controls={`${base}-pane`}
            tabIndex={t.id === current.id ? 0 : -1}
            className={t.id === current.id ? 'active' : ''}
            onClick={() => setActive(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <TicketContext.Provider value={true}>
        <div className="p-ticket-pane" role="tabpanel" id={`${base}-pane`} aria-labelledby={`${base}-${current.id}`} key={current.id}>
          {current.content}
        </div>
      </TicketContext.Provider>
    </aside>
  )
}

/** Switch the page's ticket to a tab and bring it into view (an action button beside a position). */
export function focusTicket(set: (id: string) => void, id: string) {
  set(id)
  requestAnimationFrame(() => document.getElementById('ticket')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }))
}

/** A secondary step folded away inside a pane (a one-off approval, key setup). */
export function Fold({ title, hint, children, open = false }: { title: string; hint?: ReactNode; children: ReactNode; open?: boolean }) {
  return (
    <details className="p-fold" open={open}>
      <summary>
        <span>{title}</span>
        {hint && <em>{hint}</em>}
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      </summary>
      <div className="p-fold-body">{children}</div>
    </details>
  )
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="p-empty">
      <strong>{title}</strong>
      {children && <span>{children}</span>}
    </div>
  )
}

/** A placeholder bar while a value loads, sized like the text it replaces so nothing shifts when it lands. */
export function Skel({ w = '4.5em' }: { w?: string | number }) {
  return <span className="p-skel" style={{ width: w }} aria-label="Loading" />
}

export type PositionRow = {
  key: string
  market: ReactNode
  long: boolean
  size: string
  entry?: string
  mark?: string
  pnl?: number
  extra?: ReactNode
  action?: ReactNode
}

/** Open positions as rows: market and side, size, entry and mark, unrealised P&L, and an action at the end. */
export function Positions({ rows, empty, testid }: { rows: PositionRow[]; empty: ReactNode; testid?: string }) {
  if (!rows.length) return <p className="p-none" data-testid={testid}>{empty}</p>
  return (
    <div className="p-table-wrap" data-testid={testid}>
      <table className="p-table">
        <thead>
          <tr>
            <th>Market</th>
            <th>Size</th>
            <th>Entry</th>
            <th>Mark</th>
            <th>P&amp;L</th>
            <th aria-label="Action" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td>
                <strong>{r.market}</strong> <span className={`p-sidetag ${r.long ? 'long' : 'short'}`}>{r.long ? 'Long' : 'Short'}</span>
                {r.extra && <div className="p-sub">{r.extra}</div>}
              </td>
              <td>{r.size}</td>
              <td>{r.entry ?? '—'}</td>
              <td>{r.mark ?? '—'}</td>
              <td className={r.pnl === undefined ? '' : r.pnl >= 0 ? 'up' : 'down'}>
                {r.pnl === undefined ? '—' : `${r.pnl >= 0 ? '+' : '−'}$${Math.abs(r.pnl).toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`}
              </td>
              <td className="p-act">{r.action}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** A health bar: where the account sits between liquidation (1.00×) and comfortable. */
export function HealthBar({ value, need = 1.1 }: { value?: number; need?: number }) {
  if (value === undefined) return <Skel w={120} />
  const inf = !Number.isFinite(value) || value > 1e5
  const pct = inf ? 100 : Math.max(0, Math.min(100, ((value - 0.8) / (2.2 - 0.8)) * 100))
  const tone = inf ? 'good' : value < 1 ? 'bad' : value < need ? 'warn' : 'good'
  return (
    <div className={`p-health ${tone}`} role="meter" aria-valuemin={0} aria-valuenow={inf ? undefined : value} aria-label="Health">
      <div className="p-health-track">
        <span style={{ width: `${pct}%` }} />
        <i style={{ left: `${((1 - 0.8) / 1.4) * 100}%` }} title="Liquidation at 1.00×" />
      </div>
      <strong>{inf ? 'No debt' : `${value.toFixed(2)}×`}</strong>
    </div>
  )
}

/**
 * The one way a page asks for a wallet: a quiet line pointing at the top bar, where the only Connect button lives.
 * Action buttons beside it stay disabled and say "No wallet connected".
 */
export function WalletHint({ what }: { what?: string }) {
  return (
    <p className="p-wallet-hint" data-testid="wallet-hint">
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <rect x="1.5" y="3.5" width="13" height="10" rx="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
        <path d="M10.5 8.5h4" stroke="currentColor" strokeWidth="1.3" />
      </svg>
      Connect a wallet from the top bar{what ? ` to ${what}` : ' to continue'}.
    </p>
  )
}

/** Sub-tabs of a page that has sections at their own addresses (Credit's Lend and Borrow, the Labs sections). */
export function SubNav({ label, items, current }: { label: string; items: [href: string, title: string][]; current: string }) {
  return (
    <nav className="p-subnav" aria-label={label}>
      {items.map(([href, title]) => (
        <a key={href} href={'#' + href} aria-current={current === href ? 'page' : undefined}>
          {title}
        </a>
      ))}
    </nav>
  )
}
