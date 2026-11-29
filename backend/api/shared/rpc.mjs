// The labs lanes' RPC: one viem client whose requests go to a primary endpoint (on Fly the indexing RPC, which took
// our load with no 429s) and, after several failed passes in a row, to the public one until the primary has had a
// rest. The loops report each pass with `passed()` or `failed()`; the client itself never retries on its own.
import { createPublicClient, custom, http } from 'viem'

/** Failed passes in a row, over every loop, before the switch to the fallback */
export const FAIL_LIMIT = 3
/** How long the fallback is used before the primary is tried again */
export const PRIMARY_REST_MS = 10 * 60_000

/** Labs lanes' endpoints: LABS_RPC, then the Fly default LABS_RPC_DEFAULT, then RISE_RPC or the network's public RPC. */
export function labsRpcUrls(env, networkRpc) {
  const fallback = env.LABS_RPC_FALLBACK || env.RISE_RPC || networkRpc
  const primary = env.LABS_RPC || env.LABS_RPC_DEFAULT || fallback
  return { primary, fallback: fallback === primary ? null : fallback }
}

/**
 * A switch between two endpoints. `transports` maps 'primary' and 'fallback' to objects with `request()` (tests pass
 * fakes; `rpcSwitch` builds viem http transports). Without a fallback it never switches.
 */
export function createRpcSwitch({ primary, fallback, transports, failLimit = FAIL_LIMIT, restMs = PRIMARY_REST_MS, now = () => Date.now(), log = console }) {
  let using = 'primary'
  let failedInRow = 0
  let since = now()
  let switches = 0
  const use = (which, why) => {
    if (which === using) return
    using = which
    since = now()
    switches++
    failedInRow = 0
    log.error?.(`labs rpc: now using the ${which} endpoint (${why})`)
  }
  const check = () => {
    if (using === 'fallback' && now() - since >= restMs) use('primary', 'retrying it after a rest')
  }
  return {
    request(args) {
      check()
      return transports[using].request(args)
    },
    passed() {
      failedInRow = 0
    },
    failed() {
      failedInRow++
      if (fallback && using === 'primary' && failedInRow >= failLimit) use('fallback', `${failedInRow} failed passes in a row`)
    },
    status() {
      check()
      // Hosts only: a URL could carry a key
      const host = (u) => {
        try {
          return u ? new URL(u).host : null
        } catch {
          return null
        }
      }
      return { using, endpoint: host(using === 'primary' ? primary : fallback), primary: host(primary), fallback: host(fallback), failedInRow, since, switches }
    },
  }
}

/** The shared client for every labs lane, and its switch (for `/labs/health`). */
export function rpcSwitch(urls, { timeout = 12_000, log = console } = {}) {
  const make = (url) => http(url, { timeout, retryCount: 0 })({ retryCount: 0 })
  const sw = createRpcSwitch({ ...urls, transports: { primary: make(urls.primary), fallback: urls.fallback ? make(urls.fallback) : null }, log })
  const client = createPublicClient({ transport: custom({ request: (args) => sw.request(args) }, { retryCount: 0 }) })
  return { client, rpc: sw }
}
