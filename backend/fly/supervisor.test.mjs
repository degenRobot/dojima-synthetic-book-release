import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { environmentFor, parseMeminfo, selectServices, watchLimits, watchdogStep } from './supervisor.mjs'

const config = JSON.parse(readFileSync(new URL('./services.testnet.json', import.meta.url), 'utf8'))
const svc = (name) => config.services.find((s) => s.name === name)
const machine = { PATH: '/bin', BOOK_KEEPER_KEY: '0xbook', BOOK_BTC_KEEPER_KEY: '0xbookbtc', SIM_FUNDER_KEY: '0xsim' }

test('a lane only ever sees its own key, under the name it reads', () => {
  const book = environmentFor(svc('book'), machine)
  assert.equal(book.execute, true)
  assert.equal(book.env.KEEPER_TESTNET_PRIVATE_KEY, '0xbook')
  assert.equal(book.env.KEEPER_EXECUTE, 'YES')
  for (const k of ['BOOK_KEEPER_KEY', 'BOOK_BTC_KEEPER_KEY', 'SIM_FUNDER_KEY', 'KEEPER_PRIVATE_KEY']) assert.equal(book.env[k], undefined, k)

  const btc = environmentFor(svc('book-btc'), machine)
  assert.equal(btc.env.KEEPER_TESTNET_PRIVATE_KEY, '0xbookbtc')
  assert.equal(btc.env.BOOK_KEEPER_KEY, undefined)

})

test('the API never receives a key and never executes', () => {
  const api = environmentFor(svc('api'), machine)
  assert.equal(svc('api').health.path, '/health')
  assert.equal(api.execute, null)
  assert.ok(!Object.values(api.env).some((v) => String(v).startsWith('0xbook') || v === '0xsim'))
  assert.equal(api.env.PORT, '8080')
})

test('without its key a lane observes; with it, MODE=observe still holds it back', () => {
  const none = environmentFor(svc('book'), { PATH: '/bin' })
  assert.equal(none.execute, false)
  assert.equal(none.env.KEEPER_EXECUTE, undefined)
  assert.equal(none.env.KEEPER_TESTNET_PRIVATE_KEY, undefined)

  // observe mode writes its own journal, so the execute journal is never created under the placeholder address
  assert.equal(none.env.KEEPER_JOURNAL, '/data/book-journal.observe.json')
  assert.equal(environmentFor(svc('book'), machine).env.KEEPER_JOURNAL, '/data/book-journal.json')

  const held = environmentFor(svc('book'), { ...machine, BOOK_MODE: 'observe' })
  assert.equal(held.execute, false)
  assert.equal(held.env.KEEPER_EXECUTE, undefined)
  assert.equal(held.env.KEEPER_TESTNET_PRIVATE_KEY, undefined)
})

test('every service names a product, a health endpoint and its own journal', () => {
  const journals = new Set()
  for (const s of config.services) {
    assert.ok(['shared', 'book'].includes(s.product), s.name)
    assert.ok(s.health?.port && s.health?.path, s.name)
    if (s.executeEnv) {
      assert.ok(s.env.KEEPER_JOURNAL.startsWith('/data/'), s.name)
      assert.ok(!journals.has(s.env.KEEPER_JOURNAL), `${s.name} shares a journal`)
      journals.add(s.env.KEEPER_JOURNAL)
    }
  }
  const ports = config.services.map((s) => s.health.port)
  assert.equal(new Set(ports).size, ports.length, 'health ports collide')
})

test('the simulated traders get only the funder key, and observe without it', () => {
  const sim = environmentFor(svc('sim-traders'), machine)
  assert.equal(sim.execute, true)
  assert.equal(sim.env.KEEPER_TESTNET_PRIVATE_KEY, '0xsim')
  assert.equal(sim.env.KEEPER_EXECUTE, 'YES')
  for (const k of ['BOOK_KEEPER_KEY', 'SIM_FUNDER_KEY', 'KEEPER_PRIVATE_KEY']) assert.equal(sim.env[k], undefined, k)
  assert.equal(sim.env.SIM_WALLETS_FILE, '/data/sim-traders.json')
  const none = environmentFor(svc('sim-traders'), { PATH: '/bin' })
  assert.equal(none.execute, false)
  assert.equal(none.env.KEEPER_JOURNAL, '/data/sim-traders-journal.observe.json')
  assert.equal(environmentFor(svc('sim-traders'), { ...machine, SIM_TRADERS_MODE: 'observe' }).execute, false)
})

test('off-by-default services start only when named', () => {
  const names = (env) => selectServices(config, env).services.map((s) => s.name)
  assert.ok(!names({}).includes('sim-traders'))
  assert.ok(names({ SERVICES_ADD: 'sim-traders' }).includes('sim-traders'))
  assert.ok(names({ SERVICES_ADD: 'sim-traders' }).includes('book'))
  assert.deepEqual(names({ SERVICES: 'api,sim-traders' }), ['api', 'sim-traders'])
  assert.deepEqual(selectServices(config, { SERVICES_ADD: 'sim-trader' }).unknown, ['sim-trader'])
})

const limits = { silent: 3, lowMemory: 2, lowMemoryFraction: 0.05 }
const roomy = { total: 1000, available: 400 }

test('watchdog restarts a service only after it gives no answer for the whole limit', () => {
  let w = { silent: {}, lowMemory: 0 }
  for (let i = 0; i < 2; i++) {
    w = watchdogStep(w, { probes: [{ service: 'api', answered: false }, { service: 'book', answered: true }], memory: roomy }, limits)
    assert.deepEqual(w.restart, [])
  }
  w = watchdogStep(w, { probes: [{ service: 'api', answered: false }, { service: 'book', answered: true }], memory: roomy }, limits)
  assert.deepEqual(w.restart, ['api'])
  assert.equal(w.silent.api, 0, 'the count starts again for the replacement')
  assert.equal(w.restartMachine, false)
})

test('one answer, healthy or not, resets the count', () => {
  let w = watchdogStep({ silent: { api: 2 }, lowMemory: 0 }, { probes: [{ service: 'api', answered: true }], memory: roomy }, limits)
  assert.equal(w.silent.api, 0)
  w = watchdogStep(w, { probes: [{ service: 'api', answered: false }], memory: roomy }, limits)
  assert.deepEqual(w.restart, [])
})

test('watchdog restarts the machine when memory stays almost gone, and not on one bad reading', () => {
  const tight = { total: 461_000, available: 5_000 }
  let w = watchdogStep({ silent: {}, lowMemory: 0 }, { probes: [], memory: tight }, limits)
  assert.equal(w.restartMachine, false)
  w = watchdogStep(w, { probes: [], memory: roomy }, limits)
  assert.equal(w.lowMemory, 0)
  w = watchdogStep(w, { probes: [], memory: tight }, limits)
  w = watchdogStep(w, { probes: [], memory: tight }, limits)
  assert.equal(w.restartMachine, true)
})

test('no memory reading never restarts the machine', () => {
  const w = watchdogStep({ silent: {}, lowMemory: 5 }, { probes: [], memory: null }, limits)
  assert.equal(w.restartMachine, false)
})

test('meminfo is read in kB', () => {
  assert.deepEqual(parseMeminfo('MemTotal:         472356 kB\nMemFree:            5120 kB\nMemAvailable:       5632 kB\n'), { total: 472356, available: 5632 })
  assert.equal(parseMeminfo('nothing here'), null)
})
