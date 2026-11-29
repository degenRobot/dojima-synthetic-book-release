// When /labs/health turns unhealthy because of what Ponder serves (shared/ponder.mjs, `ponderFaults`), and the
// warnings that need a person but are not a data fault.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyLabs, labsConfig, labsRoute } from './labs.mjs'
const NETWORKS = { testnet: { chainId: 11155931, rpc: 'https://testnet.riselabs.xyz' } }
import { FALLBACK_LIMIT_MS, MISMATCH_ROUNDS, NO_COMPARISON_MS, READY_GRACE_MS, createPonder, ponderFaults } from './shared/ponder.mjs'

const MIN = 60_000
const NOW = 1_800_000_000_000
const ledgerPath = new URL('../../deploy/testnet.json', import.meta.url)
const config = () => labsConfig({ LABS_ADDRESSES: ledgerPath.pathname }, NETWORKS.testnet)

/** A flows comparison whose ETH book differs in fills and volume, served and at the block */
const MISMATCH = {
  flows: {
    markets: [
      { market: 'ETH', match: false, block: '100', served: { match: false, differing: [{ field: 'fills' }, { field: 'volume' }] }, atBlock: { match: false, differing: [{ field: 'fills' }] } },
      { market: 'BTC', match: true, served: { match: true, differing: [] }, atBlock: { match: true, differing: [] } },
    ],
  },
  history: { markets: [{ market: 'ETH', match: false, common: { match: false, checked: 48, mismatched: [{ block: 1, differing: [{ field: 'mark' }] }] }, check: { match: true } }] },
}
const health = (over = {}) => ({ serves: ['flows', 'history'], ready: true, stale: false, ageMs: 5000, readySince: NOW - 60 * MIN, staleSince: null, comparison: MISMATCH, ...over })
const round = (at, flows, history = true) => ({ at, flows, history })
/** Rounds once a minute up to now, newest last */
const rounds = (flows) => flows.map((f, i) => round(NOW - (flows.length - 1 - i) * MIN, f))
const comparable = { flows: NOW, history: NOW }

test('the thresholds fit a comparison that runs once a minute', () => {
  assert.equal(MISMATCH_ROUNDS, 3)
  assert.equal(NO_COMPARISON_MS, 15 * MIN)
  assert.equal(READY_GRACE_MS, 15 * MIN)
  assert.equal(FALLBACK_LIMIT_MS, 5 * MIN)
})

test('mismatch: only the last 3 comparable rounds all mismatching is a fault, and it names the market and fields', () => {
  const f = (xs) => ponderFaults({ health: health(), rounds: rounds(xs), lastComparableAt: comparable, now: NOW })
  assert.deepEqual(f([true, false, false]), [], 'two mismatches in a row stay healthy')
  assert.deepEqual(f([false, false, true, false]), [], 'a match in between resets it')
  const three = f([true, false, false, false])
  assert.equal(three.length, 1)
  assert.equal(three[0], 'ponder flows: the comparison with our own data mismatched in the last 3 comparable rounds: ETH served fills, volume; at block 100 fills')
  // Rounds that could not compare are skipped, not counted as a match
  assert.equal(f([false, null, false, null, false]).length, 1)
  // History is named the same way
  const h = ponderFaults({ health: health(), rounds: [false, false, false].map((x, i) => round(NOW - (2 - i) * MIN, true, x)), lastComparableAt: comparable, now: NOW })
  assert.deepEqual(h, ['ponder history: the comparison with our own data mismatched in the last 3 comparable rounds: ETH 1 of 48 common points (mark)'])
})

test('no comparable round for 15 minutes is a fault, but not within 15 minutes of Ponder becoming ready', () => {
  const f = (readyFor, lastAt) => ponderFaults({ health: health({ readySince: NOW - readyFor, comparison: { reason: 'Ponder is not ready', flows: { reason: 'our flows scan has not caught up' } } }), rounds: [], lastComparableAt: { flows: lastAt, history: NOW }, now: NOW })
  assert.deepEqual(f(14 * MIN, undefined), [], 'a restart: ready for 14 minutes, nothing compared yet')
  assert.deepEqual(f(60 * MIN, NOW - 14 * MIN), [], 'compared 14 minutes ago')
  assert.deepEqual(f(16 * MIN, undefined), ['ponder flows: no comparable round for the 16 min Ponder has been ready; the comparison cannot check what is served (our flows scan has not caught up)'])
  assert.deepEqual(f(60 * MIN, NOW - 16 * MIN), ['ponder flows: no comparable round for 16 min; the comparison cannot check what is served (our flows scan has not caught up)'])
})

test('falling back: Ponder stale for over 5 minutes, or requests still falling back for over 5 minutes, is a fault', () => {
  const stale = (forMs) => ponderFaults({ health: health({ ready: false, stale: true, readySince: null, staleSince: NOW - forMs }), rounds: [], lastComparableAt: comparable, now: NOW })
  assert.deepEqual(stale(4 * MIN), [], 'a restart or a backup pause')
  assert.deepEqual(stale(6 * MIN), ['ponder: serves flows and history but has been not ready for 6 min; those routes answer from our own data meanwhile'])
  const behind = ponderFaults({ health: health({ stale: true, ageMs: 400_000, staleSince: NOW - 6 * MIN }), rounds: [], lastComparableAt: comparable, now: NOW })
  assert.match(behind[0], /has been behind for 6 min \(400s behind now\)/)
  // Ponder looks fine, but its answers keep failing (timeouts): judged from the requests themselves
  const requests = (since, last) => ponderFaults({ health: health(), rounds: [], lastComparableAt: comparable, fallingBack: { flows: { since: NOW - since, last: NOW - last } }, now: NOW })
  assert.deepEqual(requests(4 * MIN, 0), [])
  assert.deepEqual(requests(6 * MIN, 30_000), ['ponder flows: requests have been answered from our own data for 6 min though Ponder looks ready; see coverage.sourceFallback on the route'])
  assert.deepEqual(requests(6 * MIN, 3 * MIN), [], 'no request has fallen back for 3 minutes: no evidence it still does')
})

test('a data set Ponder does not serve never makes the API unhealthy', () => {
  const h = health({ serves: [], ready: false, stale: true, readySince: null, staleSince: NOW - 60 * MIN })
  assert.deepEqual(ponderFaults({ health: h, rounds: rounds([false, false, false]), lastComparableAt: {}, now: NOW }), [])
})

test('through the client: rounds and served requests feed the reasons; a served answer clears the fallback', async () => {
  let clock = NOW
  const p = createPonder({ sources: { flows: 'ponder', history: 'own' }, now: () => clock })
  for (let i = 0; i < 3; i++) p.recordRound(round(clock + i * MIN, false, null))
  clock += 2 * MIN
  p.setComparison(MISMATCH)
  assert.match(p.faults().find((r) => r.startsWith('ponder flows: the comparison')), /ETH served fills, volume/)
  p.noteServed('flows', false)
  clock += 6 * MIN
  p.noteServed('flows', false)
  assert.ok(p.faults().some((r) => r.includes('requests have been answered from our own data for 6 min')))
  p.noteServed('flows', true)
  assert.ok(!p.faults().some((r) => r.includes('requests have been answered')))
})

test('warnings: a low sim funder is shown without changing healthy or the status; nothing when the sim is off', () => {
  const c = config()
  const s = { ...emptyLabs(c), backfilled: true, lastScanAt: NOW, lastSuccessAt: NOW }
  const get = (sim) => labsRoute(new URL('http://x/labs/health'), c, s, NOW, { startedAt: NOW - 1000, sim: () => sim })
  const low = get({ configured: true, funderLow: true, funderBalances: { usdc: '2500000', gas: '1000000000000000', wantedUsdc: '50000000', wantedGas: '2000000000000000', usdcLow: true, gasLow: true } })
  assert.equal(low.status, 200)
  assert.deepEqual([low.body.healthy, low.body.reasons], [true, []])
  assert.deepEqual(low.body.warnings, ['sim-traders: the funder is low (USDC 2.5 for 50 wanted; gas 0.001 ETH for 0.002 ETH wanted); top it up, or the simulated wallets stop being refilled'])
  assert.deepEqual(get({ configured: true, funderLow: false }).body.warnings, [])
  assert.deepEqual(get({ configured: false, note: 'Set SIM_SUMMARY_FILE' }).body.warnings, [])
  assert.deepEqual(get({ configured: true, running: false }).body.warnings, [])
  assert.deepEqual(labsRoute(new URL('http://x/labs/health'), c, s, NOW, { startedAt: NOW - 1000 }).body.warnings, [])
})
