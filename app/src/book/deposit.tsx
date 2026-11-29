import { useState, type ReactNode } from 'react'
import { formatUnits, parseAbi, parseUnits, type Address } from 'viem'
import { useAccount } from 'wagmi'
import { labsAddresses } from './addresses'
import { useRisexCash, useWalletBalances } from '../kit/balances'
import { describeLabsError } from '../kit/errors'
import { USDC_DECIMALS } from '../kit/fields'
import { ActionCard, type Field, type ReviewLine } from '../kit/ticket'
import { risexTestnet } from '../market/venue'
import type { LabsStepInput } from '../kit/wallet'
import { fundingPlan, usdcUnits, type FundingPlan } from './sizing'

const collateralAbi = parseAbi(['function withdraw(address to, address token, uint256 amount)'])
const usd = (v: bigint) => Number(formatUnits(v, USDC_DECIMALS)).toLocaleString('en-US', { maximumFractionDigits: 2 })

/** Wallets whose faucet claim was refused this session (it gives once per wallet), so the plan stops counting on it. */
const faucetUsed = new Set<string>()

/** Polls the wallet's RISEx balance until `need` is free to move, so the withdraw after a claim does not race it. */
async function waitForRisexCash(account: Address, need: bigint, ms = 30_000) {
  const until = Date.now() + ms
  for (;;) {
    const p = await risexTestnet.portfolio(account).catch(() => undefined)
    if (usdcUnits(Number(p?.summary?.free_collateral ?? 0)) >= need) return
    if (Date.now() > until) throw new Error('The faucet claim has not reached your RISEx balance yet. Try again in a minute.')
    await new Promise((r) => setTimeout(r, 2_000))
  }
}

/** The steps that put the USDC in the wallet: a faucet claim (no gas) and a move out of the RISEx balance. */
export function fundingSteps(plan: FundingPlan, account: Address): LabsStepInput[] {
  const steps: LabsStepInput[] = []
  if (plan.claim)
    steps.push({
      label: 'Claim 1,000 test USDC from the RISEx faucet',
      offchain: async () => {
        try {
          await risexTestnet.faucet(account)
          // Once per wallet: a later short deposit must not plan a second claim.
          faucetUsed.add(account.toLowerCase())
        } catch (e) {
          faucetUsed.add(account.toLowerCase())
          throw new Error(`The RISEx faucet refused: ${describeLabsError(e)} It gives once per wallet.`)
        }
        await waitForRisexCash(account, plan.withdraw)
      },
    })
  if (plan.withdraw > 0n)
    steps.push({ label: 'Move USDC from RISEx to your wallet', address: labsAddresses.risex.collateralManager!, abi: collateralAbi, functionName: 'withdraw', args: [account, labsAddresses.risex.usdc, plan.withdraw] })
  return steps
}

/** The connected wallet's USDC in the wallet and on RISEx, and the plan to have a given amount in the wallet. */
export function useFunding() {
  const { address } = useAccount()
  const wallet = useWalletBalances().data?.usdc
  const cash = useRisexCash(address).data
  const unread = !!cash?.failed
  const risex = unread ? undefined : usdcUnits(cash?.free)
  const loaded = wallet !== undefined && cash !== undefined
  function plan(raw: string): FundingPlan | string | undefined {
    const v = raw.trim()
    if (!loaded || !/^\d*\.?\d+$/.test(v) || (v.split('.')[1]?.length ?? 0) > USDC_DECIMALS) return undefined
    const a = parseUnits(v, USDC_DECIMALS)
    if (a === 0n) return undefined
    return fundingPlan(a, wallet!, risex, !!address && faucetUsed.has(address.toLowerCase()))
  }
  return { address, wallet, risex, unread, loaded, plan, empty: loaded && wallet === 0n && risex === 0n }
}

/**
 * An amount card that gets its own USDC: from the wallet, else out of the wallet's RISEx balance, else from the
 * RISEx faucet, all in the one flow the button starts. `target` adds the deposit itself.
 */
export function FundedCard({
  title,
  description,
  testid,
  submit,
  amountLabel = 'Amount',
  initial = '100',
  extraFields = [],
  check,
  review,
  target,
  heading,
}: {
  title: string
  description?: ReactNode
  testid?: string
  submit: string
  amountLabel?: string
  initial?: string
  extraFields?: Field[]
  check?: (v: Record<string, string>) => string | undefined
  review?: (v: Record<string, string>) => ReviewLine[] | null | undefined
  target: (amount: bigint, v: Record<string, string>) => LabsStepInput[] | string
  heading?: boolean
}) {
  const f = useFunding()
  const [values, setValues] = useState<Record<string, string>>(() => ({ amount: initial, ...Object.fromEntries(extraFields.map((x) => [x.name, x.initial ?? ''])) }))
  const p = f.plan(values.amount ?? '')
  const plan = typeof p === 'object' ? p : undefined
  const source: ReviewLine[] = plan
    ? [
        [
          'USDC from',
          plan.claim ? `RISEx faucet (1,000, no gas), then ${usd(plan.withdraw)} moved to your wallet` : plan.withdraw > 0n ? `${usd(plan.withdraw)} moved from your RISEx balance` : 'Your wallet',
        ],
      ]
    : []
  const verb = plan?.claim ? `Get test USDC and ${submit.toLowerCase()}` : plan && plan.withdraw > 0n ? `Move from RISEx and ${submit.toLowerCase()}` : submit
  const hint = !f.address
    ? undefined
    : !f.loaded
      ? 'Reading your balances…'
      : f.empty
        ? 'Your wallet and RISEx balance are empty: the button claims 1,000 test USDC from the faucet first.'
        : f.unread
          ? `Wallet ${usd(f.wallet!)} USDC · could not read your RISEx balance, try again`
          : `Wallet ${usd(f.wallet!)} · RISEx ${usd(f.risex ?? 0n)} USDC`
  return (
    <ActionCard
      title={title}
      heading={heading}
      testid={testid}
      description={description}
      submit={verb}
      values={values}
      onValues={setValues}
      fields={[{ name: 'amount', label: amountLabel, kind: 'amount', token: 'USDC', decimals: 6, placeholder: '100', hint }, ...extraFields]}
      check={(v) => (typeof p === 'string' ? p : check?.(v))}
      review={(v) => {
        const lines = review?.(v)
        return lines ? [...source, ...lines] : source.length ? source : null
      }}
      build={(v) => {
        const now = f.plan(v.amount ?? '')
        if (!f.address) return 'Connect a wallet first.'
        if (now === undefined) return 'Reading your balances…'
        if (typeof now === 'string') return now
        const t = target(parseUnits(v.amount.trim(), USDC_DECIMALS), v)
        if (typeof t === 'string') return t
        return [...fundingSteps(now, f.address), ...t]
      }}
    />
  )
}

/** A quiet "Deposit" link that opens a funded card in place, for a trader who already has a balance. */
export function DepositToggle({ label = 'Deposit', children }: { label?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="t-deposit-toggle">
      <button type="button" className="t-deposit-link" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="deposit-toggle">
        {open ? 'Hide deposit' : `+ ${label}`}
      </button>
      {open && children}
    </div>
  )
}

/**
 * Test USDC into the wallet in one button: moves it out of the wallet's RISEx balance, claiming from the faucet
 * first when that balance is short.
 */
export function GetUsdcCard() {
  const f = useFunding()
  const [values, setValues] = useState<Record<string, string>>({ amount: '500' })
  const raw = values.amount?.trim() ?? ''
  const a = /^\d*\.?\d+$/.test(raw) && (raw.split('.')[1]?.length ?? 0) <= USDC_DECIMALS ? parseUnits(raw, USDC_DECIMALS) : 0n
  const used = !!f.address && faucetUsed.has(f.address.toLowerCase())
  const p = f.loaded && a > 0n ? fundingPlan(a, 0n, f.risex, used) : undefined
  return (
    <ActionCard
      title="Get test USDC"
      heading
      testid="get-usdc"
      description="Lands in your wallet, ready for collateral, margin or lending. The RISEx faucet gives 1,000 once per wallet (no gas); the move to your wallet is one transaction."
      submit={typeof p === 'object' && p.claim ? 'Claim and move to wallet' : 'Move to wallet'}
      values={values}
      onValues={setValues}
      fields={[
        {
          name: 'amount',
          label: 'Amount',
          kind: 'amount',
          token: 'USDC',
          decimals: 6,
          placeholder: '500',
          hint: f.loaded
            ? f.unread
              ? 'Could not read your RISEx balance, try again in a moment'
              : `Wallet ${usd(f.wallet!)} · RISEx ${usd(f.risex ?? 0n)} USDC${used ? '' : ' · faucet 1,000'}`
            : f.address
              ? 'Reading your balances…'
              : undefined,
        },
      ]}
      check={() => (typeof p === 'string' ? p : undefined)}
      review={() =>
        typeof p === 'object'
          ? [
              ['Faucet claim', p.claim ? '1,000 USDC to your RISEx balance, no gas' : 'Not needed'],
              ['Moved to wallet', `${usd(p.withdraw)} USDC`],
            ]
          : null
      }
      build={() => {
        if (!f.address) return 'Connect a wallet first.'
        if (typeof p !== 'object') return p ?? 'Reading your balances…'
        return fundingSteps(p, f.address)
      }}
    />
  )
}
