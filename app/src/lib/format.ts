import { formatUnits, type Address } from 'viem'

export function fmtToken(amount: bigint | undefined, decimals: number, maxFrac = 4): string {
  if (amount === undefined) return '—'
  const n = Number(formatUnits(amount, decimals))
  return n.toLocaleString(undefined, { maximumFractionDigits: maxFrac })
}

export function fmtUsd(n: number | string | undefined, maxFrac = 2): string {
  if (n === undefined || n === '') return '—'
  const v = typeof n === 'string' ? Number(n) : n
  if (!Number.isFinite(v)) return '—'
  // en-US so dollars read as $ rather than US$ in other locales.
  return v.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: maxFrac })
}

export function shortAddr(a: Address | undefined): string {
  return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '—'
}

export function explorerTx(h: string): string {
  return `https://explorer.risechain.com/tx/${h}`
}
