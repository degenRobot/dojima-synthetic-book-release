// One machine, several processes: the read-only API and the keeper lanes of the testnet experiments.
//
// Fly process groups would give each process its own machine. This runs them on one, the cheapest shape, at the
// cost of shared memory: a child that exits is restarted with backoff, the others keep running, and if this
// process dies the machine restarts.
//
// Services are defined in services.testnet.json, for the Synthetic Book. Each keeper lane runs
// in observe mode (reads, decides, logs, sends nothing) unless its own key is set as a Fly secret, and a child only
// ever receives its own key.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer, get } from 'node:http'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const config = JSON.parse(readFileSync(process.env.SERVICES_FILE ?? fileURLToPath(new URL('./services.testnet.json', import.meta.url)), 'utf8'))
const STATUS_PORT = Number(process.env.STATUS_PORT ?? 9100)
const MIN_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 60_000
/** A child that exits with 2 has refused its configuration; retrying fast would only repeat the refusal. */
const CONFIG_BACKOFF_MS = 300_000
const STABLE_MS = 60_000
/** Watchdog: how often to look, and how long a service or the machine may be in trouble before it is restarted. */
const WATCH_EVERY_MS = Number(process.env.WATCHDOG_EVERY_MS ?? 30_000)
const WATCH_GRACE_MS = Number(process.env.WATCHDOG_GRACE_MS ?? 120_000)
const WATCH_SILENT_LIMIT = Number(process.env.WATCHDOG_SILENT_LIMIT ?? 6)
const WATCH_LOW_MEMORY_LIMIT = Number(process.env.WATCHDOG_LOW_MEMORY_LIMIT ?? 4)
const WATCH_LOW_MEMORY_FRACTION = 0.05
/** A service the watchdog stopped is killed this long after SIGTERM; the machine exits this long after a stop. A lane that runs its own child (the Ponder lane) must stop it within both. */
export const KILL_AFTER_MS = 10_000
export const STOP_EXIT_MS = 8_000

const log = (event, fields = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), level: fields.level ?? 'info', event, svc: 'supervisor', ...fields }))

/** Every secret a service may name, so none of them leaks into a child that does not own it. */
const allSecrets = new Set(config.services.flatMap((s) => Object.keys(s.secrets ?? {})))

/** `BOOK_MODE=observe` (the service's name, upper-cased) keeps a lane from sending even when its key is set. */
const modeSwitch = (service) => `${service.name.toUpperCase().replace(/-/g, '_')}_MODE`

/**
 * The environment for one service: the machine's, minus every service's secrets, plus its own settings and its own
 * key under the name the lane reads. `execute` is null for a service that never sends (the API).
 */
export function environmentFor(service, env) {
  const out = {}
  for (const [k, v] of Object.entries(env)) if (!allSecrets.has(k)) out[k] = v
  Object.assign(out, config.env ?? {}, service.env ?? {})
  if (!service.executeEnv) return { env: out, execute: null }
  const keys = Object.entries(service.secrets ?? {}).filter(([secret]) => env[secret])
  const execute = keys.length > 0 && env[modeSwitch(service)] !== 'observe'
  if (execute) {
    for (const [secret, target] of keys) out[target] = env[secret]
    Object.assign(out, service.executeEnv)
  } else if (out.KEEPER_JOURNAL) {
    // A lane ties its journal to the address it acts as and refuses one written under another. Observe mode acts
    // as a placeholder address, so it keeps its own file; otherwise the lane could not start once its key is set.
    out.KEEPER_JOURNAL = out.KEEPER_JOURNAL.replace(/\.json$/, '.observe.json')
  }
  return { env: out, execute }
}

const names = (v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)

/**
 * Which services to start. `SERVICES` lists them exactly; otherwise every service not marked `default: false`, plus
 * any named in `SERVICES_ADD` (how an off-by-default service such as `sim-traders` is turned on with a Fly secret,
 * without restating the whole list). Names that match no service are returned in `unknown`.
 */
export function selectServices(cfg, env) {
  const wanted = names(env.SERVICES)
  const added = names(env.SERVICES_ADD)
  const services = cfg.services.filter((s) => (wanted.length ? wanted.includes(s.name) : s.default !== false || added.includes(s.name)))
  const unknown = [...wanted, ...added].filter((w) => !cfg.services.some((s) => s.name === w))
  return { services, unknown }
}

/**
 * One watchdog pass, as a pure decision. `silent` counts consecutive passes in which a running service gave no
 * answer at all on its health port (a timeout or a refused connection). An answer of any status resets the count:
 * a lane that says it is unhealthy, for example while RISE's RPC is down, is alive and a restart would not help.
 * `lowMemory` counts consecutive passes with almost no memory available; past the limit the whole machine is
 * restarted, because a machine that is out of memory stops answering everywhere at once.
 */
export function watchdogStep(prev, { probes, memory }, limits) {
  const silent = {}
  const restart = []
  // A probe may carry its service's own limit (services.testnet.json `watchdog.silentLimit`)
  for (const { service, answered, silentLimit } of probes) {
    const limit = silentLimit ?? limits.silent
    const n = answered ? 0 : (prev.silent?.[service] ?? 0) + 1
    if (n >= limit) restart.push(service)
    silent[service] = n >= limit ? 0 : n
  }
  const low = memory && memory.total > 0 && memory.available / memory.total < limits.lowMemoryFraction
  const lowMemory = low ? (prev.lowMemory ?? 0) + 1 : 0
  return { silent, lowMemory, restart, restartMachine: lowMemory >= limits.lowMemory }
}

/** MemTotal and MemAvailable in kB from /proc/meminfo, or null where there is none (a laptop). */
export function parseMeminfo(text) {
  const kb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(text)?.[1])
  const total = kb('MemTotal')
  const available = kb('MemAvailable')
  return Number.isFinite(total) && Number.isFinite(available) ? { total, available } : null
}

/**
 * The watchdog's limits for one service: the machine-wide grace after a start and silent passes before a restart,
 * unless the service sets its own under `watchdog` (the Ponder lane does: its HTTP port opens only after a slow
 * build and RPC connect on a throttled CPU).
 */
export function watchLimits(service) {
  return { graceMs: service?.watchdog?.graceMs ?? WATCH_GRACE_MS, silentLimit: service?.watchdog?.silentLimit ?? WATCH_SILENT_LIMIT }
}

const state = new Map()

function start(service) {
  const { env, execute } = environmentFor(service, process.env)
  const s = state.get(service.name) ?? { restarts: 0, backoff: MIN_BACKOFF_MS }
  const child = spawn(service.command[0], service.command.slice(1), { cwd: ROOT + (service.cwd ?? ''), env, stdio: 'inherit' })
  Object.assign(s, { child, stopping: false, startedAt: Date.now(), mode: execute === null ? 'n/a' : execute ? 'execute' : 'observe', exit: null })
  state.set(service.name, s)
  log('service_started', { service: service.name, product: service.product, mode: s.mode, pid: child.pid })
  child.on('exit', (code, signal) => {
    s.child = null
    s.exit = { code, signal, at: new Date().toISOString() }
    if (stopping) return
    const lived = Date.now() - s.startedAt
    if (lived > STABLE_MS) s.backoff = MIN_BACKOFF_MS
    const wait = code === 2 ? CONFIG_BACKOFF_MS : s.backoff
    s.backoff = Math.min(MAX_BACKOFF_MS, s.backoff * 2)
    s.restarts += 1
    log('service_exited', { level: 'error', service: service.name, code, signal, livedMs: lived, restartInMs: wait, restarts: s.restarts })
    s.timer = setTimeout(() => start(service), wait)
  })
}

const probe = (port, path) =>
  new Promise((resolve) => {
    const req = get({ host: '127.0.0.1', port, path, timeout: 3_000 }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve({ ok: res.statusCode === 200, status: res.statusCode, body: body.slice(0, 4_000) }))
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve({ ok: false, status: 0, body: '' }))
  })

/** One line per service: is it running, in which mode, and does its own health endpoint say it is healthy. */
async function status(services) {
  const rows = await Promise.all(
    services.map(async (service) => {
      const s = state.get(service.name)
      const health = s?.child && service.health ? await probe(service.health.port, service.health.path) : { ok: false, status: 0, body: '' }
      let detail = null
      try {
        detail = JSON.parse(health.body)
      } catch {}
      return {
        service: service.name,
        product: service.product,
        running: !!s?.child,
        mode: s?.mode ?? null,
        healthy: health.ok,
        restarts: s?.restarts ?? 0,
        lastExit: s?.exit ?? null,
        health: detail && typeof detail === 'object' ? { status: detail.status ?? null, reasons: detail.reasons ?? null, lastPassAt: detail.lastPassAt ?? null } : null,
      }
    }),
  )
  return { ok: rows.every((r) => r.running && r.healthy), services: rows }
}

const readMemory = () => {
  try {
    return parseMeminfo(readFileSync('/proc/meminfo', 'utf8'))
  } catch {
    return null
  }
}

let watch = { silent: {}, lowMemory: 0 }
/** Looks at every running service with a health port, and at free memory; restarts what has stopped answering. */
async function watchdog(services) {
  if (stopping) return
  const now = Date.now()
  const due = services.filter((sv) => sv.health && state.get(sv.name)?.child && !state.get(sv.name).stopping && now - state.get(sv.name).startedAt > watchLimits(sv).graceMs)
  const probes = await Promise.all(due.map(async (sv) => ({ service: sv.name, silentLimit: watchLimits(sv).silentLimit, answered: (await probe(sv.health.port, sv.health.path)).status !== 0 })))
  const memory = readMemory()
  const step = watchdogStep(watch, { probes, memory }, { silent: WATCH_SILENT_LIMIT, lowMemory: WATCH_LOW_MEMORY_LIMIT, lowMemoryFraction: WATCH_LOW_MEMORY_FRACTION })
  watch = step
  if (step.restartMachine) {
    log('watchdog_machine_restart', { level: 'error', reason: 'memory', availableKb: memory?.available, totalKb: memory?.total, passes: step.lowMemory })
    stop('watchdog')
    return
  }
  for (const name of step.restart) {
    const s = state.get(name)
    if (!s?.child) continue
    log('watchdog_service_restart', { level: 'error', service: name, reason: 'no answer on its health port', passes: watchLimits(services.find((sv) => sv.name === name)).silentLimit })
    const child = s.child
    s.stopping = true
    child.kill('SIGTERM')
    // a process too stuck to handle SIGTERM is killed; its exit handler starts the replacement either way
    setTimeout(() => s.child === child && child.kill('SIGKILL'), KILL_AFTER_MS).unref()
  }
}

let stopping = false
function stop(signal) {
  if (stopping) return
  stopping = true
  log('stopping', { signal })
  for (const s of state.values()) {
    clearTimeout(s.timer)
    s.child?.kill('SIGTERM')
  }
  // children release their journal locks on SIGTERM; give them a moment, then leave
  const code = signal === 'watchdog' ? 1 : 0
  setTimeout(() => process.exit(code), STOP_EXIT_MS).unref()
  const done = setInterval(() => {
    if ([...state.values()].every((s) => !s.child)) {
      clearInterval(done)
      process.exit(code)
    }
  }, 200)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { services, unknown } = selectServices(config, process.env)
  if (unknown.length) {
    log('unknown_services', { level: 'error', unknown, known: config.services.map((s) => s.name) })
    process.exit(2)
  }
  log('supervisor_started', { services: services.map((s) => s.name), statusPort: STATUS_PORT })
  for (const s of services) start(s)
  createServer(async (req, res) => {
    if (req.method !== 'GET' || (req.url !== '/status' && req.url !== '/')) return res.writeHead(404).end()
    const body = await status(services)
    res.writeHead(body.ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  }).listen(STATUS_PORT, '0.0.0.0')
  if (process.env.WATCHDOG !== 'off') setInterval(() => watchdog(services).catch((e) => log('watchdog_error', { level: 'error', error: String(e?.message ?? e) })), WATCH_EVERY_MS).unref()
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))
}
