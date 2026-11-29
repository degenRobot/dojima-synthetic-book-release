import { OrderType, Side, StpMode, TimeInForce, packOrder } from '@dojima/risex'
import { erc20Abi, parseUnits, type Address } from 'viem'
import { env } from '../config/env'
import { labsAddresses } from '../book/addresses'
import { testnetClient } from './onchain'
import type { LabsCall } from './wallet'

export type TestnetMarket = {
  market_id: string
  display_name: string
  mark_price: string
  last_price: string
  config: { step_size: string; step_price: string; min_order_size: string }
}

export async function fetchTestnetMarkets(): Promise<TestnetMarket[]> {
  const r = await fetch(`${env.risexTestnetApi}/v1/markets`)
  if (!r.ok) throw new Error(`RISEx testnet API ${r.status}`)
  const j = (await r.json()) as { data: { markets: TestnetMarket[] } }
  return j.data.markets
}

/** Whole steps of `step` in `value`, or an error when `value` is not a multiple of it. */
export function toSteps(value: string, step: string, label: string): number | string {
  const v = value.trim()
  if (!/^\d*\.?\d+$/.test(v)) return `${label}: enter a number.`
  const a = parseUnits(v, 18),
    s = parseUnits(step, 18)
  if (a === 0n) return `${label} must be above zero.`
  if (a % s !== 0n) return `${label} must be a multiple of ${step}.`
  return Number(a / s)
}

/**
 * The router's 88-bit order word for a limit IOC, from the form values and the venue's market steps.
 * Same packing as `@dojima/risex` `packOrder` and `RisexOrderLib.encode`.
 */
export async function limitIocWord(v: Record<string, string>): Promise<bigint | string> {
  const market = (await fetchTestnetMarkets()).find((m) => m.market_id === v.market)
  if (!market) return `Market ${v.market} not found on RISEx testnet.`
  const sizeSteps = toSteps(v.size, market.config.step_size, 'Size')
  if (typeof sizeSteps === 'string') return sizeSteps
  const priceTicks = toSteps(v.price, market.config.step_price, 'Limit price')
  if (typeof priceTicks === 'string') return priceTicks
  return packOrder({
    marketId: Number(v.market),
    sizeSteps,
    priceTicks,
    side: v.side === 'sell' ? Side.Sell : Side.Buy,
    postOnly: false,
    reduceOnly: v.reduceOnly === 'yes',
    stpMode: StpMode.ExpireMaker,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.IOC,
  })
}

/** Approve `spender` for `amount` testnet USDC, skipped when the allowance already covers it. */
export function approveUsdc(owner: Address, spender: Address, amount: bigint, what: string): LabsCall {
  const usdc = labsAddresses.risex.usdc!
  return {
    label: `Approve USDC.e for ${what}`,
    address: usdc,
    abi: erc20Abi,
    functionName: 'approve',
    args: [spender, amount],
    skip: async () =>
      (await testnetClient.readContract({ address: usdc, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] })) >=
      amount,
  }
}
