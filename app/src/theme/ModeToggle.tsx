import { useState, useSyncExternalStore } from 'react'
import { setMode, storedMode } from './theme'

const system = window.matchMedia('(prefers-color-scheme: dark)')

function subscribe(update: () => void) {
  system.addEventListener('change', update)
  return () => system.removeEventListener('change', update)
}

export function ModeToggle() {
  const [mode, set] = useState(storedMode)
  const prefersDark = useSyncExternalStore(subscribe, () => system.matches)
  const dark = mode === 'system' ? prefersDark : mode === 'dark'
  return (
    <button
      className="labs-mode"
      type="button"
      aria-label="Dark mode"
      aria-pressed={dark}
      title={dark ? 'Switch to light mode' : 'Switch to dark mode'}
      onClick={() => {
        const next = dark ? 'light' : 'dark'
        setMode(next)
        set(next)
      }}
    >
      <svg className="labs-mode-sun" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" stroke="currentColor" strokeWidth="1.4" /></svg>
      <svg className="labs-mode-moon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M13 9.6A5.5 5.5 0 0 1 6.4 3a5.5 5.5 0 1 0 6.6 6.6Z" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>
    </button>
  )
}
