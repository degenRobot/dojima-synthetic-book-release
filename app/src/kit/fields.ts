import { isAddress, parseUnits } from 'viem'
import type { Field } from './ticket'

export const USDC_DECIMALS = 6

export const MARKET_FIELD: Field = { name: 'market', label: 'Market', kind: 'select', initial: '1', options: [['1', 'BTC/USDC (1)'], ['2', 'ETH/USDC (2)']] }
export const SIDE_FIELD: Field = { name: 'side', label: 'Side', kind: 'select', initial: 'buy', options: [['buy', 'Buy / long'], ['sell', 'Sell / short']] }

export const ORDER_FIELDS: Field[] = [
  MARKET_FIELD,
  SIDE_FIELD,
  { name: 'size', label: 'Size (base units, e.g. 0.001 BTC)', placeholder: '0.001' },
  { name: 'price', label: 'Limit price (USDC, IOC)', placeholder: '74000' },
  { name: 'reduceOnly', label: 'Reduce only', kind: 'select', initial: 'no', options: [['no', 'No'], ['yes', 'Yes']] },
]

/** Parses a positive decimal amount, or returns an error string the action card shows. */
export function amount(v: string, decimals: number, label: string): bigint | string {
  if (!/^\d*\.?\d+$/.test(v.trim())) return `${label}: enter a number.`
  const n = parseUnits(v.trim(), decimals)
  return n > 0n ? n : `${label} must be above zero.`
}

export function address(v: string, label: string): `0x${string}` | string {
  return isAddress(v.trim()) ? (v.trim() as `0x${string}`) : `${label}: enter an address.`
}
