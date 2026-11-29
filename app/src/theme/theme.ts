// theme.css is imported last by labsStyles.ts, after the app stylesheets, so its shared component layer wins.
// Importing it here would inject it first, wherever this module is reached early.

export const modes = ['system', 'light', 'dark'] as const
export type Mode = (typeof modes)[number]

const KEY = 'dojima-mode'

export function storedMode(): Mode {
  try {
    const v = localStorage.getItem(KEY)
    if (v === 'light' || v === 'dark') return v
  } catch {
    // Storage can be blocked; follow the system.
  }
  return 'system'
}

/** Light, dark, or no attribute so the system setting decides. */
export function setMode(mode: Mode) {
  try {
    if (mode === 'system') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, mode)
  } catch {
    // Applies for this page view only.
  }
  if (mode === 'system') delete document.documentElement.dataset.mode
  else document.documentElement.dataset.mode = mode
}

/** Call before the first render so the page never flashes the other mode. */
export function applyTheme() {
  setMode(storedMode())
}
