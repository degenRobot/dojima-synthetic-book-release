import { useEffect, useSyncExternalStore } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { createPublicClient, webSocket, type Address, type Log } from 'viem'
import { labsSources } from '@dojima/book-sdk'
import { riseTestnet } from '../config/chain'
import { bookMarkets } from '../config/tradeMarkets'
import { testnetClient } from '../kit/onchain'
import raw from '../../../deploy/testnet.json'

/**
 * Live chain updates for the experiments. One WebSocket to the RISE testnet node carries a `newHeads` and an
 * address-filtered `logs` subscription; RISE emits logs per shred, so an event reaches the page within the block
 * it lands in. The raw `shreds` stream (every transaction on the chain, ~500 messages a second on testnet) is too
 * heavy for a browser tab, so it is not used here; HTTP polling keeps reads bounded.
 * When the socket fails or drops, both subscriptions fall back to HTTP polling and the status says so.
 */
export type LiveMode = 'connecting' | 'websocket' | 'polling'
export type LiveState = { mode: LiveMode; block?: bigint; lastEventAt?: number; events: number }

/** Every experiment contract, plus synthetic books on other markets that the shared source list does not name yet. */
export const EXPERIMENT_ADDRESSES: Address[] = [
  ...labsSources(raw).map((s) => s.address),
  ...bookMarkets()
    .map((m) => m.book.address)
    .filter((a) => !labsSources(raw).some((s) => s.address.toLowerCase() === a.toLowerCase())),
]

let state: LiveState = { mode: 'connecting', events: 0 }
const listeners = new Set<() => void>()
const logListeners = new Set<(logs: Log[]) => void>()
function set(next: Partial<LiveState>) {
  state = { ...state, ...next }
  for (const l of listeners) l()
}

let refs = 0
let stop: (() => void) | undefined

function onLogs(logs: Log[]) {
  if (!logs.length) return
  set({ lastEventAt: Date.now(), events: state.events + logs.length })
  for (const l of logListeners) l(logs)
}

function poll() {
  const a = testnetClient.watchBlockNumber({ poll: true, pollingInterval: 3_000, emitOnBegin: true, onBlockNumber: (block) => set({ block }) })
  const b = testnetClient.watchEvent({ address: EXPERIMENT_ADDRESSES, poll: true, pollingInterval: 4_000, onLogs })
  set({ mode: 'polling' })
  return () => {
    a()
    b()
  }
}

function start(): () => void {
  let fellBack = false
  let stopPolling: (() => void) | undefined
  let unBlocks = () => {}
  let unLogs = () => {}
  const ws = createPublicClient({
    chain: riseTestnet,
    transport: webSocket(riseTestnet.rpcUrls.default.webSocket![0], { reconnect: { attempts: 3, delay: 2_000 }, timeout: 8_000 }),
  })
  const fallBack = () => {
    if (fellBack) return
    fellBack = true
    unBlocks()
    unLogs()
    stopPolling = poll()
  }
  unBlocks = ws.watchBlockNumber({
    onBlockNumber: (block) => set({ block, mode: fellBack ? 'polling' : 'websocket' }),
    onError: fallBack,
  })
  unLogs = ws.watchEvent({ address: EXPERIMENT_ADDRESSES, onLogs, onError: fallBack })
  // A socket that never opens raises no error in some browsers; give it eight seconds to deliver a head.
  const timer = setTimeout(() => state.block === undefined && fallBack(), 8_000)
  return () => {
    clearTimeout(timer)
    if (!fellBack) {
      unBlocks()
      unLogs()
    }
    stopPolling?.()
  }
}

function retain() {
  if (refs++ === 0 && typeof window !== 'undefined') stop = start()
  return () => {
    if (--refs === 0) {
      stop?.()
      stop = undefined
      set({ mode: 'connecting' })
    }
  }
}

export function onExperimentLogs(fn: (logs: Log[]) => void) {
  logListeners.add(fn)
  return () => void logListeners.delete(fn)
}

export function useLive(): LiveState {
  useEffect(retain, [])
  return useSyncExternalStore(
    (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
    () => state,
  )
}

/**
 * Mounted once by the experiments shell: any event from an experiment contract refreshes every `['labs', …]`
 * query (balances, positions, pool totals, activity) at most once a second, instead of waiting for the next poll.
 */
export function useRefreshOnEvents() {
  const qc = useQueryClient()
  useEffect(() => {
    const release = retain()
    let pending: ReturnType<typeof setTimeout> | undefined
    const off = onExperimentLogs(() => {
      if (pending) return
      pending = setTimeout(() => {
        pending = undefined
        void qc.invalidateQueries({ queryKey: ['labs'] })
      }, 1_000)
    })
    return () => {
      off()
      clearTimeout(pending)
      release()
    }
  }, [qc])
}
