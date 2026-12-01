// methods/workers/stallGuard.js
//
// Keeps polling workers alive when the database goes away underneath them.
//
// The outbox push worker skipped a tick while the previous batch was still
// running (so slow batches don't overlap). If a batch never settles -- a
// query stuck on a connection Mongo stopped answering, which the driver
// does not time out by default (socketTimeoutMS 0) -- that "still running"
// flag stayed set forever and outbound federation stopped for good, while
// the worker heartbeat (a separate timer) kept reporting it as running. The
// federation pull worker's `while (true)` loop had the same failure: one
// await that never settles and the loop never comes round again.
//
// Neither can cancel a hung database call, so both now stop WAITING for it
// after a deadline and carry on; the abandoned call finishes or fails on
// its own. That is safe because the work underneath is safe to overlap:
// outbox deliveries are claimed atomically with a lease, and pulled items
// are upserted.

/**
 * Wrap an async job so overlapping calls are skipped while it runs -- but
 * only for up to `stallMs`. After that the run is treated as wedged, `onStall`
 * is told, and the next call starts a fresh run. A wedged run that later
 * settles never clears the newer run's slot.
 *
 * Returns an async function: resolves true if it ran the job, false if it
 * skipped because a (non-stalled) run was in progress. Never throws; errors
 * go to `onError`.
 */
export function guardedTick(job, { stallMs, onError = () => {}, onStall = () => {}, now = Date.now } = {}) {
  let current = null; // { startedAt }
  return async function tick(...args) {
    if (current) {
      const age = now() - current.startedAt;
      if (age < stallMs) return false;
      onStall(age);
    }
    const mine = { startedAt: now() };
    current = mine;
    try {
      await job(...args);
    } catch (err) {
      onError(err);
    } finally {
      if (current === mine) current = null;
    }
    return true;
  };
}

/**
 * Resolve/reject with `promise`, or reject with a StallError after `ms`.
 * Does not cancel the underlying work.
 */
export class StallError extends Error {
  constructor(label, ms) {
    super(`${label} did not finish within ${ms}ms; moving on`);
    this.name = "StallError";
  }
}

export function withDeadline(promise, ms, label = "work") {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new StallError(label, ms)), ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise), deadline]).finally(() => clearTimeout(timer));
}
