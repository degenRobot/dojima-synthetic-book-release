export const LEGACY_BOOK_API = 'https://dojima-testnet.fly.dev'

const DISABLED = new Set(['', 'off', 'none', 'false'])

/**
 * Resolves `VITE_BOOK_API`. Unset, empty, `off`, `none`, or `false` runs the app straight against
 * RISE testnet RPC with no hosted indexer.
 */
export function resolveBookApi(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim()
  if (DISABLED.has(trimmed.toLowerCase())) return ''
  return trimmed.replace(/\/+$/, '')
}

export function bookApiUrl(base: string, path: string) {
  if (base !== LEGACY_BOOK_API) return base + path
  return base + path.replace(/^\/book(?=\/(?:activity|summary)(?:\?|$))/, '/labs').replace(/^\/book(?=\/|\?|$)/, '/labs/book')
}
