// model-slots.test.mjs — the shared pool of model-call slots (#217).
// Run: node --test scripts/model-slots.test.mjs
//
// No live model calls. The pool tests use fake async tasks; the end-to-end
// tests drive run-local.mjs and dispatch.mjs with a stub pi that logs when each
// "model call" starts and ends.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createSlotPool, resolveSlots, parseSlots, isFatalError, SlotsCancelledError, DEFAULT_SLOTS, MAX_SLOTS,
} from "./model-slots.mjs";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// A fake model call that records how many calls are in flight around it.
function meter() {
  const m = { now: 0, max: 0, starts: [] };
  m.call = async (id, ms = 5) => {
    m.now++; m.max = Math.max(m.max, m.now); m.starts.push(id);
    try { await tick(ms); } finally { m.now--; }
  };
  return m;
}

// ── sizing ──────────────────────────────────────────────────────────────────

test("the default pool size is 3", () => {
  assert.equal(DEFAULT_SLOTS, 3);
  assert.equal(createSlotPool().size, 3);
  assert.deepEqual(resolveSlots({}), { slots: 3, source: "default" });
});

test("the flag beats BPR_SLOTS, which beats the default", () => {
  assert.deepEqual(resolveSlots({ flag: "5", env: { BPR_SLOTS: "2" } }), { slots: 5, source: "--slots" });
  assert.deepEqual(resolveSlots({ env: { BPR_SLOTS: "2" } }), { slots: 2, source: "BPR_SLOTS" });
  assert.deepEqual(resolveSlots({ env: { BPR_SLOTS: "" } }), { slots: 3, source: "default" });
});

test("a pool size that is not a positive integer is refused by name", () => {
  for (const bad of ["0", "-1", "1.5", "two", " ", "3x", "1e2"]) {
    assert.throws(() => parseSlots(bad, "--slots"), /--slots must be a positive integer/, bad);
  }
  assert.throws(() => resolveSlots({ env: { BPR_SLOTS: "0" } }), /BPR_SLOTS must be a positive integer/);
  assert.throws(() => createSlotPool({ size: 0 }), RangeError);
  assert.equal(parseSlots(" 4 ", "x"), 4);
});

test("a pool size above MAX_SLOTS is refused, so --slots can't bring back unbounded parallelism", () => {
  assert.equal(parseSlots(String(MAX_SLOTS), "--slots"), MAX_SLOTS);
  for (const big of [String(MAX_SLOTS + 1), "100000"]) {
    assert.throws(() => parseSlots(big, "--slots"), new RegExp(`--slots must be at most ${MAX_SLOTS}`), big);
  }
  assert.throws(() => resolveSlots({ env: { BPR_SLOTS: "100000" } }), /BPR_SLOTS must be at most/);
  assert.throws(() => createSlotPool({ size: MAX_SLOTS + 1 }), RangeError);
});

// ── AC: no more than N calls in flight ──────────────────────────────────────

for (const n of [1, 2, 3, 5]) {
  test(`never more than ${n} task(s) in flight, and the pool does use all ${n}`, async () => {
    const pool = createSlotPool({ size: n });
    const m = meter();
    // Uneven durations, so slots free up out of order.
    const done = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      pool.schedule(async () => { await m.call(i, 2 + ((i * 7) % 5) * 3); return i; })));
    assert.deepEqual(done, Array.from({ length: 12 }, (_, i) => i), "results come back to their own caller");
    assert.equal(m.max, n);
    assert.equal(pool.running, 0);
    assert.equal(pool.queued, 0);
  });
}

test("queued tasks start in the order they were scheduled", async () => {
  const pool = createSlotPool({ size: 2 });
  const m = meter();
  await Promise.all([0, 1, 2, 3, 4, 5].map((i) => pool.schedule(() => m.call(i, 10 - i))));
  assert.deepEqual(m.starts, [0, 1, 2, 3, 4, 5]);
});

test("a task may be synchronous, and a synchronous throw still frees its slot", async () => {
  const pool = createSlotPool({ size: 1 });
  assert.equal(await pool.schedule(() => 7), 7);
  await assert.rejects(pool.schedule(() => { throw new Error("sync"); }), /sync/);
  assert.equal(await pool.schedule(async () => 8), 8);
  assert.throws(() => pool.schedule("not a function"), TypeError);
});

// ── a slot is held through retries and follow-ups ───────────────────────────

test("a task keeps its slot through all of its attempts; queued work waits for the whole chain", async () => {
  const pool = createSlotPool({ size: 1 });
  const log = [];
  // The shape #212's fallback chain will have: several model calls, with gaps
  // between them, inside ONE schedule() call.
  const chain = pool.schedule(async () => {
    for (const model of ["a", "b", "c"]) {
      log.push(`start ${model}`);
      await tick(5);
      log.push(`fail ${model}`);
      await tick(5); // backoff: the slot must not be released here
    }
    return "chain done";
  });
  const other = pool.schedule(async () => { log.push("other"); });
  assert.equal(await chain, "chain done");
  await other;
  assert.deepEqual(log, ["start a", "fail a", "start b", "fail b", "start c", "fail c", "other"]);
});

test("retries inside slots never push the in-flight count past N", async () => {
  const pool = createSlotPool({ size: 2 });
  const m = meter();
  await Promise.all(Array.from({ length: 6 }, (_, i) => pool.schedule(async () => {
    for (let attempt = 0; attempt < 3; attempt++) { await m.call(`${i}.${attempt}`, 3); await tick(1); }
  })));
  assert.equal(m.max, 2);
});

// ── AC: a fatal error cancels queued tasks; a non-fatal one does not ────────

const fatal = (msg) => Object.assign(new Error(msg), { fatal: true });

test("a fatal error cancels queued tasks before they start", async () => {
  const pool = createSlotPool({ size: 1 });
  const ran = [];
  const first = pool.schedule(async () => { ran.push("first"); await tick(5); throw fatal("quota exhausted"); });
  const queued = [1, 2, 3].map((i) => pool.schedule(async () => { ran.push(i); }));
  await assert.rejects(first, /quota exhausted/);
  for (const q of queued) {
    const e = await q.then(() => null, (err) => err);
    assert.ok(e instanceof SlotsCancelledError, `expected a cancellation, got ${e}`);
    assert.match(e.message, /quota exhausted/);
    assert.equal(e.cause.message, "quota exhausted");
  }
  assert.deepEqual(ran, ["first"], "no queued task started");
  assert.equal(pool.cancelled.message, "quota exhausted");
  // Work scheduled after the fatal error is refused too.
  await assert.rejects(pool.schedule(async () => ran.push("late")), SlotsCancelledError);
  assert.deepEqual(ran, ["first"]);
});

test("tasks already running when the fatal error lands still finish", async () => {
  const pool = createSlotPool({ size: 2 });
  let sawAbort = null;
  const long = pool.schedule(async ({ signal }) => {
    await tick(30);
    sawAbort = signal.aborted;
    return "long finished";
  });
  const bad = pool.schedule(async () => { await tick(5); throw fatal("401 unauthorized"); });
  const queued = pool.schedule(async () => "should not run");
  await assert.rejects(bad, /401/);
  await assert.rejects(queued, SlotsCancelledError);
  assert.equal(await long, "long finished");
  // Advisory: a running fallback chain can see the run was cancelled and stop
  // before its next attempt.
  assert.equal(sawAbort, true);
});

test("a non-fatal failure does not cancel the other tasks", async () => {
  const pool = createSlotPool({ size: 1 });
  const ran = [];
  const bad = pool.schedule(async () => { ran.push("bad"); throw new Error("lens output was not JSON"); });
  const rest = [1, 2].map((i) => pool.schedule(async () => { ran.push(i); return i; }));
  await assert.rejects(bad, /not JSON/);
  assert.deepEqual(await Promise.all(rest), [1, 2]);
  assert.deepEqual(ran, ["bad", 1, 2]);
  assert.equal(pool.cancelled, null);
});

test("the fatal predicate is injectable", async () => {
  const seen = [];
  const pool = createSlotPool({ size: 1, isFatal: (e) => { seen.push(e.message); return /budget/.test(e.message); } });
  await assert.rejects(pool.schedule(async () => { throw new Error("timeout"); }), /timeout/);
  assert.equal(await pool.schedule(async () => "still running"), "still running");
  const a = pool.schedule(async () => { throw new Error("budget exceeded"); });
  const b = pool.schedule(async () => "nope");
  await assert.rejects(a, /budget/);
  await assert.rejects(b, SlotsCancelledError);
  assert.deepEqual(seen, ["timeout", "budget exceeded"]);
});

test("the default predicate treats only errors marked fatal as fatal", () => {
  assert.equal(isFatalError(fatal("x")), true);
  for (const e of [new Error("x"), null, undefined, "fatal", { fatal: "yes" }]) assert.equal(isFatalError(e), false);
});

test("a predicate that throws is treated as fatal, so a broken classifier stops spending", async () => {
  const pool = createSlotPool({ size: 1, isFatal: () => { throw new Error("classifier bug"); } });
  await assert.rejects(pool.schedule(async () => { throw new Error("whatever"); }), /whatever/);
  await assert.rejects(pool.schedule(async () => 1), SlotsCancelledError);
});

test("cancel() can be called directly, and only the first reason sticks", async () => {
  const pool = createSlotPool({ size: 1 });
  const running = pool.schedule(() => tick(10).then(() => "ran"));
  const queued = pool.schedule(() => "no").catch((e) => e);
  pool.cancel(new Error("first"));
  pool.cancel(new Error("second"));
  assert.equal(await running, "ran");
  assert.ok((await queued) instanceof SlotsCancelledError);
  assert.match((await queued).message, /first/);
  assert.equal(pool.cancelled.message, "first");
});

for (const reason of ["", 0, false, null, undefined]) {
  test(`cancel(${JSON.stringify(reason) ?? "undefined"}) still cancels: a falsy reason is not "not cancelled"`, async () => {
    const pool = createSlotPool({ size: 1 });
    const running = pool.schedule(() => tick(10).then(() => "ran"));
    const queued = pool.schedule(() => "no").catch((e) => e);
    pool.cancel(reason);
    assert.equal(pool.isCancelled, true);
    assert.ok((await queued) instanceof SlotsCancelledError);
    assert.equal(await running, "ran");
    await assert.rejects(pool.schedule(() => "late"), SlotsCancelledError);
    // A second cancel doesn't replace the first reason.
    pool.cancel(new Error("second"));
    assert.doesNotMatch(String(pool.cancelled?.message ?? pool.cancelled), /second/);
  });
}

for (const thrown of ["", 0]) {
  test(`a fatal task that throws ${JSON.stringify(thrown)} cancels the queue`, async () => {
    const pool = createSlotPool({ size: 1, isFatal: () => true });
    const first = pool.schedule(async () => { throw thrown; }).catch((e) => ({ e }));
    const queued = pool.schedule(() => "no").catch((e) => e);
    assert.deepEqual(await first, { e: thrown });
    assert.ok((await queued) instanceof SlotsCancelledError, `queued task ran: ${await queued}`);
    assert.equal(pool.isCancelled, true);
    await assert.rejects(pool.schedule(() => "late"), SlotsCancelledError);
  });
}

test("isCancelled is false until the pool is cancelled", () => {
  const pool = createSlotPool();
  assert.equal(pool.isCancelled, false);
  assert.equal(pool.cancelled, null);
});

// ── end to end: both runners go through the pool (stub pi, no model calls) ──

function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A stub pi that answers with a clean review for whichever lens the prompt is
// for, after a delay, and appends "start"/"end" events to a shared log. Later
// lenses answer faster, so with parallel slots they finish out of order.
function stubPi(dir) {
  const stub = join(dir, "pi");
  const log = join(dir, "calls.log");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  const name = input.match(/^# (.+?) — /m)[1];
  const order = ["Cold Read", "Edge Cases", "Acceptance Criteria", "Security Review", "Red Team", "Policy & Provenance", "OWASP Web Top 10", "OWASP LLM Top 10"];
  fs.appendFileSync(${JSON.stringify(log)}, "start " + Date.now() + " " + name + "\\n");
  setTimeout(() => {
    fs.appendFileSync(${JSON.stringify(log)}, "end " + Date.now() + " " + name + "\\n");
    const must = name === "Edge Cases" ? [{ severity: "MUST FIX", location: "source.js:1", detail: "d", recommendation: "r" }] : [];
    process.stdout.write(JSON.stringify({ lens: name, summary: "s", findings: must }));
  }, 400 - order.indexOf(name) * 40);
});
`, { mode: 0o755 });
  return { stub, log, bin: dir };
}

// Highest number of overlapping start..end intervals in the log.
function maxInFlight(log) {
  const events = readFileSync(log, "utf8").trim().split("\n").map((l) => {
    const [kind, at] = l.split(" ");
    return { kind, at: Number(at) };
  });
  // At the same millisecond, count an end before a start: that is a slot
  // handed over, not two calls at once.
  events.sort((a, b) => a.at - b.at || (a.kind === "end" ? -1 : 1));
  let now = 0, max = 0;
  for (const e of events) { now += e.kind === "start" ? 1 : -1; max = Math.max(max, now); }
  return { max, calls: events.length / 2 };
}

function repoWithChange(t) {
  const repo = scratch(t, "bpr-slots-repo-");
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "--initial-branch", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "source.js"), "before\n"); git("add", "."); git("commit", "-m", "base");
  writeFileSync(join(repo, "source.js"), "after\n");
  return repo;
}

function cleanEnv(extra) {
  const base = { ...process.env };
  for (const k of ["MODELS_CONFIG", "ALLOW_UNFLOORED_MODEL", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "MODEL",
    "BPR_REVIEWER", "BPR_MODEL", "BPR_REVIEWER_CMD", "BPR_SLOTS", "XDG_CONFIG_HOME"]) delete base[k];
  return { ...base, OPENROUTER_API_KEY: "sk-test", ...extra };
}

const LENSES = ["cold_read", "edge_case", "acceptance", "security", "red_team"];
const runLocalPath = fileURLToPath(new URL("./run-local.mjs", import.meta.url));
const dispatchPath = fileURLToPath(new URL("./dispatch.mjs", import.meta.url));

function runLocal(t, args = [], env = {}) {
  const repo = repoWithChange(t);
  const pi = stubPi(scratch(t, "bpr-slots-bin-"));
  const tmp = scratch(t, "bpr-slots-tmp-");
  const run = spawnSync(process.execPath, [runLocalPath, ...LENSES.flatMap((l) => ["--lens", l]), ...args], {
    cwd: repo, encoding: "utf8", timeout: 30_000,
    env: cleanEnv({ HOME: scratch(t, "bpr-slots-home-"), TMPDIR: tmp, PI_BIN: pi.stub, ...env }),
  });
  return { run, repo, tmp, log: pi.log };
}

function dispatchRun(t, args = [], env = {}) {
  const repo = repoWithChange(t);
  writeFileSync(join(repo, "diff.patch"), "diff --git a/x b/x\n");
  const pi = stubPi(scratch(t, "bpr-slots-bin-"));
  const home = scratch(t, "bpr-slots-home-");
  const run = spawnSync(process.execPath, [dispatchPath, "--repo", repo, "--diff", "diff.patch", "--reviewer", "pi", "--model", "z-ai/glm-5.2", "--lens", LENSES.join(","), ...args], {
    encoding: "utf8", timeout: 30_000,
    env: cleanEnv({ HOME: home, TMPDIR: scratch(t, "bpr-slots-tmp-"), XDG_CONFIG_HOME: join(home, ".config"), PATH: `${pi.bin}:${process.env.PATH}`, ...env }),
  });
  return { run, repo, log: pi.log };
}

// The run's own words, minus the line that names the pool and the per-run paths.
const transcript = (r) => r.run.stdout.split("\n").filter((l) => !/^Model-call slots:/.test(l)).join("\n").split(r.repo).join("<repo>");

test("run-local: default pool of 3 — at most 3 pi processes at once, and the size is printed first", (t) => {
  const r = runLocal(t);
  assert.equal(r.run.status, 1, r.run.stderr + r.run.stdout); // Edge Cases blocks
  assert.match(r.run.stdout.split("\n").slice(0, 2).join("\n"), /^Model-call slots: 3 \(default\)$/m);
  assert.deepEqual(maxInFlight(r.log), { max: 3, calls: 5 });
});

test("run-local: --slots and BPR_SLOTS bound the pool", (t) => {
  const flag = runLocal(t, ["--slots", "2"], { BPR_SLOTS: "4" });
  assert.match(flag.run.stdout, /^Model-call slots: 2 \(--slots\)$/m);
  assert.equal(maxInFlight(flag.log).max, 2);
  const env = runLocal(t, [], { BPR_SLOTS: "1" });
  assert.match(env.run.stdout, /^Model-call slots: 1 \(BPR_SLOTS\)$/m);
  assert.equal(maxInFlight(env.log).max, 1);
});

test("run-local: output, per-lens files and verdict are identical whatever the pool size", (t) => {
  // --slots 1 is the old sequential run. Lenses finish out of order with more
  // slots, and the transcript must still read lens by lens, in lens order.
  const one = runLocal(t, ["--slots", "1"]);
  const three = runLocal(t);
  assert.equal(one.run.status, 1);
  assert.equal(three.run.status, 1);
  assert.equal(transcript(three), transcript(one));
  for (const key of LENSES) {
    assert.equal(readFileSync(join(three.repo, ".blind-peer-review/out", `${key}.json`), "utf8"),
      readFileSync(join(one.repo, ".blind-peer-review/out", `${key}.json`), "utf8"));
  }
  const order = [...transcript(three).matchAll(/^── (.+) ──$/gm)].map((m) => m[1]);
  assert.deepEqual(order, ["Cold Read", "Edge Cases", "Acceptance Criteria", "Security Review", "Red Team", "verdict"]);
  assert.match(transcript(three), /BLOCK {2}Edge Cases \(1 MUST FIX\)/);
  assert.match(transcript(three), /BLOCK — 1 lens\(es\) blocked or failed\./);
  assert.deepEqual(readdirSync(three.tmp), [], "the pi sandbox is still deleted");
});

test("run-local: an invalid --slots is a usage error before any pi starts", (t) => {
  const r = runLocal(t, ["--slots", "0"]);
  assert.equal(r.run.status, 2);
  assert.match(r.run.stderr, /--slots must be a positive integer/);
  assert.equal(existsSync(r.log), false);
});

test("dispatch: the pi reviewer runs at most 3 lens processes at once by default (it used to start all of them)", (t) => {
  const r = dispatchRun(t);
  assert.equal(r.run.status, 1, r.run.stderr + r.run.stdout);
  assert.match(r.run.stdout, /^Model-call slots: 3 \(default\)$/m);
  assert.deepEqual(maxInFlight(r.log), { max: 3, calls: 5 });
  assert.match(r.run.stdout, /Verdict: BLOCK/);
});

test("dispatch: --slots and BPR_SLOTS bound the pool; the verdict table does not change", (t) => {
  const two = dispatchRun(t, ["--slots", "2"]);
  assert.match(two.run.stdout, /^Model-call slots: 2 \(--slots\)$/m);
  assert.equal(maxInFlight(two.log).max, 2);
  const one = dispatchRun(t, [], { BPR_SLOTS: "1" });
  assert.equal(maxInFlight(one.log).max, 1);
  assert.equal(transcript(two), transcript(one));
  const bad = dispatchRun(t, ["--slots", "many"]);
  assert.equal(bad.run.status, 2);
  assert.match(bad.run.stderr, /--slots must be a positive integer/);
  assert.equal(existsSync(bad.log), false);
});

test("run-local: SIGTERM to the runner alone stops the running pi processes and deletes the sandbox", async (t) => {
  // pi used to run under spawnSync, so a signal waited for it. Now several run
  // at once in the background, and a signal must not orphan them.
  const repo = repoWithChange(t);
  const bin = scratch(t, "bpr-slots-bin-");
  const tmp = scratch(t, "bpr-slots-tmp-");
  const stub = join(bin, "pi");
  writeFileSync(stub, `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(bin)} + "/pid-" + process.pid, "");
setTimeout(() => {}, 60_000);
`, { mode: 0o755 });
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [runLocalPath, ...LENSES.flatMap((l) => ["--lens", l])], {
    cwd: repo, stdio: "ignore", env: cleanEnv({ HOME: scratch(t, "bpr-slots-home-"), TMPDIR: tmp, PI_BIN: stub }),
  });
  const closed = new Promise((res) => child.on("close", (code, signal) => res({ code, signal })));
  const pids = () => readdirSync(bin).filter((f) => f.startsWith("pid-")).map((f) => Number(f.slice(4)));
  for (let i = 0; i < 200 && pids().length < 3; i++) await tick(25);
  assert.equal(pids().length, 3, "three lenses should be running in their slots");
  child.kill("SIGTERM");
  assert.equal((await closed).signal, "SIGTERM");
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 100 && pids().some(alive); i++) await tick(25);
  assert.deepEqual(pids().filter(alive), [], "pi processes outlived the runner");
  assert.equal(pids().length, 3, "queued lenses did not start after the signal");
  assert.deepEqual(readdirSync(tmp), []);
});

// The runner exits without a signal (an uncaught error, process.exit): the pi
// processes still running in their slots must not outlive it.
for (const how of ["throw", "exit"]) {
  test(`run-local: pi processes are killed when the runner dies without a signal (${how})`, async (t) => {
    const repo = repoWithChange(t);
    const bin = scratch(t, "bpr-slots-bin-");
    const tmp = scratch(t, "bpr-slots-tmp-");
    const stub = join(bin, "pi");
    writeFileSync(stub, `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(bin)} + "/pid-" + process.pid, "");
setTimeout(() => {}, 60_000);
`, { mode: 0o755 });
    // Preloaded into the runner: once three pi processes are up, crash it.
    const crash = join(scratch(t, "bpr-slots-crash-"), "crash.mjs");
    writeFileSync(crash, `import { readdirSync } from "node:fs";
const timer = setInterval(() => {
  if (readdirSync(${JSON.stringify(bin)}).filter((f) => f.startsWith("pid-")).length < 3) return;
  clearInterval(timer);
  ${how === "throw" ? 'throw new Error("simulated crash");' : "process.exit(9);"}
}, 20);
`);
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["--import", crash, runLocalPath, ...LENSES.flatMap((l) => ["--lens", l])], {
      cwd: repo, stdio: "ignore", env: cleanEnv({ HOME: scratch(t, "bpr-slots-home-"), TMPDIR: tmp, PI_BIN: stub }),
    });
    const closed = new Promise((res) => child.on("close", (code, signal) => res({ code, signal })));
    const { code } = await closed;
    assert.equal(code, how === "throw" ? 1 : 9);
    const pids = readdirSync(bin).filter((f) => f.startsWith("pid-")).map((f) => Number(f.slice(4)));
    assert.equal(pids.length, 3);
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 100 && pids.some(alive); i++) await tick(25);
    const orphans = pids.filter(alive);
    for (const pid of orphans) process.kill(pid, "SIGKILL");
    assert.deepEqual(orphans, [], "pi processes outlived the runner");
    assert.deepEqual(readdirSync(tmp), []);
  });
}
