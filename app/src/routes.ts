export const NAV = [ ['/home', 'Home'], ['/trade', 'Trade'], ['/liquidity', 'Liquidity'], ['/portfolio', 'Portfolio'], ['/how', 'How it works'] ] as const

/** The page a hash names. `#/trade/...` keeps its market and mode; `#/how/<section>` is the How page at a section. */
export function resolveRoute(hash: string): string {
  hash = hash.replace(/^#/, '')
  if (/^\/trade(?:\/|$)/.test(hash)) return hash
  if (/^\/how(?:\/|$)/.test(hash)) return '/how'
  return NAV.find(([path]) => path === hash)?.[0] ?? NAV[0][0]
}
