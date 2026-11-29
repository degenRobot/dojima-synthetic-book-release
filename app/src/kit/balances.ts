import { useQuery } from '@tanstack/react-query'
import { erc20Abi, formatUnits, type Address } from 'viem'
import { useAccount } from 'wagmi'
import { labsAddresses } from '../book/addresses'
import { testnetClient } from './onchain'
import { risexTestnet } from '../market/venue'

/** The connected wallet's testnet USDC and ETH (for gas), refreshed with every Labs write. */
export function useWalletBalances() {
  const { address } = useAccount()
  const usdc = labsAddresses.risex.usdc
  return useQuery({
    enabled: !!address && !!usdc,
    queryKey: ['labs', 'balances', address],
    queryFn: async () => {
      const [u, eth] = await Promise.all([
        testnetClient.readContract({ address: usdc!, abi: erc20Abi, functionName: 'balanceOf', args: [address!] }),
        testnetClient.getBalance({ address: address! }),
      ])
      return { usdc: u, eth }
    },
    refetchInterval: 30_000,
  })
}

/** Cash on RISEx for an account (the faucet credits it there), from the hosted API, in USDC. */
export function useRisexCash(account?: Address) {
  return useQuery({
    enabled: !!account,
    queryKey: ['labs', 'risex-cash', account],
    queryFn: async () => {
      try {
        const p = await risexTestnet.portfolio(account!)
        return { value: Number(p.summary?.total_account_value ?? 0), free: Number(p.summary?.free_collateral ?? 0), failed: false }
      } catch {
        // A failed read is unknown, not zero: a plan built on zero would reach for the faucet it does not need.
        return { value: 0, free: 0, failed: true }
      }
    },
    refetchInterval: 30_000,
  })
}

/** A bigint amount as a short display string. */
export function fmtUnits(v: bigint | undefined, decimals: number, frac = 2) {
  if (v === undefined) return undefined
  return Number(formatUnits(v, decimals)).toLocaleString('en-US', { maximumFractionDigits: frac })
}
