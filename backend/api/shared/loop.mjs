// A polling loop with back-off: after a failed pass the wait doubles up to a cap; a pass that succeeds resets it.

/** The wait after a pass: `every` after a success, double the last wait (from `every`) after a failure, at most `max`. */
export function nextDelay(prev, ok, every, max) {
  if (ok) return every
  return Math.min(max, Math.max(every, prev) * 2)
}

/**
 * Runs `pass` now and then again and again. `pass` resolves true on success; false or a throw is a failure. Passes
 * never overlap. `rpc` (optional) is told about each pass so the endpoint switch can count failures. Returns
 * `{ stop, state }`; `state()` gives the last wait and the failures in a row.
 */
export function backoffLoop(name, pass, { every, max = Math.max(every * 16, 5 * 60_000), rpc = null, log = console, timers = { setTimeout, clearTimeout } } = {}) {
  let wait = every
  let failures = 0
  let timer = null
  let stopped = false
  const run = async () => {
    let ok = false
    try {
      ok = (await pass()) !== false
    } catch (e) {
      log.error?.(`${name}: ${e?.shortMessage ?? e?.message ?? e}`)
    }
    if (ok) {
      failures = 0
      rpc?.passed()
    } else {
      failures++
      rpc?.failed()
    }
    wait = nextDelay(wait, ok, every, max)
    if (!ok && failures === 1) log.error?.(`${name}: pass failed; backing off (next in ${Math.round(wait / 1000)}s, at most ${Math.round(max / 1000)}s)`)
    if (!stopped) timer = timers.setTimeout(run, wait)
  }
  void run()
  return {
    stop() {
      stopped = true
      if (timer) timers.clearTimeout(timer)
    },
    state: () => ({ wait, failures }),
  }
}
