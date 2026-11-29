import { useId, useRef, useState, type ReactNode } from 'react'
import { formatUnits, parseUnits, type Address } from 'viem'
import { useWalletBalances } from './balances'
import { describeLabsError } from './errors'
import { explorerTestnetTx } from './onchain'
import { roleLabel } from '../book/status'
import { openWalletPicker } from '../components/Wallet'
import { NoGasHelp, WalletHint, useInTicket } from './ui'
import { simulateCall, useLabsTx, type LabsStepInput } from './wallet'

export type Balance = { value?: bigint; decimals: number; label?: string; /** Shown when the balance is zero (where to get more). */ empty?: ReactNode }

export type Field = {
  name: string
  label: string
  placeholder?: string
  initial?: string
  /** amount: a number with a token label, balance and Max. side: Long/Short. market: BTC/ETH pills. toggle: on/off. */
  kind?: 'text' | 'select' | 'amount' | 'side' | 'market' | 'toggle'
  options?: [string, string][]
  /** amount: the unit shown inside the box (USDC, ETH, shares). */
  token?: string
  /** amount: decimals used to compare with the balance and to fill Max. */
  decimals?: number
  /** amount: what the user can spend; shows under the box with a Max button, and an amount above it is refused. */
  balance?: Balance
  /** amount: may be left empty. */
  optional?: boolean
  /** amount: the reason shown when the amount is above `balance` (default "Not enough <token>"). */
  over?: string
  hint?: ReactNode
}

type Built = LabsStepInput[] | string
export type ReviewLine = [string, ReactNode]

const NUMBER = /^\d*\.?\d+$/

function trimDecimals(v: string) {
  return v.includes('.') ? v.replace(/\.?0+$/, '') : v
}

/** A field's own reason the form cannot be sent yet (empty, not a number, more than the balance). */
export function fieldProblem(f: Field, raw: string): string | undefined {
  if (f.kind !== 'amount') return undefined
  const v = raw.trim()
  if (!v) return f.optional ? undefined : `Enter ${f.label.toLowerCase()}`
  if (!NUMBER.test(v)) return `${f.label}: enter a number`
  const decimals = f.decimals ?? 6
  const frac = v.split('.')[1]
  if (frac && frac.length > decimals) return `${f.label}: at most ${decimals} decimals`
  const n = parseUnits(v, decimals)
  if (n === 0n) return f.optional ? undefined : `Enter ${f.label.toLowerCase()}`
  if (f.balance?.value !== undefined && n > f.balance.value) return f.over ?? `Not enough ${f.token ?? ''}`.trim()
  return undefined
}

function AmountInput({ f, value, onChange }: { f: Field; value: string; onChange: (v: string) => void }) {
  const id = useId()
  const b = f.balance
  const bad = !!value.trim() && !!fieldProblem(f, value)
  return (
    <div className={`p-amount${bad ? ' bad' : ''}`}>
      <label htmlFor={id}>{f.label}</label>
      <div className="p-amount-row">
        <input
          id={id}
          value={value}
          inputMode="decimal"
          autoComplete="off"
          placeholder={f.placeholder ?? '0'}
          aria-invalid={bad || undefined}
          onChange={(e) => onChange(e.target.value.replace(',', '.').replace(/[^\d.]/g, ''))}
        />
        {f.token && <span className="p-token">{f.token}</span>}
      </div>
      {(b || f.hint) && (
        <div className="p-amount-foot">
          {b ? (
            <>
              <span>
                {b.label ?? 'Balance'}{' '}
                {b.value === undefined ? <span className="p-skel p-skel-inline" /> : Number(formatUnits(b.value, b.decimals)).toLocaleString('en-US', { maximumFractionDigits: 4 })}
              </span>
              {b.value === 0n && b.empty}
              {b.value !== undefined && b.value > 0n && (
                <button type="button" className="p-max" onClick={() => onChange(trimDecimals(formatUnits(b.value!, b.decimals)))}>
                  Max
                </button>
              )}
            </>
          ) : (
            <span>{f.hint}</span>
          )}
        </div>
      )}
      {b && f.hint && <div className="p-amount-hint">{f.hint}</div>}
    </div>
  )
}

export function SideToggle({ value, onChange }: { value: string; onChange: (v: 'buy' | 'sell') => void }) {
  return (
    <div className="p-side" role="radiogroup" aria-label="Side">
      <button type="button" role="radio" aria-checked={value !== 'sell'} className={value !== 'sell' ? 'long' : ''} onClick={() => onChange('buy')}>
        Long
      </button>
      <button type="button" role="radio" aria-checked={value === 'sell'} className={value === 'sell' ? 'short' : ''} onClick={() => onChange('sell')}>
        Short
      </button>
    </div>
  )
}

export const MARKETS: [string, string][] = [
  ['1', 'BTC'],
  ['2', 'ETH'],
]

export function MarketPills({ value, onChange, options = MARKETS }: { value: string; onChange: (v: string) => void; options?: [string, string][] }) {
  return (
    <div className="p-pills" role="radiogroup" aria-label="Market">
      {options.map(([id, name]) => (
        <button key={id} type="button" role="radio" aria-checked={value === id} className={value === id ? 'active' : ''} onClick={() => onChange(id)}>
          {name}-PERP
        </button>
      ))}
    </div>
  )
}

export function Toggle({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (v: boolean) => void; hint?: ReactNode }) {
  return (
    <label className="p-toggle">
      <span>
        {label}
        {hint && <em>{hint}</em>}
      </span>
      <input type="checkbox" role="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="p-switch" aria-hidden="true" />
    </label>
  )
}

export function FieldInput({ f, value, onChange }: { f: Field; value: string; onChange: (v: string) => void }) {
  if (f.kind === 'amount') return <AmountInput f={f} value={value} onChange={onChange} />
  if (f.kind === 'side') return <SideToggle value={value} onChange={onChange} />
  if (f.kind === 'market') return <MarketPills value={value} onChange={onChange} options={f.options} />
  if (f.kind === 'toggle') return <Toggle label={f.label} hint={f.hint} checked={value === 'yes'} onChange={(on) => onChange(on ? 'yes' : 'no')} />
  return (
    <label className="labs-field">
      <span>{f.label}</span>
      {f.kind === 'select' ? (
        <select value={value} onChange={(e) => onChange(e.target.value)}>
          {f.options!.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      ) : (
        <input value={value} placeholder={f.placeholder} onChange={(e) => onChange(e.target.value)} />
      )}
    </label>
  )
}

/** Lines under the inputs that say what the action does in numbers before it is signed. */
export function Review({ lines }: { lines?: ReviewLine[] | null }) {
  if (!lines?.length) return null
  return (
    <dl className="p-review" data-testid="review">
      {lines.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Under the Connect button: no test USDC is not a dead end either. */
function ConnectHint() {
  return (
    <p className="p-hint" data-testid="wallet-hint">
      This is RISE testnet: test USDC is free. <a href="#/faucet">Get test USDC</a> once connected, or the Deposit button gets it for you.
    </p>
  )
}

/**
 * One action in a ticket pane. `build` turns the form into transaction steps; return a string to show why it
 * cannot run. `check` gives a reason to keep the button disabled while typing (the button then says it), and
 * `review` lists what the action will do. Every send is simulated first, then confirmed with a receipt.
 */
export function ActionCard({
  title,
  description,
  fields,
  build,
  check,
  review,
  blocked,
  needsRole,
  roleGranted,
  submit = 'Send',
  onDeployed,
  onDone,
  heading,
  values: controlled,
  onValues,
  testid,
  connect,
  reviewSummary,
  children,
}: {
  title: string
  description?: ReactNode
  fields: Field[]
  build: (v: Record<string, string>) => Built | Promise<Built>
  check?: (v: Record<string, string>) => string | undefined
  review?: (v: Record<string, string>) => ReviewLine[] | null | undefined
  blocked?: string
  needsRole?: boolean
  roleGranted?: boolean
  submit?: string
  onDeployed?: (a: Address) => void
  onDone?: () => void
  heading?: boolean
  /** Lift the form state (a page that shows the same values elsewhere). */
  values?: Record<string, string>
  onValues?: (v: Record<string, string>) => void
  testid?: string
  /**
   * Without a wallet, offer a working "Connect wallet" button (it opens the top bar's picker) and a link to test USDC,
   * in place of the disabled button and the hint. The Trade ticket uses it: there is no other way forward from there.
   */
  connect?: boolean
  /** Keep the review folded under a "Details" line with this summary (the ticket shows the key figures above it). */
  reviewSummary?: (v: Record<string, string>) => string
  children?: ReactNode
}) {
  const [own, setOwn] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.name, f.initial ?? ''])))
  const values = controlled ?? own
  const setValues = onValues ?? setOwn
  const [note, setNote] = useState<{ tone: 'warn' | 'good' | 'bad'; text: string }>()
  const [simulating, setSimulating] = useState(false)
  const [building, setBuilding] = useState(false)
  /** With the local key, the steps a click built, waiting for the visitor to confirm (it signs without a pop-up). */
  const [confirming, setConfirming] = useState<LabsStepInput[]>()
  const busy = useRef(false)
  const tx = useLabsTx()
  const bal = useWalletBalances()
  const pane = useInTicket()
  const waiting = needsRole && roleGranted === false
  const noGas = !!tx.account && bal.data !== undefined && bal.data.eth === 0n

  const problem = fields.map((f) => fieldProblem(f, values[f.name] ?? '')).find(Boolean) ?? check?.(values)
  const reason = !tx.account ? undefined : blocked ?? problem ?? (noGas ? 'No testnet ETH for gas' : undefined)

  async function steps(): Promise<LabsStepInput[] | undefined> {
    try {
      const built = await build(values)
      if (typeof built === 'string') {
        setNote({ tone: 'warn', text: built })
        return undefined
      }
      setNote(undefined)
      return built
    } catch (e) {
      setNote({ tone: 'bad', text: describeLabsError(e) })
      return undefined
    }
  }

  async function simulate() {
    if (!tx.account) return
    setSimulating(true)
    try {
      const built = await steps()
      const last = built?.[built.length - 1]
      if (!last || !('address' in last)) return
      await simulateCall(last, tx.account)
      setNote({ tone: 'good', text: `Dry run passed: ${title.toLowerCase()} would go through now.` })
    } catch (e) {
      setNote({ tone: 'bad', text: describeLabsError(e) })
    } finally {
      setSimulating(false)
    }
  }

  const sending = tx.phase === 'signing' || tx.phase === 'pending'
  const label = tx.phase === 'signing' ? 'Confirm in your wallet…' : tx.phase === 'pending' ? 'Waiting for confirmation…' : reason ?? submit
  const finished = tx.phase === 'done' || tx.phase === 'failed'
  const lines = review?.(values)

  const body = (
    <>
      {fields.map((f) => (
        // No wallet, no balance to show: drop it rather than leave a placeholder spinning.
        <FieldInput key={f.name} f={tx.account ? f : { ...f, balance: undefined }} value={values[f.name] ?? ''} onChange={(v) => setValues({ ...values, [f.name]: v })} />
      ))}
      {children}
      {!problem &&
        (reviewSummary && lines?.length ? (
          <details className="p-review-fold">
            <summary>Details · {reviewSummary(values)}</summary>
            <Review lines={lines} />
          </details>
        ) : (
          <Review lines={lines} />
        ))}
      {waiting && (
        <p className="p-hint" data-testid="role-block">
          Order routing to RISEx is pending ({roleLabel('waiting')}). A dry run shows the exact result without signing. <a href="#/home">Why</a>
        </p>
      )}
      {finished ? (
        <Receipt tx={tx} title={title} onClose={() => (tx.reset(), setNote(undefined), onDone?.())} />
      ) : confirming ? (
        <div className="notice notice-warn lk-confirm" data-testid="local-key-confirm">
          <strong>
            Send {confirming.length === 1 ? 'this transaction' : `these ${confirming.length} transactions`} with the local key?
          </strong>{' '}
          It signs at once, with no wallet pop-up. Steps already in place (an approval) are skipped.
          <ol>
            {confirming.map((c, i) => (
              <li key={i}>{c.label}</li>
            ))}
          </ol>
          <div className="labs-buttons">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                const flow = confirming
                setConfirming(undefined)
                void tx.run(flow, onDeployed, title)
              }}
            >
              Send {confirming.length === 1 ? '' : `${confirming.length} `}now
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setConfirming(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="labs-buttons">
          {(needsRole && !roleGranted) || noGas ? (
            <button type="button" className="btn btn-ghost" disabled={!!blocked || !!problem || simulating || !tx.account} onClick={() => void simulate()}>
              {simulating ? 'Checking…' : 'Dry run'}
            </button>
          ) : null}
          {!tx.account ? (
            connect ? (
              <button type="button" className="btn btn-primary" data-testid="ticket-connect" onClick={() => openWalletPicker()}>
                Connect wallet to trade
              </button>
            ) : (
              <button type="button" className="btn btn-primary" disabled>
                No wallet connected
              </button>
            )
          ) : (
            <button
              type="button"
              className={`btn btn-primary${sending ? ' is-busy' : ''}`}
              disabled={!!reason || sending || building}
              aria-busy={sending || undefined}
              onClick={async () => {
                // Building can await (a market read, a signature): a second click must not start a second flow.
                if (busy.current) return
                busy.current = true
                setBuilding(true)
                try {
                  const built = await steps()
                  if (built && tx.localKey) setConfirming(built)
                  else if (built) void tx.run(built, onDeployed, title)
                } finally {
                  busy.current = false
                  setBuilding(false)
                }
              }}
            >
              {sending && <span className="p-spin" aria-hidden="true" />}
              {label}
            </button>
          )}
        </div>
      )}
      {noGas && tx.account && !finished && <NoGasHelp address={tx.account} />}
      {!tx.account && !finished && (connect ? <ConnectHint /> : <WalletHint />)}
      {note && <div className={`notice notice-${note.tone}`}>{note.text}</div>}
      {sending && tx.steps.length > 1 && <Steps tx={tx} />}
    </>
  )
  if (pane)
    return (
      <div className="labs-action p-action" data-testid={testid}>
        {heading && <h3 className="p-action-title">{title}</h3>}
        {description && <p className="p-action-desc">{description}</p>}
        {body}
      </div>
    )
  return (
    <section className="card labs-action" data-testid={testid}>
      <div className="card-head">
        <h2>{title}</h2>
      </div>
      {description && <p className="panel-intro">{description}</p>}
      {body}
    </section>
  )
}

function Steps({ tx }: { tx: ReturnType<typeof useLabsTx> }) {
  return (
    <ol className="p-steps">
      {tx.steps.map((s, i) => (
        <li key={i} className={`p-step-${s.state}`}>
          <span className="p-step-dot" aria-hidden="true">
            {s.state === 'running' ? <span className="p-spin" /> : s.state === 'done' ? '✓' : s.state === 'failed' ? '!' : s.state === 'skipped' ? '–' : i + 1}
          </span>
          <span>{s.label}</span>
          {s.hash && (
            <a href={explorerTestnetTx(s.hash)} target="_blank" rel="noreferrer">
              tx ↗
            </a>
          )}
        </li>
      ))}
    </ol>
  )
}

/** What happened, in one card: confirmed with links to each transaction, or failed with the reason. */
function Receipt({ tx, title, onClose }: { tx: ReturnType<typeof useLabsTx>; title: string; onClose: () => void }) {
  const ok = tx.phase === 'done'
  return (
    <div className={`p-receipt ${ok ? 'ok' : 'bad'}`} data-testid="receipt" role="status">
      <div className="p-receipt-head">
        <span className="p-receipt-icon" aria-hidden="true">
          {ok ? '✓' : '!'}
        </span>
        <strong>{ok ? `${title}: confirmed` : `${title}: not completed`}</strong>
      </div>
      {!ok && tx.error && <p>{tx.error}</p>}
      <ol className="p-steps">
        {tx.steps.map((s, i) => (
          <li key={i} className={`p-step-${s.state}`}>
            <span className="p-step-dot" aria-hidden="true">
              {s.state === 'done' ? '✓' : s.state === 'failed' ? '!' : s.state === 'skipped' ? '–' : i + 1}
            </span>
            <span>
              {s.label}
              {s.state === 'skipped' && ' (already approved)'}
              {s.contract && <span className="mono"> → {s.contract.slice(0, 6)}…{s.contract.slice(-4)}</span>}
            </span>
            {s.hash && (
              <a href={explorerTestnetTx(s.hash)} target="_blank" rel="noreferrer" data-testid="receipt-tx">
                tx ↗
              </a>
            )}
          </li>
        ))}
      </ol>
      <button type="button" className="btn btn-ghost" onClick={onClose}>
        {ok ? 'Done' : 'Try again'}
      </button>
    </div>
  )
}

/** Link to the faucet pane, for a wallet with no test USDC. */
export function GetUsdc() {
  return <a href="#/faucet">Get test USDC</a>
}
