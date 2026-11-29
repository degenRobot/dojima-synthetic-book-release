import { useState } from 'react'
import { setMode, storedMode, type Mode } from './theme'

const ICONS: Record<Mode, JSX.Element> = {
  system: (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      <rect x="2" y="3" width="12" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M6 14h4M8 11v3" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  ),
  light: (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      <circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1"
        stroke="currentColor"
        strokeWidth="1.4"
      />
    </svg>
  ),
  dark: (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      <path d="M13 9.6A5.5 5.5 0 0 1 6.4 3a5.5 5.5 0 1 0 6.6 6.6Z" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  ),
}
const LABEL: Record<Mode, string> = { system: 'Match system', light: 'Light', dark: 'Dark' }

export function ModeToggle() {
  const [mode, set] = useState(storedMode)
  return (
    <div className="mode-toggle" role="group" aria-label="Colour mode">
      {(Object.keys(ICONS) as Mode[]).map((m) => (
        <button
          key={m}
          type="button"
          title={LABEL[m]}
          aria-label={LABEL[m]}
          aria-pressed={mode === m}
          onClick={() => {
            setMode(m)
            set(m)
          }}
        >
          {ICONS[m]}
        </button>
      ))}
    </div>
  )
}
