import { createServer } from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { blockHashReader, emptyLabs, labsConfig, labsIndexRoute, labsRoute, syncLabs } from './labs.mjs'
import { labsReaderFromEnv, labsStateRoute } from './labs-state.mjs'
import { historyFromEnv } from './book/history.mjs'
import { flowsFromEnv } from './book/flows.mjs'
import { simSummary } from './book/state.mjs'
import { backoffLoop } from './shared/loop.mjs'
import { rpcSwitch } from './shared/rpc.mjs'
import { createPonder, indexSources } from './shared/ponder.mjs'

const LOCAL = 'http://localhost'

export function handler(getState, { config, reader, history, flows, health, ponder }) {
  const cache = new Map()

  function cached(key, make) {
    const now = Date.now()
    const hit = cache.get(key)
    if (hit && now - hit.at < 2000) return hit.value
    const value = make()
    if (!value) return undefined
    if (cache.size >= 500) cache.clear()
    const entry = { at: now, value }
    cache.set(key, entry)
    value.then((result) => {
      if (result.status !== 200 && cache.get(key) === entry) cache.delete(key)
    }, () => {
      if (cache.get(key) === entry) cache.delete(key)
    })
    return value
  }

  return async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Cache-Control', 'no-store')
    const send = ({ status, body }) => {
      res.statusCode = status
      if (body.retryAfter) res.setHeader('Retry-After', String(body.retryAfter))
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET')
      return send({ status: 405, body: { error: 'Read-only API' } })
    }
    try {
      const url = new URL(req.url, LOCAL)
      const path = url.pathname
      if (path === '/live') return send({ status: 200, body: { ok: true, now: Date.now() } })
      const state = getState()
      if (path === '/health' || path === '/book/health') {
        url.pathname = '/labs/health'
        return send(labsRoute(url, config, state, Date.now(), health))
      }
      if (!/^\/book(?:\/|$)/.test(path)) return send({ status: 404, body: { error: 'Not found' } })
      const feed = /^\/book\/(?:activity|summary)$/.test(path)
      url.pathname = path === '/book/readiness' || feed ? path.replace('/book/', '/labs/') : '/labs' + path
      const result = await cached(path + url.search, () => feed
        ? labsIndexRoute(url, config, state, Date.now(), health)
        : labsStateRoute(url, config, state, reader, history, flows, undefined, ponder))
      if (result?.status === 200) res.setHeader('Cache-Control', 'public, max-age=2')
      return send(result ?? { status: 404, body: { error: 'Not found' } })
    } catch {
      return send({ status: 500, body: { error: 'Book API could not complete the request' } })
    }
  }
}

export async function main() {
  const env = {
    ...process.env,
    LABS_ADDRESSES: process.env.LABS_ADDRESSES || fileURLToPath(new URL('../../deploy/testnet.json', import.meta.url)),
  }
  const lc = labsConfig(env, { chainId: 11155931, rpc: 'https://testnet.riselabs.xyz' })
  const port = Number(env.PORT ?? 8080)
  let labs = lc && emptyLabs(lc)
  // Every labs lane shares one client: the indexing RPC on Fly, the public one after repeated failures (shared/rpc.mjs)
  const shared = lc ? rpcSwitch({ primary: lc.rpc, fallback: lc.rpcFallback }) : null
  const history = historyFromEnv(env, lc, shared?.client)
  const flows = flowsFromEnv(env, lc, shared?.client)
  const ponder = env.PONDER_URL ? createPonder({ url: env.PONDER_URL, sources: indexSources(env) }) : null
  // `sim`: the simulated traders' summary, for the funder-low warning (only when SIM_SUMMARY_FILE is set)
  // `blockHash`: the hash a /labs/activity cursor records of its first page's block, and a later page checks
  const health = { history, flows, rpc: shared?.rpc, ponder, startedAt: Date.now(), sim: () => simSummary(process.env.SIM_SUMMARY_FILE), blockHash: shared ? blockHashReader(shared.client) : undefined }
  const server = createServer(
    handler(() => labs, { config: lc, reader: labsReaderFromEnv(env, lc, shared.client), history, flows, health, ponder }),
  )
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  server.listen(port, () => console.log(`Synthetic Book API listening on ${port}`))
  // Each loop backs off after a failed pass (shared/loop.mjs) and reports to the RPC switch
  const rpc = shared?.rpc
  if (lc) {
    console.log(`Testnet activity: ${lc.sources.length} contracts; RPC ${rpc.status().endpoint}${lc.rpcFallback ? `, fallback ${rpc.status().fallback}` : ''}`)
    backoffLoop(
      'testnet activity',
      async () => {
        labs = await syncLabs(lc, labs, shared.client)
        if (labs.error) console.error(labs.error)
        return !labs.error
      },
      { every: lc.interval, rpc },
    )
  }
  if (history) {
    console.log(`Pool history: ${history.books.map((b) => b.market).join(', ')}`)
    backoffLoop('pool history sample', () => history.sample(), { every: history.sampleMs, max: history.sampleMs, rpc })
    // Idle passes (nothing left to fill) cost nothing, so the loop keeps running to fill gaps after downtime
    backoffLoop('pool history backfill', () => history.backfillStep(), { every: history.backfillMs, max: 60_000, rpc })
  }
  if (flows) {
    console.log(`Pool flows: ${flows.books.map((b) => b.market).join(', ')}`)
    backoffLoop('pool flows', () => flows.sync(), { every: flows.syncMs, rpc })
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
