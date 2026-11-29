import { useRef, useState } from 'react'
import { fmtUnits, useWalletBalances } from '../kit/balances'
import { createLocalKey, exportLocalKey, importLocalKey, removeLocalKey, TESTNET_ETH_FAUCET } from '../wallet/localKey'

/** The warning, in the owner's sense: where the key lives, who can use it, how it is lost, and testnet only. */
export function LocalKeyWarning() {
  return (
    <div className="notice notice-warn lk-warning" data-testid="local-key-warning">
      <strong>A key stored in this browser.</strong> It is created here and kept in this browser’s storage. Anyone with access to this browser profile, or any script
      running on this page, can use it. Clearing site data deletes it. Use it for RISE testnet only and never send real funds to it.
    </div>
  )
}

/**
 * Choosing "Local key (testnet)" with no key yet: the warning, then one click to acknowledge and create a key, or an
 * import. Nothing is created until the visitor clicks.
 */
export function LocalKeyAck({ onReady, onBack }: { onReady: () => void; onBack: () => void }) {
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<string>()
  const input = useRef<HTMLTextAreaElement>(null)
  return (
    <div className="lk-ack" data-testid="local-key-ack">
      <LocalKeyWarning />
      {importing ? (
        <>
          <label className="lk-label" htmlFor="lk-import">
            Private key (64 hex characters)
          </label>
          <textarea id="lk-import" ref={input} className="lk-input mono" rows={2} spellCheck={false} autoComplete="off" />
          {error && <p className="wallet-error">{error}</p>}
          <div className="lk-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                try {
                  importLocalKey(input.current?.value ?? '', { acknowledged: true })
                  if (input.current) input.current.value = ''
                  onReady()
                } catch (e) {
                  setError((e as Error).message)
                }
              }}
            >
              I understand, import this key
            </button>
            <button type="button" className="p-btn-sm" onClick={() => setImporting(false)}>
              Create one instead
            </button>
          </div>
        </>
      ) : (
        <div className="lk-actions">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="local-key-create"
            onClick={() => {
              createLocalKey({ acknowledged: true })
              onReady()
            }}
          >
            I understand, create a key
          </button>
          <button type="button" className="p-btn-sm" onClick={() => setImporting(true)}>
            Import a key
          </button>
          <button type="button" className="p-btn-sm" onClick={onBack}>
            Back
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * The local key's panel, from the account menu: address, balances, where to get test USDC and testnet ETH, and
 * export, import and remove. The exported key is written straight into the page when revealed and cleared on hide; it
 * is never held in React state.
 */
export function LocalKeyPanel({ address, onClose, onRemoved }: { address: string; onClose: () => void; onRemoved: () => void }) {
  const bal = useWalletBalances().data
  const [copied, setCopied] = useState(false)
  const [revealed, setRevealed] = useState(false)
  const [importing, setImporting] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [confirmImport, setConfirmImport] = useState(false)
  const [error, setError] = useState<string>()
  const keyBox = useRef<HTMLElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  return (
    <div className="lk-panel" data-testid="local-key-panel">
      <div className="wallet-dialog-head">
        <h2>Local key</h2>
        <button aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      <LocalKeyWarning />
      <dl className="wallet-balances">
        <dt>Address</dt>
        <dd>
          <span className="mono">{address}</span>{' '}
          <button
            type="button"
            className="p-btn-sm"
            onClick={() => {
              void navigator.clipboard?.writeText(address)
              setCopied(true)
              setTimeout(() => setCopied(false), 1200)
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </dd>
        <dt>Testnet ETH (gas)</dt>
        <dd data-testid="local-key-eth">{bal ? fmtUnits(bal.eth, 18, 5) : '…'}</dd>
        <dt>Test USDC</dt>
        <dd data-testid="local-key-usdc">{bal ? fmtUnits(bal.usdc, 6) : '…'}</dd>
      </dl>
      <div className="lk-actions">
        <a className="p-btn-sm" href="#/faucet" onClick={onClose}>
          Get test USDC
        </a>
        <a className="p-btn-sm" href={TESTNET_ETH_FAUCET} target="_blank" rel="noreferrer">
          Get testnet ETH ↗
        </a>
      </div>
      <h3 className="t-sub">Export</h3>
      {revealed ? (
        <>
          <p className="fine">Anyone with this key controls the address. Keep it somewhere private.</p>
          <code className="lk-key mono" ref={keyBox} data-testid="local-key-secret" />
          <div className="lk-actions">
            <button
              type="button"
              className="p-btn-sm"
              onClick={() => {
                if (keyBox.current) keyBox.current.textContent = ''
                setRevealed(false)
              }}
            >
              Hide
            </button>
          </div>
        </>
      ) : (
        <button
          type="button"
          className="p-btn-sm"
          data-testid="local-key-export"
          onClick={() => {
            setRevealed(true)
            // Written into the page after render, not kept in state.
            requestAnimationFrame(() => keyBox.current && (keyBox.current.textContent = exportLocalKey() ?? ''))
          }}
        >
          Reveal key
        </button>
      )}
      <h3 className="t-sub">Import</h3>
      {importing ? (
        <>
          <p className="fine">Replaces the key in this browser. Export the current one first if it holds anything.</p>
          <textarea ref={input} className="lk-input mono" rows={2} spellCheck={false} autoComplete="off" aria-label="Private key to import" />
          {error && <p className="wallet-error">{error}</p>}
          {confirmImport ? (
            <div className="notice notice-bad" data-testid="local-key-import-confirm">
              Replace the key in this browser? Any funds on {address.slice(0, 6)}…{address.slice(-4)} are lost unless you exported its key.{' '}
              <button
                type="button"
                className="p-btn-sm danger"
                onClick={() => {
                  try {
                    importLocalKey(input.current?.value ?? '', { acknowledged: true })
                    if (input.current) input.current.value = ''
                    setImporting(false)
                    setError(undefined)
                  } catch (e) {
                    setError((e as Error).message)
                  }
                  setConfirmImport(false)
                }}
              >
                Replace key
              </button>{' '}
              <button type="button" className="p-btn-sm" onClick={() => setConfirmImport(false)}>
                Keep the current key
              </button>
            </div>
          ) : (
            <div className="lk-actions">
              <button type="button" className="p-btn-sm" onClick={() => setConfirmImport(true)}>
                Import
              </button>
              <button type="button" className="p-btn-sm" onClick={() => setImporting(false)}>
                Cancel
              </button>
            </div>
          )}
        </>
      ) : (
        <button type="button" className="p-btn-sm" onClick={() => setImporting(true)}>
          Import a key
        </button>
      )}
      <h3 className="t-sub">Remove</h3>
      {confirmRemove ? (
        <div className="notice notice-bad" data-testid="local-key-remove-confirm">
          Remove the key from this browser? Any funds on {address.slice(0, 6)}…{address.slice(-4)} are lost unless you exported the key.{' '}
          <button
            type="button"
            className="p-btn-sm danger"
            onClick={() => {
              removeLocalKey()
              onRemoved()
            }}
          >
            Remove key
          </button>{' '}
          <button type="button" className="p-btn-sm" onClick={() => setConfirmRemove(false)}>
            Keep it
          </button>
        </div>
      ) : (
        <button type="button" className="p-btn-sm danger" data-testid="local-key-remove" onClick={() => setConfirmRemove(true)}>
          Remove key…
        </button>
      )}
    </div>
  )
}
