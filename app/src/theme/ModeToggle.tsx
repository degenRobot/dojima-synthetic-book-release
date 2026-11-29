import { useState } from 'react'
import { modes, setMode, storedMode } from './theme'

const labels = { system: 'Match system', light: 'Light', dark: 'Dark' }

export function ModeToggle() {
  const [mode, set] = useState(storedMode)
  return (
    <div className="labs-mode">
      <span aria-hidden="true">◐</span>
      <select
        aria-label="Colour mode"
        value={mode}
        onChange={(event) => {
          const next = modes.find((value) => value === event.currentTarget.value)
          if (next) {
            setMode(next)
            set(next)
          }
        }}
      >
        {modes.map((value) => <option key={value} value={value}>{labels[value]}</option>)}
      </select>
    </div>
  )
}
