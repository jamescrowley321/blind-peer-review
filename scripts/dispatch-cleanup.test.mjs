// End-to-end: dispatch.mjs stops its reviewer processes on every way out (#244).
//
// A stub pi (no model calls) records its pid, starts a grandchild that records
// its own, writes a fake session transcript into the private --session-dir it
// was given, and then hangs. Dispatch is then stopped three ways — a signal
// sent to dispatch alone, an uncaught error, and process.exit — and each test
// asserts that no reviewer process (child or grandchild) survives, and that
// the run's temp dir is empty: the pi sandbox, the session transcripts (#247)
// and the private reviewer-output dirs all removed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

const dispatchPath = fileURLToPath(new URL("./dispatch.mjs", import.meta.url));
const LENSES = ["cold_read", "edge_case", "acceptance", "security", "red_team"];
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function repoWithChange(t) {
  const repo = scratch(t, "bpr-cleanup-repo-");
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "--initial-branch", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "source.js"), "before\n"); git("add", "."); git("commit", "-m", "base");
  writeFileSync(join(repo, "diff.patch"), "diff --git a/source.js b/source.js\n--- a/source.js\n+++ b/source.js\n@@ -1 +1 @@\n-before\n+after\n");
  return repo;
}

/** A pi stub on PATH. `ignoreTerm`: it and its grandchild ignore SIGTERM, so only SIGKILL stops them. */
function stubPi(t, { ignoreTerm = false } = {}) {
  const bin = scratch(t, "bpr-cleanup-bin-");
  const pids = scratch(t, "bpr-cleanup-pids-");
  const trap = ignoreTerm ? 'process.on("SIGTERM", () => {});' : "";
  writeFileSync(join(bin, "pi"), `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
${trap}
const i = process.argv.indexOf("--session-dir");
if (i !== -1) fs.writeFileSync(process.argv[i + 1] + "/session.jsonl", '{"type":"message","message":{"role":"user","content":"THE DIFF"}}\\n');
const g = spawn(process.execPath, ["-e", ${JSON.stringify(`${trap} setTimeout(() => {}, 60000);`)}], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pids)} + "/grandchild-" + g.pid, "");
fs.writeFileSync(${JSON.stringify(pids)} + "/pid-" + process.pid, "");
setTimeout(() => {}, 60_000);
`, { mode: 0o755 });
  const list = (prefix) => readdirSync(pids).filter((f) => f.startsWith(prefix)).map((f) => Number(f.slice(f.indexOf("-") + 1)));
  return { bin, pidDir: pids, children: () => list("pid-"), grandchildren: () => list("grandchild-") };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function survivors(pids) {
  for (let i = 0; i < 120 && pids.some(alive); i++) await tick(25);
  const left = pids.filter(alive);
  for (const pid of left) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  return left;
}

function startDispatch(t, pi, { preload = null, env = {} } = {}) {
  const repo = repoWithChange(t);
  const tmp = scratch(t, "bpr-cleanup-tmp-");
  const home = scratch(t, "bpr-cleanup-home-");
  const base = { ...process.env };
  for (const k of ["MODELS_CONFIG", "ALLOW_UNFLOORED_MODEL", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "MODEL",
    "BPR_REVIEWER", "BPR_MODEL", "BPR_REVIEWER_CMD", "BPR_SLOTS", "BPR_MAX_ATTEMPTS"]) delete base[k];
  const child = spawn(process.execPath, [...(preload ? ["--import", preload] : []), dispatchPath,
    "--repo", repo, "--diff", "diff.patch", "--reviewer", "pi", "--model", "z-ai/glm-5.2", "--lens", LENSES.join(",")], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...base, OPENROUTER_API_KEY: "sk-test", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), TMPDIR: tmp,
      PATH: `${pi.bin}:${process.env.PATH}`, ...env },
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  const closed = new Promise((res) => child.on("close", (code, signal) => res({ code, signal, output })));
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } });
  return { child, closed, tmp };
}

async function waitForThree(pi) {
  for (let i = 0; i < 400 && (pi.children().length < 3 || pi.grandchildren().length < 3); i++) await tick(25);
  assert.equal(pi.children().length, 3, "three lenses should be running in their slots");
}

// A signal sent to dispatch ALONE (not its process group, as a terminal's
// Ctrl-C would be): dispatch must pass it on, wait briefly, and SIGKILL.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`dispatch: ${sig} to dispatch alone stops every reviewer process and removes the temp dirs`, async (t) => {
    const pi = stubPi(t);
    const run = startDispatch(t, pi);
    await waitForThree(pi);
    run.child.kill(sig);
    const { code, signal, output } = await run.closed;
    assert.ok(signal === sig || code === 128 + constants.signals[sig],
      `dispatch must die by ${sig} (a shell sees 128+${constants.signals[sig]}); got code ${code}, signal ${signal}\n${output}`);
    assert.deepEqual(await survivors([...pi.children(), ...pi.grandchildren()]), [], "reviewer processes outlived dispatch");
    assert.equal(pi.children().length, 3, "queued lenses must not start once dispatch is stopping");
    assert.deepEqual(readdirSync(run.tmp), [], "the sandbox, session transcripts and output dirs must be removed");
  });
}

test("dispatch: a reviewer that ignores SIGTERM is SIGKILLed after the grace period", async (t) => {
  const pi = stubPi(t, { ignoreTerm: true });
  const run = startDispatch(t, pi, { env: { BPR_KILL_GRACE_MS: "300" } });
  await waitForThree(pi);
  const at = Date.now();
  run.child.kill("SIGTERM");
  const { code, signal } = await run.closed;
  assert.ok(signal === "SIGTERM" || code === 143, `got code ${code}, signal ${signal}`);
  assert.ok(Date.now() - at < 5000, "dispatch must not wait on a reviewer that ignores SIGTERM");
  assert.deepEqual(await survivors([...pi.children(), ...pi.grandchildren()]), [], "SIGTERM-ignoring reviewers outlived dispatch");
  assert.deepEqual(readdirSync(run.tmp), []);
});

// Ways out with no signal: an uncaught error, and process.exit. Preloaded into
// dispatch, these fire once three reviewers are up.
for (const how of ["throw", "exit"]) {
  test(`dispatch: reviewer processes are stopped and temp dirs removed on ${how === "throw" ? "an uncaught error" : "process.exit"}`, async (t) => {
    const pi = stubPi(t);
    const crash = join(scratch(t, "bpr-cleanup-crash-"), "crash.mjs");
    writeFileSync(crash, `import { readdirSync } from "node:fs";
const dirs = () => readdirSync(process.env.BPR_TEST_PIDS);
const timer = setInterval(() => {
  if (dirs().filter((f) => f.startsWith("pid-")).length < 3) return;
  clearInterval(timer);
  ${how === "throw" ? 'throw new Error("simulated crash");' : "process.exit(9);"}
}, 20);
`);
    const run = startDispatch(t, pi, { preload: crash, env: { BPR_TEST_PIDS: pi.pidDir } });
    const { code, output } = await run.closed;
    assert.equal(code, how === "throw" ? 1 : 9, output);
    assert.equal(pi.children().length, 3);
    assert.deepEqual(await survivors([...pi.children(), ...pi.grandchildren()]), [], "reviewer processes outlived dispatch");
    assert.deepEqual(readdirSync(run.tmp), [], "the sandbox, session transcripts and output dirs must be removed");
  });
}

// run-local.mjs shares the reaper (scripts/child-reaper.mjs): the escalation
// and the process-group kill reach its pi processes too.
test("run-local: a pi that ignores SIGTERM, and its subprocess, are SIGKILLed; temp dirs removed", async (t) => {
  const pi = stubPi(t, { ignoreTerm: true });
  const repo = repoWithChange(t);
  writeFileSync(join(repo, "source.js"), "after\n");
  const tmp = scratch(t, "bpr-cleanup-tmp-");
  const home = scratch(t, "bpr-cleanup-home-");
  const base = { ...process.env };
  for (const k of ["MODELS_CONFIG", "ALLOW_UNFLOORED_MODEL", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "MODEL", "BPR_SLOTS", "BPR_MAX_ATTEMPTS"]) delete base[k];
  const child = spawn(process.execPath, [fileURLToPath(new URL("./run-local.mjs", import.meta.url)), ...LENSES.flatMap((l) => ["--lens", l])], {
    cwd: repo, stdio: "ignore",
    env: { ...base, OPENROUTER_API_KEY: "sk-test", HOME: home, TMPDIR: tmp, PI_BIN: join(pi.bin, "pi"), BPR_KILL_GRACE_MS: "300" },
  });
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } });
  const closed = new Promise((res) => child.on("close", (code, signal) => res({ code, signal })));
  await waitForThree(pi);
  child.kill("SIGINT");
  const { code, signal } = await closed;
  assert.ok(signal === "SIGINT" || code === 130, `got code ${code}, signal ${signal}`);
  assert.deepEqual(await survivors([...pi.children(), ...pi.grandchildren()]), [], "pi processes outlived run-local");
  assert.deepEqual(readdirSync(tmp), []);
});
