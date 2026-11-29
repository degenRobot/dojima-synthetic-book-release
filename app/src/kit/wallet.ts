import { useState } from 'react'
import { useAccount } from 'wagmi'
import { useQueryClient } from '@tanstack/react-query'
import { createWalletClient, custom, type Abi, type Address, type EIP1193Provider, type Hex } from 'viem'
import { riseTestnet } from '../config/chain'
import { describeLabsError } from './errors'
import { testnetClient } from './onchain'
import { toast } from './toast'
import { LOCAL_KEY_CONNECTOR_ID } from '../wallet/localKeyConnector'
import { RECEIPT_TIMEOUT_MS, ReceiptTimeout, feesWithFloor, waitOrLookup, type Fees } from './txSafety'

/**
 * Labs sign on RISE testnet with the wallet the header connected, but through a viem client bound to the
 * testnet chain. The wagmi config (mainnet only) stays as it is, so the pilot pages cannot drift to testnet.
 */
export async function testnetWallet(provider: EIP1193Provider, account: Address) {
  const wallet = createWalletClient({ account, chain: riseTestnet, transport: custom(provider) })
  if ((await wallet.getChainId()) !== riseTestnet.id) {
    try {
      await wallet.switchChain({ id: riseTestnet.id })
    } catch {
      await wallet.addChain({ chain: riseTestnet })
      await wallet.switchChain({ id: riseTestnet.id })
    }
  }
  return wallet
}

export type LabsCall = {
  label: string
  address: Address
  abi: Abi
  functionName: string
  args?: readonly unknown[]
  /** Native ETH sent with the call (wrapping ETH into WETH). */
  value?: bigint
  /** Skip the step when it resolves true (an allowance already in place). */
  skip?: () => Promise<boolean>
}
export type LabsDeploy = { label: string; deploy: { abi: Abi; bytecode: Hex; args: readonly unknown[] } }
/** A step that signs nothing (a faucet claim), run in order with the others and shown in the same list. */
export type LabsOffchain = { label: string; offchain: () => Promise<void> }
export type LabsStepInput = LabsCall | LabsDeploy | LabsOffchain

/** Fees read from the testnet node with a floor on the tip, so the wallet cannot under-price the transaction. */
export async function testnetFees(): Promise<Fees | undefined> {
  try {
    const [block, tip] = await Promise.all([testnetClient.getBlock(), testnetClient.estimateMaxPriorityFeePerGas().catch(() => undefined)])
    return feesWithFloor(block.baseFeePerGas, tip)
  } catch {
    return undefined
  }
}

/** Waits for a receipt, but not forever: a dropped transaction ends in a plain message instead of a spinner. */
export function waitForTestnetReceipt(hash: Hex, label: string) {
  return waitOrLookup(
    testnetClient.waitForTransactionReceipt({ hash }),
    () => testnetClient.getTransactionReceipt({ hash }),
    RECEIPT_TIMEOUT_MS,
    () => new ReceiptTimeout(label),
  )
}

export type LabsStep = {
  label: string
  state: 'pending' | 'running' | 'done' | 'skipped' | 'failed'
  hash?: Hex
  contract?: Address
}

/** Runs `eth_call` for a write without signing, so a revert (no role, hook veto) can be read before sending. */
export async function simulateCall(c: LabsCall, from: Address, blockNumber?: bigint) {
  return testnetClient.simulateContract({
    account: from,
    blockNumber,
    address: c.address,
    abi: c.abi,
    functionName: c.functionName,
    args: c.args,
    ...(c.value ? { value: c.value } : {}),
  } as never)
}

async function retryAfterSend<T>(fn: () => Promise<T>, retry: boolean, attempts = 8): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (!retry || i >= attempts) throw e
      await new Promise((r) => setTimeout(r, 1_000))
    }
  }
}

/** Simulates then sends each step on testnet, waiting for its receipt, and refreshes Labs reads after. */
export function useLabsTx() {
  const { address, connector } = useAccount()
  /** The browser-held testnet key signs without a pop-up; the action card asks for a confirmation instead. */
  const localKey = connector?.id === LOCAL_KEY_CONNECTOR_ID
  const queryClient = useQueryClient()
  const [steps, setSteps] = useState<LabsStep[]>([])
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  /** Where the current send is: waiting for the wallet to sign, or for the chain to include it. */
  const [phase, setPhase] = useState<'idle' | 'signing' | 'pending' | 'done' | 'failed'>('idle')

  function reset() {
    setSteps([])
    setError(undefined)
    setPhase('idle')
  }

  async function run(flow: LabsStepInput[], onDeployed?: (a: Address) => void, title = flow[flow.length - 1]?.label ?? 'Transaction') {
    if (!address || !connector) {
      setError('Connect a wallet first.')
      return false
    }
    setError(undefined)
    setBusy(true)
    setPhase('signing')
    const status: LabsStep[] = flow.map((c) => ({ label: c.label, state: 'pending' }))
    setSteps([...status])
    // The local key signs at once: say what is happening instead of asking for a wallet confirmation.
    const ask = localKey ? 'Sending' : 'Confirm in your wallet'
    const note = toast.push({ tone: 'pending', title, body: flow.length > 1 ? `Step 1 of ${flow.length}: ${localKey ? 'sending' : 'confirm in your wallet'}` : ask })
    try {
      const wallet = await testnetWallet((await connector.getProvider()) as EIP1193Provider, address)
      let lastBlock: bigint | undefined
      for (let i = 0; i < flow.length; i++) {
        const c = flow[i]
        status[i] = { ...status[i], state: 'running' }
        setSteps([...status])
        setPhase('signing')
        toast.update(note, {
          body: flow.length > 1 ? (localKey ? `Sending step ${i + 1} of ${flow.length}: ${c.label}` : `Step ${i + 1} of ${flow.length}: ${c.label}. Confirm in your wallet`) : ask,
          hash: undefined,
        })
        if ('address' in c && c.skip && (await c.skip())) {
          status[i] = { ...status[i], state: 'skipped' }
          setSteps([...status])
          continue
        }
        if ('offchain' in c) {
          setPhase('pending')
          toast.update(note, { body: flow.length > 1 ? `Step ${i + 1} of ${flow.length}: ${c.label}` : c.label, hash: undefined })
          await c.offchain()
          status[i] = { ...status[i], state: 'done' }
          setSteps([...status])
          continue
        }
        let hash: Hex
        const fees = await testnetFees()
        if ('deploy' in c) {
          hash = await wallet.deployContract({ ...(c.deploy as object), ...(fees ?? {}) } as never)
        } else {
          // Simulating first turns a revert into its decoded reason before the wallet asks to sign.
          // The testnet RPC is load-balanced: right after a receipt, another node can still miss that block
          // (an approval looks absent). Simulate at the previous step's block, retrying while a node lacks it.
          // A contract made a moment ago may be missing on the node that serves this read: wait for its code,
          // or a call to it looks like a call to an empty address (it "succeeds" and estimates 24k gas).
          await retryAfterSend(async () => {
            if (((await testnetClient.getCode({ address: c.address }))?.length ?? 0) <= 2) throw new Error(`No contract at ${c.address} yet`)
          }, true)
          const { request } = await retryAfterSend(() => simulateCall(c, address, lastBlock), lastBlock !== undefined)
          // Estimate here and pass the limit, so a wallet whose own node lags cannot under-estimate it.
          const gas = await testnetClient
            .estimateContractGas({ account: address, address: c.address, abi: c.abi, functionName: c.functionName, args: c.args, ...(c.value ? { value: c.value } : {}) } as never)
            .then((g) => (g * 13n) / 10n)
            .catch(() => undefined)
          hash = await wallet.writeContract({ ...(request as object), ...(gas ? { gas } : {}), ...(fees ?? {}) } as never)
        }
        status[i] = { ...status[i], hash }
        setSteps([...status])
        setPhase('pending')
        toast.update(note, { body: flow.length > 1 ? `Step ${i + 1} of ${flow.length}: waiting for confirmation` : 'Waiting for confirmation', hash })
        const receipt = await waitForTestnetReceipt(hash, c.label)
        if (receipt.status !== 'success') throw new Error(`${c.label} reverted`)
        lastBlock = receipt.blockNumber
        status[i] = { ...status[i], state: 'done', contract: receipt.contractAddress ?? undefined }
        if (receipt.contractAddress) onDeployed?.(receipt.contractAddress)
        setSteps([...status])
      }
      setPhase('done')
      const last = [...status].reverse().find((s) => s.hash)
      toast.update(note, { tone: 'good', title: `${title}: confirmed`, body: status.some((s) => s.state === 'skipped') ? 'Allowance already in place, so one step was skipped.' : undefined, hash: last?.hash })
      return true
    } catch (e) {
      const i = status.findIndex((s) => s.state === 'running')
      if (i >= 0) status[i] = { ...status[i], state: 'failed' }
      setSteps([...status])
      const reason = describeLabsError(e)
      setError(reason)
      setPhase('failed')
      const rejected = !(e instanceof ReceiptTimeout) && /reject|denied|cancel/i.test(reason)
      toast.update(note, { tone: 'bad', title: rejected ? `${title}: cancelled` : `${title}: failed`, body: rejected ? 'You declined the request in your wallet.' : reason, hash: i >= 0 ? status[i].hash : undefined })
      return false
    } finally {
      setBusy(false)
      // Refresh now, and again shortly: a load-balanced node can still serve the block before the write.
      queryClient.invalidateQueries({ queryKey: ['labs'] })
      for (const ms of [2_500, 7_000]) setTimeout(() => void queryClient.invalidateQueries({ queryKey: ['labs'] }), ms)
    }
  }

  return { run, reset, steps, error, busy, phase, account: address, localKey }
}
