import { useEffect, useSyncExternalStore } from 'react'
import { explorerTestnetTx } from './onchain'

/** One transaction notice: pending while it waits, then confirmed or failed, with an explorer link. */
export type Toast = { id: number; tone: 'pending' | 'good' | 'bad'; title: string; body?: string; hash?: string }

let toasts: Toast[] = []
let nextId = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((fn) => fn())

export const toast = {
  push(t: Omit<Toast, 'id'>) {
    const id = nextId++
    toasts = [...toasts, { ...t, id }].slice(-4)
    emit()
    return id
  },
  update(id: number, patch: Partial<Omit<Toast, 'id'>>) {
    toasts = toasts.map((t) => (t.id === id ? { ...t, ...patch } : t))
    emit()
  },
  dismiss(id: number) {
    toasts = toasts.filter((t) => t.id !== id)
    emit()
  },
}

function useToasts() {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => toasts,
  )
}

function ToastItem({ t }: { t: Toast }) {
  useEffect(() => {
    if (t.tone === 'pending') return
    const timer = window.setTimeout(() => toast.dismiss(t.id), t.tone === 'good' ? 7_000 : 12_000)
    return () => window.clearTimeout(timer)
  }, [t.id, t.tone])
  return (
    <div className={`p-toast p-toast-${t.tone}`} role={t.tone === 'bad' ? 'alert' : 'status'}>
      <span className="p-toast-icon" aria-hidden="true">
        {t.tone === 'pending' ? <span className="p-spin" /> : t.tone === 'good' ? '✓' : '!'}
      </span>
      <div>
        <strong>{t.title}</strong>
        {t.body && <span>{t.body}</span>}
        {t.hash && (
          <a href={explorerTestnetTx(t.hash)} target="_blank" rel="noreferrer">
            View on explorer ↗
          </a>
        )}
      </div>
      <button aria-label="Dismiss" onClick={() => toast.dismiss(t.id)}>
        ×
      </button>
    </div>
  )
}

/** Bottom-right stack of transaction notices. Rendered once per experiments page. */
export function Toaster() {
  const list = useToasts()
  return (
    <div className="p-toasts" aria-live="polite">
      {list.map((t) => (
        <ToastItem key={t.id} t={t} />
      ))}
    </div>
  )
}
