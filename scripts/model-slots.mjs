// model-slots.mjs — one shared pool of model-call slots per review run (#217).
//
// A local run with several lenses (and, with #212, several fallback models per
// lens) could start any number of model calls at once. That hits provider rate
// limits and makes the spend of a run hard to predict. Every model call in a
// run now goes through one pool of N slots (default 3):
//
//   * A task holds ONE slot for its whole life: its retries and follow-ups run
//     inside the same schedule() call, so a fallback never jumps the queue and
//     never needs a second slot. #212's chain is one task:
//
//         pool.schedule(async ({ signal }) => {
//           for (const model of chain) {
//             if (signal.aborted) break;      // optional: the run was cancelled
//             try { return await call(model); } catch (e) { if (isFatal(e)) throw e; }
//           }
//         });
//
//   * A fatal error (budget or quota, auth, config — anything that would make
//     every later call fail the same way) cancels the queued tasks, which then
//     never start. Tasks already running finish; their `signal` is aborted so a
//     chain can stop before its next attempt. A non-fatal failure (one lens's
//     bad output, a timeout) cancels nothing.
//
// What counts as fatal is the caller's `isFatal(error)`. The default only
// trusts errors explicitly marked `fatal: true`, so nothing is cancelled unless
// the caller says so.
//
// Size: --slots N, else BPR_SLOTS, else 3.

export const DEFAULT_SLOTS = 3;
// More slots than this is unbounded parallelism under another name: a run has
// at most a handful of lenses, and each holds one slot for its whole chain.
export const MAX_SLOTS = 16;

/** Thrown to the callers of tasks that were queued when the pool was cancelled. */
export class SlotsCancelledError extends Error {
  constructor(cause) {
    super(`cancelled before it started: ${cause?.message ?? String(cause)}`, { cause });
    this.name = "SlotsCancelledError";
  }
}

/** The default fatal predicate: only an error that says so. */
export function isFatalError(error) {
  return error !== null && typeof error === "object" && error.fatal === true;
}

/**
 * Parse a pool size. Digits only: "1.5", "1e2" and "3x" are mistakes, not 1, 100
 * and 3. Capped at MAX_SLOTS.
 */
export function parseSlots(value, source) {
  const s = String(value ?? "").trim();
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${source} must be a positive integer, got ${JSON.stringify(value)}`);
  }
  if (n > MAX_SLOTS) throw new Error(`${source} must be at most ${MAX_SLOTS}, got ${n}`);
  return n;
}

/** Pool size and where it came from: the flag, then BPR_SLOTS, then the default. */
export function resolveSlots({ flag = null, env = {} } = {}) {
  if (flag != null) return { slots: parseSlots(flag, "--slots"), source: "--slots" };
  if (env.BPR_SLOTS != null && env.BPR_SLOTS !== "") return { slots: parseSlots(env.BPR_SLOTS, "BPR_SLOTS"), source: "BPR_SLOTS" };
  return { slots: DEFAULT_SLOTS, source: "default" };
}

/**
 * Create a pool of `size` slots.
 *
 * @param {object}   [opts]
 * @param {number}   [opts.size=3]                 slots, a positive integer
 * @param {(error: unknown) => boolean} [opts.isFatal=isFatalError]
 *        decides whether a task's error cancels the queued tasks. If it throws,
 *        the error is treated as fatal: a broken classifier stops spending
 *        rather than letting every queued call start.
 * @returns {{
 *   size: number,
 *   schedule: <T>(task: (slot: {signal: AbortSignal}) => T | Promise<T>) => Promise<T>,
 *   cancel: (reason: unknown) => void,
 *   readonly running: number,
 *   readonly queued: number,
 *   readonly isCancelled: boolean,
 *   readonly cancelled: unknown,
 * }}
 */
export function createSlotPool({ size = DEFAULT_SLOTS, isFatal = isFatalError } = {}) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_SLOTS) {
    throw new RangeError(`slot pool size must be an integer from 1 to ${MAX_SLOTS}, got ${size}`);
  }
  const queue = [];              // { task, resolve, reject }, FIFO
  const controller = new AbortController();
  let running = 0;
  // Whether the pool is cancelled is its own flag, not the truthiness of the
  // reason: a task may throw "" or 0, and that must still stop the queue.
  let isCancelled = false;
  let cancelled = null;          // the first fatal reason, once cancelled

  function cancel(reason) {
    if (isCancelled) return;
    isCancelled = true;
    cancelled = reason ?? new Error("cancelled");
    controller.abort(cancelled);
    for (const job of queue.splice(0)) job.reject(new SlotsCancelledError(cancelled));
  }

  function fatal(error) {
    try { return Boolean(isFatal(error)); } catch { return true; }
  }

  function next() {
    while (running < size && queue.length) {
      const job = queue.shift();
      running++;
      // Promise.resolve().then(...) also turns a synchronous throw into a rejection.
      Promise.resolve()
        .then(() => job.task({ signal: controller.signal }))
        .then(job.resolve, (error) => {
          if (fatal(error)) cancel(error);
          job.reject(error);
        })
        .finally(() => { running--; next(); });
    }
  }

  function schedule(task) {
    if (typeof task !== "function") throw new TypeError("schedule() needs a function");
    if (isCancelled) return Promise.reject(new SlotsCancelledError(cancelled));
    return new Promise((resolve, reject) => {
      queue.push({ task, resolve, reject });
      next();
    });
  }

  return {
    size,
    schedule,
    cancel,
    get running() { return running; },
    get queued() { return queue.length; },
    get isCancelled() { return isCancelled; },
    /** The reason the pool was cancelled with (may itself be falsy); null until then. Test isCancelled. */
    get cancelled() { return cancelled; },
  };
}
