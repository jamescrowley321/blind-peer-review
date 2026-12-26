// Offline tests for the local evidence bridge. A stub `uv` (a Node script)
// stands in for the Python package; nothing is installed or downloaded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  SUBCOMMANDS,
  LIMITS,
  OFFLINE_ENV,
  buildInvocation,
  childEnv,
  detect,
  nli,
  retrieve,
  runLocalEvidence,
  skipNote,
  tables,
} from "./local-evidence.mjs";

// A package dir that looks installed, plus a stub uv whose behaviour is chosen
// by a `mode` file beside it (the bridge does not forward arbitrary env vars,
// so the stub cannot be steered through the environment).
function fixture(mode = "echo", { installed = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "le-bridge-"));
  const dir = join(root, "local evidence $(touch PWNED)"); // spaces and shell syntax on purpose
  mkdirSync(dir);
  if (installed) {
    writeFileSync(join(dir, "pyproject.toml"), "[project]\nname='local-evidence'\n");
    writeFileSync(join(dir, "uv.lock"), "version = 1\n");
    mkdirSync(join(dir, ".venv", "bin"), { recursive: true });
    writeFileSync(join(dir, ".venv", "pyvenv.cfg"), "home = /usr\n");
    writeFileSync(join(dir, ".venv", "bin", "local-evidence"), "");
  }
  const bin = join(root, "bin");
  mkdirSync(bin);
  const uv = join(bin, "uv");
  writeFileSync(join(bin, "mode"), mode);
  writeFileSync(
    uv,
    `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const mode = fs.readFileSync(path.join(__dirname, "mode"), "utf8").trim();
let stdin = "";
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  const out = (o) => process.stdout.write(JSON.stringify(o));
  if (mode === "echo") return out({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, stdin: JSON.parse(stdin) });
  if (mode === "hang") return setTimeout(() => {}, 60000);
  if (mode === "hang-tree") {
    // uv run starts python as a CHILD; killing only uv would orphan it.
    const kid = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    fs.writeFileSync(path.join(__dirname, "grandchild.pid"), String(kid.pid));
    return setTimeout(() => {}, 60000);
  }
  if (mode === "garbage") return process.stdout.write("not json at all");
  if (mode === "array") return out([1, 2]);
  if (mode === "flood") return process.stdout.write("x".repeat(4096));
  if (mode === "missing") { out({ error: { code: "models_missing", message: "run setup please" } }); process.exit(3); }
  if (mode === "bad-input") { out({ error: { code: "input_error", message: "queries must be a non-empty array" } }); process.exit(2); }
  if (mode === "crash") { process.stderr.write("Traceback: boom"); process.exit(1); }
});
`,
  );
  chmodSync(uv, 0o755);
  return { root, dir, uv, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// ── not installed: never throws, always says why ──

test("a missing package directory is unavailable, with a reason", async () => {
  const f = fixture("echo", { installed: false });
  try {
    const r = await runLocalEvidence("nli", [{ claim: "c", passage: "p" }], { dir: join(f.root, "nope"), uv: f.uv });
    assert.equal(r.available, false);
    assert.match(r.reason, /not installed/);
  } finally {
    f.cleanup();
  }
});

test("a package that was never synced (no .venv) is unavailable", async () => {
  const f = fixture("echo", { installed: false });
  writeFileSync(join(f.dir, "pyproject.toml"), "");
  writeFileSync(join(f.dir, "uv.lock"), "");
  try {
    const r = await runLocalEvidence("nli", [], { dir: f.dir, uv: f.uv });
    assert.equal(r.available, false);
    assert.match(r.reason, /uv sync --frozen/);
  } finally {
    f.cleanup();
  }
});

test("no uv on PATH is unavailable, not an exception", async () => {
  const f = fixture();
  try {
    const r = await runLocalEvidence("nli", [], { dir: f.dir, env: { PATH: join(f.root, "empty") } });
    assert.equal(r.available, false);
    assert.match(r.reason, /uv/);
  } finally {
    f.cleanup();
  }
});

test("uv is found on PATH when not given explicitly", () => {
  const f = fixture();
  try {
    const d = detect({ dir: f.dir, env: { PATH: join(f.root, "bin") } });
    assert.equal(d.available, true);
    assert.equal(d.uv, f.uv);
  } finally {
    f.cleanup();
  }
});

test("models not set up (exit 3) is reported as unavailable with the setup hint", async () => {
  const f = fixture("missing");
  try {
    const r = await runLocalEvidence("nli", [{ claim: "c", passage: "p" }], { dir: f.dir, uv: f.uv });
    assert.equal(r.available, false);
    assert.match(r.reason, /run setup/);
  } finally {
    f.cleanup();
  }
});

test("skipNote turns an unavailable result into a visible line, and is silent otherwise", () => {
  assert.match(skipNote({ available: false, reason: "not installed" }), /^Local evidence scoring skipped: not installed/);
  assert.equal(skipNote({ available: true, ok: true, result: {} }), null);
  assert.match(skipNote({ available: true, ok: false, error: { code: "timeout", message: "t" } }), /failed.*timeout/);
});

// ── a run that goes wrong is an error result, never a throw ──

test("a hung CLI is killed at the timeout", async () => {
  const f = fixture("hang");
  try {
    const t0 = Date.now();
    const r = await runLocalEvidence("nli", [{ claim: "c", passage: "p" }], { dir: f.dir, uv: f.uv, timeoutMs: 300 });
    assert.equal(r.available, true);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "timeout");
    assert.ok(Date.now() - t0 < 5000, "timeout did not fire");
  } finally {
    f.cleanup();
  }
});

test("the timeout kills the whole process tree, not just uv", async () => {
  const f = fixture("hang-tree");
  try {
    const r = await runLocalEvidence("nli", [{ claim: "c", passage: "p" }], { dir: f.dir, uv: f.uv, timeoutMs: 500 });
    assert.equal(r.error.code, "timeout");
    const pid = Number(readFileSync(join(f.root, "bin", "grandchild.pid"), "utf8"));
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try { process.kill(pid, 0); await new Promise((res) => setTimeout(res, 50)); } catch { alive = false; }
    }
    assert.equal(alive, false, "grandchild survived the timeout");
  } finally {
    f.cleanup();
  }
});

test("output that is not JSON is malformed_output", async () => {
  const f = fixture("garbage");
  try {
    const r = await runLocalEvidence("nli", [{ claim: "c", passage: "p" }], { dir: f.dir, uv: f.uv });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "malformed_output");
  } finally {
    f.cleanup();
  }
});

test("JSON that is not an object is malformed_output", async () => {
  const f = fixture("array");
  try {
    const r = await runLocalEvidence("nli", [{ claim: "c", passage: "p" }], { dir: f.dir, uv: f.uv });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "malformed_output");
  } finally {
    f.cleanup();
  }
});

test("output past maxBuffer is refused, not truncated", async () => {
  const f = fixture("flood");
  try {
    const r = await runLocalEvidence("nli", [{ claim: "c", passage: "p" }], { dir: f.dir, uv: f.uv, maxBufferBytes: 1024 });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "output_too_large");
  } finally {
    f.cleanup();
  }
});

test("an input error from the CLI is passed through with its code", async () => {
  const f = fixture("bad-input");
  try {
    const r = await runLocalEvidence("retrieve", { queries: [] }, { dir: f.dir, uv: f.uv });
    assert.equal(r.available, true);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "input_error");
  } finally {
    f.cleanup();
  }
});

test("a crash surfaces stderr, bounded", async () => {
  const f = fixture("crash");
  try {
    const r = await runLocalEvidence("nli", [{ claim: "c", passage: "p" }], { dir: f.dir, uv: f.uv });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "failed");
    assert.match(r.error.message, /boom/);
  } finally {
    f.cleanup();
  }
});

test("an oversized request is refused before spawning", async () => {
  const f = fixture("echo");
  try {
    const big = [{ claim: "c", passage: "x".repeat(LIMITS.maxInputBytes) }];
    const r = await runLocalEvidence("nli", big, { dir: f.dir, uv: f.uv });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "input_too_large");
  } finally {
    f.cleanup();
  }
});

// ── offline env and argv ──

test("the child gets the offline env and none of the parent's secrets", async () => {
  const f = fixture("echo");
  try {
    const parent = {
      PATH: process.env.PATH,
      HOME: "/home/x",
      OPENROUTER_API_KEY: "sk-secret",
      GITHUB_TOKEN: "ghp-secret",
      HF_TOKEN: "hf-secret",
      HF_HUB_OFFLINE: "0",
      LOCAL_EVIDENCE_HOME: "/models",
    };
    const r = await runLocalEvidence("nli", [{ claim: "c", passage: "p" }], { dir: f.dir, uv: f.uv, env: parent });
    assert.equal(r.ok, true, JSON.stringify(r));
    const env = r.result.env;
    for (const [k, v] of Object.entries(OFFLINE_ENV)) assert.equal(env[k], v, k);
    assert.equal(env.HF_HUB_OFFLINE, "1"); // the parent's "0" cannot switch it back on
    assert.equal(env.TRANSFORMERS_OFFLINE, "1");
    assert.equal(env.HF_HUB_DISABLE_TELEMETRY, "1");
    assert.equal(env.UV_OFFLINE, "1");
    assert.equal(env.LOCAL_EVIDENCE_HOME, "/models");
    for (const k of ["OPENROUTER_API_KEY", "GITHUB_TOKEN", "HF_TOKEN"]) assert.equal(env[k], undefined, k);
  } finally {
    f.cleanup();
  }
});

test("childEnv is an allowlist", () => {
  const env = childEnv({ PATH: "/bin", AWS_SECRET_ACCESS_KEY: "x", NODE_OPTIONS: "--require evil" });
  assert.equal(env.PATH, "/bin");
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
});

test("argv is exactly uv run --offline --frozen --no-sync, with no shell", async () => {
  const f = fixture("echo");
  try {
    const r = await runLocalEvidence("retrieve", { queries: ["q; rm -rf / $(touch PWNED2)"], passages: ["`id`"] }, { dir: f.dir, uv: f.uv });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.result.argv, ["run", "--offline", "--frozen", "--no-sync", "--project", f.dir, "local-evidence", "retrieve"]);
    // The payload arrives on stdin byte-for-byte; nothing was interpreted.
    assert.deepEqual(r.result.stdin, { queries: ["q; rm -rf / $(touch PWNED2)"], passages: ["`id`"] });
    assert.equal(r.result.cwd, f.dir);
    for (const p of [join(f.root, "PWNED"), join(f.dir, "PWNED"), join(f.dir, "PWNED2"), "PWNED", "PWNED2"]) {
      assert.equal(existsSync(p), false, `shell ran: ${p}`);
    }
  } finally {
    f.cleanup();
  }
});

test("buildInvocation never asks for a shell and bounds the child", () => {
  const inv = buildInvocation("nli", { dir: "/pkg", uv: "/bin/uv", env: {}, timeoutMs: 5, maxBufferBytes: 7 });
  assert.equal(inv.file, "/bin/uv");
  assert.ok(!inv.options.shell);
  assert.equal(inv.options.timeout, 5);
  assert.equal(inv.options.maxBuffer, 7);
  assert.equal(inv.options.killSignal, "SIGKILL");
  assert.equal(inv.options.cwd, "/pkg");
});

test("only known subcommands can be run; setup and benchmark are not reachable", async () => {
  assert.deepEqual([...SUBCOMMANDS], ["retrieve", "nli", "tables"]);
  for (const bad of ["setup", "benchmark", "nli; id", "--help", ""]) {
    await assert.rejects(runLocalEvidence(bad, {}, {}), /unknown local-evidence subcommand/);
    assert.throws(() => buildInvocation(bad, { dir: "/p", uv: "/u", env: {} }), /unknown local-evidence subcommand/);
  }
});

test("the helpers send the documented payload shapes", async () => {
  const f = fixture("echo");
  try {
    const opts = { dir: f.dir, uv: f.uv };
    assert.deepEqual((await retrieve({ queries: ["q"], passages: ["p"], top_k: 2 }, opts)).result.stdin, { queries: ["q"], passages: ["p"], top_k: 2 });
    assert.deepEqual((await nli([{ claim: "c", passage: "p" }], opts)).result.stdin, [{ claim: "c", passage: "p" }]);
    assert.deepEqual((await tables("/abs/file.pdf", opts)).result.stdin, { path: "/abs/file.pdf" });
    assert.equal((await tables("/abs/file.pdf", opts)).result.argv.at(-1), "tables");
  } finally {
    f.cleanup();
  }
});

// ── review follow-ups ──

test("childEnv keeps the variables Windows needs to find a home and caches", () => {
  const win = { USERPROFILE: "C:\\Users\\x", HOMEDRIVE: "C:", HOMEPATH: "\\Users\\x", LOCALAPPDATA: "C:\\L", APPDATA: "C:\\A", PATHEXT: ".EXE", OPENAI_API_KEY: "no" };
  const env = childEnv(win);
  for (const k of ["USERPROFILE", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA", "PATHEXT"]) assert.equal(env[k], win[k], k);
  assert.equal(env.OPENAI_API_KEY, undefined);
});

test("a payload that cannot be serialised is an input_error, never a rejection", async () => {
  const f = fixture("echo");
  try {
    const circular = {};
    circular.self = circular;
    for (const bad of [undefined, 10n, circular, () => 1]) {
      const r = await runLocalEvidence("nli", bad, { dir: f.dir, uv: f.uv });
      assert.equal(r.ok, false);
      assert.equal(r.error.code, "input_error");
    }
  } finally {
    f.cleanup();
  }
});

test("a uv that cannot be started is unavailable, not an exception", async () => {
  const f = fixture("echo");
  try {
    chmodSync(f.uv, 0o644); // present but not executable
    const r = await runLocalEvidence("nli", [{ claim: "c", passage: "p" }], { dir: f.dir, uv: f.uv });
    assert.equal(r.available, false);
    assert.match(r.reason, /could not start uv/);
  } finally {
    f.cleanup();
  }
});

// The child runs in its own process group (so a timeout can kill the tree),
// which also means a terminal Ctrl-C no longer reaches it. The bridge must
// take its children down when the parent goes.
for (const how of ["SIGTERM", "SIGINT", "exit"]) {
  test(`the whole child tree dies when the parent ${how === "exit" ? "exits" : `gets ${how}`}`, async () => {
    const f = fixture("hang-tree");
    const pidFile = join(f.root, "bin", "grandchild.pid");
    const driver = join(f.root, "driver.mjs");
    writeFileSync(
      driver,
      `import { nli } from ${JSON.stringify(new URL("./local-evidence.mjs", import.meta.url).href)};
       import { existsSync } from "node:fs";
       nli([{ claim: "c", passage: "p" }], { dir: ${JSON.stringify(f.dir)}, uv: ${JSON.stringify(f.uv)}, timeoutMs: 60000 });
       const t = setInterval(() => { if (existsSync(${JSON.stringify(pidFile)})) { clearInterval(t); process.stdout.write("ready\\n"); ${how === "exit" ? "process.exit(0);" : ""} } }, 20);
       setTimeout(() => {}, 60000);`,
    );
    const { spawn } = await import("node:child_process");
    const parent = spawn(process.execPath, [driver], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise((res, rej) => {
        parent.stdout.on("data", (c) => String(c).includes("ready") && res());
        setTimeout(() => rej(new Error("driver never became ready")), 10000);
      });
      if (how !== "exit") parent.kill(how);
      await new Promise((res) => (parent.exitCode !== null || parent.signalCode !== null ? res() : parent.on("exit", res)));
      const pid = Number(readFileSync(pidFile, "utf8"));
      let alive = true;
      for (let i = 0; i < 60 && alive; i++) {
        try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 50)); } catch { alive = false; }
      }
      assert.equal(alive, false, "grandchild outlived the parent");
      if (how !== "exit") assert.equal(parent.signalCode, how, "the parent's default signal behaviour was swallowed");
    } finally {
      try { parent.kill("SIGKILL"); } catch { /* gone */ }
      f.cleanup();
    }
  });
}
