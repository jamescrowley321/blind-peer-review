// child-reaper.mjs — stop a runner's reviewer processes on every way out (#244).
//
// Both local runners (run-local.mjs and dispatch.mjs) start reviewer processes
// in the background, several at once. If the runner goes away first, those
// processes keep running, and keep spending model calls, against a sandbox
// that has been deleted. The ways out:
//
//   SIGINT / SIGTERM / SIGHUP  sent to the runner alone (not its group)
//   an uncaught error          Node exits 1 and emits "exit"
//   process.exit(n)            emits "exit"
//
// On a signal: every tracked child's process group gets SIGTERM; after
// `graceMs` any survivor gets SIGKILL; the cleanups run (session transcripts,
// output dirs, then the pi sandbox, newest first, so a child is always gone
// before the files it reads are); then the runner dies by the same signal, so
// a shell sees 128+n. A second signal during the grace period SIGKILLs at once.
//
// On "exit" only synchronous work is possible, so the same steps run with a
// synchronous wait. Children are spawned `detached` (their own process group),
// so a reviewer's own subprocesses are signalled too; the runner forwards a
// terminal's Ctrl-C itself.
//
// While stopping, `stopping` is true and a newly tracked child is killed at
// once: a slot freed by a dying reviewer must not start a queued lens.

import { readFileSync } from "node:fs";
import { constants } from "node:os";

export const SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP"]);
export const DEFAULT_GRACE_MS = 2000;

/** The grace period: BPR_KILL_GRACE_MS (0..60000), else the default. */
export function graceFromEnv(env = process.env) {
  const s = String(env.BPR_KILL_GRACE_MS ?? "").trim();
  if (!/^\d+$/.test(s)) return DEFAULT_GRACE_MS;
  return Math.min(Number(s), 60_000);
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Whether `pid` has exited. A zombie (exited, not yet reaped: the "exit" path cannot reap) counts as exited. */
function exited(pid) {
  try { process.kill(pid, 0); } catch (e) { return e.code === "ESRCH"; }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z";
  } catch { return false; }
}

/** Signal a child's process group (it was spawned detached), else the child itself. */
function signalTree(child, sig) {
  if (!child.pid) return;
  try { process.kill(-child.pid, sig); return; } catch { /* no group: not detached, or gone */ }
  try { child.kill(sig); } catch { /* gone */ }
}

/**
 * @param {object} [o]
 * @param {number} [o.graceMs]  SIGTERM -> SIGKILL grace
 * @param {(msg: string) => void} [o.warn]
 */
export function createReaper({ graceMs = graceFromEnv(), warn = () => {} } = {}) {
  const live = new Set();
  const cleanups = [];
  let stopping = null; // the signal, or "exit"
  let installed = false;

  const runCleanups = () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { fn(); } catch (e) { warn(`cleanup failed: ${e.message}`); }
    }
  };

  const terminateSync = () => {
    for (const c of live) signalTree(c, "SIGTERM");
    const until = Date.now() + graceMs;
    while (Date.now() < until && [...live].some((c) => c.pid && !exited(c.pid))) sleepSync(20);
    // SIGKILL the whole group either way: a reviewer that exited may have
    // left its own subprocesses behind.
    for (const c of live) signalTree(c, "SIGKILL");
  };

  async function terminate() {
    const children = [...live];
    for (const c of children) signalTree(c, "SIGTERM");
    const gone = (c) => c.exitCode !== null || c.signalCode !== null;
    await Promise.race([
      Promise.all(children.map((c) => (gone(c) ? null : new Promise((r) => c.once("exit", r))))),
      new Promise((r) => setTimeout(r, graceMs)),
    ]);
    for (const c of children) signalTree(c, "SIGKILL");
  }

  const onSignal = async (sig) => {
    if (stopping) { for (const c of live) signalTree(c, "SIGKILL"); return; }
    stopping = sig;
    await terminate();
    runCleanups();
    uninstall();
    // Die by the signal (default disposition now), so the parent sees it; the
    // exit code is the fallback if the signal is somehow not fatal.
    process.exitCode = 128 + (constants.signals[sig] || 0);
    process.kill(process.pid, sig);
    setTimeout(() => process.exit(128 + (constants.signals[sig] || 0)), 1000).unref();
  };
  const handlers = new Map(SIGNALS.map((s) => [s, () => { onSignal(s); }]));

  const onExit = () => {
    // A signal is being handled and the main flow reached process.exit (or
    // crashed) first: keep the signal's exit status.
    if (stopping && stopping !== "exit") process.exitCode = 128 + (constants.signals[stopping] || 0);
    stopping ||= "exit";
    if (live.size) terminateSync();
    runCleanups();
  };

  function install() {
    if (installed) return reaper;
    installed = true;
    for (const [s, h] of handlers) process.on(s, h);
    process.on("exit", onExit);
    return reaper;
  }
  function uninstall() {
    if (!installed) return;
    installed = false;
    for (const [s, h] of handlers) process.removeListener(s, h);
    process.removeListener("exit", onExit);
  }

  const reaper = {
    /** Track a ChildProcess until it exits. While stopping, it is killed at once. */
    track(child) {
      if (!child) return child;
      live.add(child);
      child.once("exit", () => live.delete(child));
      child.once("error", () => live.delete(child));
      if (stopping) signalTree(child, "SIGKILL");
      return child;
    },
    /** Run `fn` on teardown (newest first). Returns a disposer for the normal path, which also runs nothing later. */
    cleanup(fn) {
      const entry = () => fn();
      cleanups.push(entry);
      return () => { const i = cleanups.indexOf(entry); if (i !== -1) cleanups.splice(i, 1); };
    },
    get stopping() { return Boolean(stopping); },
    get live() { return live; },
    install,
    uninstall,
  };
  return reaper;
}
