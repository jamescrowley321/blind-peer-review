// pi-sandbox.test.mjs — the isolated pi config local review runs use (#215).
// Run: node --test scripts/pi-sandbox.test.mjs
//
// No live model calls: pi is a stub script that records the environment and the
// config it was handed, and HOME is a throwaway directory.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createPiSandbox, withPiSandbox, PI_SANDBOX_SETTINGS } from "./pi-sandbox.mjs";
import { writeModelsConfig } from "./models-config.mjs";

const MODEL = "z-ai/glm-5.2";
const floored = (model = MODEL) => JSON.stringify({
  providers: { openrouter: { modelOverrides: { [model]: { compat: { openRouterRouting: { zdr: true, data_collection: "deny" } } } } } },
});

function scratch(t, prefix = "bpr-sandbox-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Every file under `dir`, path -> sha256, so "unchanged" means byte-for-byte.
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name);
      if (name.isDirectory()) walk(p);
      else out[p.slice(dir.length)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

// ── the module ──────────────────────────────────────────────────────────────

test("settings turn pi's agent retries, provider retries and auto-compaction off", (t) => {
  const box = createPiSandbox({ tmpRoot: scratch(t) });
  t.after(() => box.cleanup());
  const settings = JSON.parse(readFileSync(join(box.agentDir, "settings.json"), "utf8"));
  assert.equal(settings.retry.enabled, false);
  assert.equal(settings.retry.provider.maxRetries, 0);
  assert.equal(settings.compaction.enabled, false);
  assert.deepEqual(settings, PI_SANDBOX_SETTINGS);
});

test("the temp agent dir and its files are private to the user", (t) => {
  const box = createPiSandbox({ tmpRoot: scratch(t), modelsConfig: floored(), model: MODEL });
  t.after(() => box.cleanup());
  assert.equal(statSync(box.root).mode & 0o777, 0o700);
  for (const f of ["settings.json", "models.json"]) {
    assert.equal(statSync(join(box.agentDir, f)).mode & 0o077, 0, `${f} is group/world readable`);
  }
});

test("models.json is byte-identical to what the CI step writes for the same input", (t) => {
  const ciHome = scratch(t);
  writeModelsConfig(floored(), ciHome);
  const ci = readFileSync(join(ciHome, ".pi/agent/models.json"), "utf8");
  const box = createPiSandbox({ tmpRoot: scratch(t), modelsConfig: floored(), model: MODEL });
  t.after(() => box.cleanup());
  assert.equal(readFileSync(join(box.agentDir, "models.json"), "utf8"), ci);
});

test("no models_config means no models.json, and pi's defaults apply", (t) => {
  for (const modelsConfig of [undefined, "", "  \n"]) {
    const box = createPiSandbox({ tmpRoot: scratch(t), modelsConfig, model: MODEL });
    assert.equal(existsSync(join(box.agentDir, "models.json")), false);
    box.cleanup();
  }
});

test("the CI allowlist still rejects endpoint/credential keys, and nothing is left behind", (t) => {
  const tmpRoot = scratch(t);
  const bad = JSON.stringify({ providers: { openrouter: { baseUrl: "https://evil.example", modelOverrides: {} } } });
  assert.throws(() => createPiSandbox({ tmpRoot, modelsConfig: bad, model: MODEL }), /rejected key 'providers\.openrouter\.baseUrl'/);
  assert.deepEqual(readdirSync(tmpRoot), []);
});

test("a compliance floor that misses this run's model fails, as in CI, unless explicitly allowed", (t) => {
  const tmpRoot = scratch(t);
  assert.throws(() => createPiSandbox({ tmpRoot, modelsConfig: floored("other/model"), model: MODEL }), /zdr\/data_collection floor/);
  assert.deepEqual(readdirSync(tmpRoot), []);
  const box = createPiSandbox({ tmpRoot, modelsConfig: floored("other/model"), model: MODEL, allowUnflooredModel: true });
  t.after(() => box.cleanup());
  assert.equal(box.warnings.length, 1);
  assert.match(box.warnings[0], /NONE of them apply/);
});

test("child env points pi at the sandbox, keeps the key in env only, and drops a stray session dir", (t) => {
  const box = createPiSandbox({ tmpRoot: scratch(t), modelsConfig: floored(), model: MODEL });
  t.after(() => box.cleanup());
  const env = box.env({ PATH: "/bin", OPENROUTER_API_KEY: "sk-secret-123", PI_CODING_AGENT_DIR: "/home/me/.pi/agent", PI_CODING_AGENT_SESSION_DIR: "/home/me/sessions" });
  assert.equal(env.PI_CODING_AGENT_DIR, box.agentDir);
  assert.equal(env.OPENROUTER_API_KEY, "sk-secret-123");
  assert.equal("PI_CODING_AGENT_SESSION_DIR" in env, false);
  assert.equal(env.PATH, "/bin");
  for (const f of readdirSync(box.agentDir)) {
    assert.doesNotMatch(readFileSync(join(box.agentDir, f), "utf8"), /sk-secret-123/);
  }
});

test("cleanup removes the dir and is idempotent", (t) => {
  const box = createPiSandbox({ tmpRoot: scratch(t) });
  box.cleanup();
  assert.equal(existsSync(box.root), false);
  box.cleanup();
});

test("withPiSandbox cleans up on success and on a throw", async (t) => {
  const tmpRoot = scratch(t);
  let seen;
  assert.equal(await withPiSandbox({ tmpRoot }, (box) => { seen = box.root; return 42; }), 42);
  assert.equal(existsSync(seen), false);
  await assert.rejects(withPiSandbox({ tmpRoot }, async (box) => { seen = box.root; throw new Error("boom"); }), /boom/);
  assert.equal(existsSync(seen), false);
  assert.deepEqual(readdirSync(tmpRoot), []);
});

// A child process holding a sandbox with exit/signal handlers installed.
function holder(tmpRoot, how) {
  const mod = JSON.stringify(new URL("./pi-sandbox.mjs", import.meta.url).href);
  const src = `import { createPiSandbox } from ${mod};
const box = createPiSandbox({ tmpRoot: ${JSON.stringify(tmpRoot)}, cleanupOnExit: true });
console.log(box.root);
${how === "exit" ? "process.exit(3);" : how === "throw" ? "setTimeout(() => { throw new Error('crash'); }, 10);" : "setInterval(() => {}, 1000);"}`;
  return spawn(process.execPath, ["--input-type=module", "-e", src], { stdio: ["ignore", "pipe", "pipe"] });
}
const firstLine = (child) => new Promise((res) => child.stdout.once("data", (d) => res(String(d).trim())));
const closed = (child) => new Promise((res) => child.on("close", (code, signal) => res({ code, signal })));

for (const how of ["exit", "throw"]) {
  test(`cleanupOnExit removes the dir on process.exit / an uncaught error (${how})`, async (t) => {
    const tmpRoot = scratch(t);
    const child = holder(tmpRoot, how);
    const root = await firstLine(child);
    const { code } = await closed(child);
    assert.notEqual(code, 0);
    assert.ok(root.startsWith(tmpRoot));
    assert.equal(existsSync(root), false);
  });
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`cleanupOnExit removes the dir on ${sig} and still dies by the signal`, async (t) => {
    const tmpRoot = scratch(t);
    const child = holder(tmpRoot, "wait");
    const root = await firstLine(child);
    assert.equal(existsSync(root), true);
    child.kill(sig);
    const { signal } = await closed(child);
    assert.equal(signal, sig);
    assert.equal(existsSync(root), false);
  });
}

// ── run-local.mjs end to end, with a fake HOME and a stub pi ────────────────

test("models: the floor is checked for every model the run uses, not just one", (t) => {
  // A run whose lenses use two models (a preset): a floor covering only one of
  // them must fail, naming the other, and leave nothing behind.
  const tmpRoot = scratch(t);
  assert.throws(
    () => createPiSandbox({ tmpRoot, modelsConfig: floored(MODEL), models: [MODEL, "google/gemini-3.8-flash"] }),
    /runs 'google\/gemini-3\.8-flash', which has no entry/,
  );
  assert.deepEqual(readdirSync(tmpRoot), []);
  const both = JSON.stringify({ providers: { openrouter: { modelOverrides: {
    [MODEL]: { compat: { openRouterRouting: { data_collection: "deny" } } },
    "google/gemini-3.8-flash": { compat: { openRouterRouting: { data_collection: "deny" } } },
  } } } });
  const box = createPiSandbox({ tmpRoot, modelsConfig: both, models: [MODEL, "google/gemini-3.8-flash"] });
  t.after(() => box.cleanup());
  assert.deepEqual(box.warnings, []);
});

test("models: a model no lens uses is not checked (no false failure)", (t) => {
  const tmpRoot = scratch(t);
  const box = createPiSandbox({ tmpRoot, modelsConfig: floored("google/gemini-3.8-flash"), models: ["google/gemini-3.8-flash"] });
  t.after(() => box.cleanup());
  assert.deepEqual(box.warnings, []);
});

test("models: the escape hatch still applies, with a warning per uncovered model", (t) => {
  const tmpRoot = scratch(t);
  const box = createPiSandbox({ tmpRoot, modelsConfig: floored("other/model"), models: [MODEL, "google/gemini-3.8-flash"], allowUnflooredModel: true });
  t.after(() => box.cleanup());
  assert.equal(box.warnings.length, 2);
});

test("models: an empty list is 'no model pinned', which fails closed under a floor", (t) => {
  const tmpRoot = scratch(t);
  assert.throws(() => createPiSandbox({ tmpRoot, modelsConfig: floored(), models: [] }), /no model is pinned/);
  assert.throws(() => createPiSandbox({ tmpRoot, modelsConfig: floored(), models: ["", "  "] }), /no model is pinned/);
});

test("a compliance floor with no model pinned fails closed, unless explicitly allowed", (t) => {
  // No model means pi runs its own default, which no floor entry can be known
  // to cover — so the floor would silently not apply.
  const tmpRoot = scratch(t);
  for (const model of [undefined, "", "  "]) {
    assert.throws(() => createPiSandbox({ tmpRoot, modelsConfig: floored(), model }), /no model is pinned/);
    assert.deepEqual(readdirSync(tmpRoot), []);
  }
  const box = createPiSandbox({ tmpRoot, modelsConfig: floored(), allowUnflooredModel: true });
  t.after(() => box.cleanup());
  assert.ok(existsSync(join(box.agentDir, "models.json")));
});

// The stub records what pi would have been given: argv, the agent-dir env, the
// key's presence, and the settings/models it found in that dir.
function stubPi(dir, exitCode = 0) {
  const stub = join(dir, "stub-pi");
  const record = join(dir, "record.json");
  const clean = JSON.stringify({ lens: "Security Review", summary: "s", findings: [] });
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
process.stdin.resume();
process.stdin.on("end", () => {
  const agent = process.env.PI_CODING_AGENT_DIR;
  const read = (f) => { try { return fs.readFileSync(path.join(agent, f), "utf8"); } catch { return null; } };
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({
    argv: process.argv.slice(2), agent, key: process.env.OPENROUTER_API_KEY || null,
    sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR || null,
    settings: read("settings.json"), models: read("models.json"),
    files: agent ? fs.readdirSync(agent).map((f) => [f, fs.readFileSync(path.join(agent, f), "utf8")]) : [],
  }));
  if (${exitCode}) process.exit(${exitCode});
  process.stdout.write(${JSON.stringify(clean)});
});
`, { mode: 0o755 });
  return { stub, record };
}

function repoWithChange(t) {
  const repo = scratch(t, "bpr-sandbox-repo-");
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "--initial-branch", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "source.js"), "before\n"); git("add", "."); git("commit", "-m", "base");
  writeFileSync(join(repo, "source.js"), "after\n");
  return repo;
}

function fakeHome(t) {
  const home = scratch(t, "bpr-sandbox-home-");
  mkdirSync(join(home, ".pi/agent"), { recursive: true });
  writeFileSync(join(home, ".pi/agent/settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 9 }, compaction: { enabled: true } }));
  writeFileSync(join(home, ".pi/agent/models.json"), JSON.stringify({ providers: { openrouter: { modelOverrides: { "x/y": { compat: { openRouterRouting: { sort: "price" } } } } } } }));
  writeFileSync(join(home, ".pi/agent/auth.json"), JSON.stringify({ openrouter: { type: "api_key", key: "sk-from-auth-json" } }));
  return home;
}

const runner = fileURLToPath(new URL("./run-local.mjs", import.meta.url));
function runLocal(t, { env = {}, exitCode = 0 } = {}) {
  const repo = repoWithChange(t);
  const home = fakeHome(t);
  const tmp = scratch(t, "bpr-sandbox-tmp-");
  const { stub, record } = stubPi(scratch(t, "bpr-sandbox-bin-"), exitCode);
  const before = snapshot(join(home, ".pi"));
  const base = { ...process.env };
  for (const k of ["MODELS_CONFIG", "ALLOW_UNFLOORED_MODEL", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "MODEL", "XDG_CONFIG_HOME"]) delete base[k];
  const run = spawnSync(process.execPath, [runner, "--lens", "security"], {
    cwd: repo, encoding: "utf8", timeout: 20_000,
    env: { ...base, HOME: home, TMPDIR: tmp, PI_BIN: stub, OPENROUTER_API_KEY: "sk-env-key-456", ...env },
  });
  const rec = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : null;
  return { run, rec, home, tmp, before, after: snapshot(join(home, ".pi")) };
}

test("run-local: pi gets a private agent dir with retries/compaction off; ~/.pi/agent is untouched", (t) => {
  const r = runLocal(t, { env: { MODELS_CONFIG: floored(), PI_CODING_AGENT_SESSION_DIR: "/should/not/leak" } });
  assert.equal(r.run.status, 0, r.run.stderr + r.run.stdout);
  assert.deepEqual(r.after, r.before);
  assert.ok(r.rec.agent.startsWith(r.tmp), `agent dir ${r.rec.agent} is not under the temp root`);
  assert.notEqual(r.rec.agent, join(r.home, ".pi/agent"));
  const settings = JSON.parse(r.rec.settings);
  assert.equal(settings.retry.enabled, false);
  assert.equal(settings.compaction.enabled, false);
  assert.equal(r.rec.sessionDir, null);
  // Routing floors: exactly the bytes the CI step writes.
  const ciHome = scratch(t);
  writeModelsConfig(floored(), ciHome);
  assert.equal(r.rec.models, readFileSync(join(ciHome, ".pi/agent/models.json"), "utf8"));
  // The key reached pi through the environment and was written nowhere.
  assert.equal(r.rec.key, "sk-env-key-456");
  for (const [, body] of r.rec.files) assert.doesNotMatch(body, /sk-env-key-456|sk-from-auth-json/);
  // Project-local pi config can't turn retries back on, and the repo under
  // review can't add context files, skills, extensions or MCP servers, or widen
  // the read-only toolset: the same isolation dispatch.mjs --reviewer pi uses.
  for (const flag of ["--no-approve", "--no-context-files", "--no-skills", "--no-extensions", "--no-mcp"]) {
    assert.ok(r.rec.argv.includes(flag), `run-local pi argv lacks ${flag}: ${r.rec.argv.join(" ")}`);
  }
  // The session is persisted only into the attempt's private session dir (the
  // attempt ledger reads it, #213), never pi's default session store.
  assert.ok(!r.rec.argv.includes("--no-session"));
  assert.ok(r.rec.argv.includes("--session-dir"), `run-local pi argv lacks --session-dir: ${r.rec.argv.join(" ")}`);
  const sessionDir = r.rec.argv[r.rec.argv.indexOf("--session-dir") + 1];
  assert.ok(sessionDir.startsWith(r.tmp), `session dir ${sessionDir} is not under the temp root`);
  assert.equal(r.rec.argv[r.rec.argv.indexOf("--tools") + 1], "read,grep,find,ls");
  // Gone afterwards.
  assert.equal(existsSync(r.rec.agent), false);
  assert.deepEqual(readdirSync(r.tmp), []);
});

test("run-local: the temp dir is deleted when pi fails, too", (t) => {
  const r = runLocal(t, { exitCode: 7 });
  assert.equal(r.run.status, 1);
  assert.ok(r.rec.agent);
  assert.equal(existsSync(r.rec.agent), false);
  assert.deepEqual(readdirSync(r.tmp), []);
  assert.deepEqual(r.after, r.before);
});

test("run-local: a floor that misses the model stops the run before pi starts", (t) => {
  const r = runLocal(t, { env: { MODELS_CONFIG: floored("other/model") } });
  assert.notEqual(r.run.status, 0);
  assert.match(r.run.stderr, /zdr\/data_collection floor/);
  assert.equal(r.rec, null);
  assert.deepEqual(readdirSync(r.tmp), []);
  const allowed = runLocal(t, { env: { MODELS_CONFIG: floored("other/model"), ALLOW_UNFLOORED_MODEL: "true" } });
  assert.equal(allowed.run.status, 0, allowed.run.stderr);
  assert.match(allowed.run.stderr, /NONE of them apply/);
});

test("run-local: an out-of-allowlist models_config is rejected before pi starts", (t) => {
  const r = runLocal(t, { env: { MODELS_CONFIG: JSON.stringify({ providers: { openrouter: { apiKey: "x" } } }) } });
  assert.notEqual(r.run.status, 0);
  assert.match(r.run.stderr, /rejected key/);
  assert.equal(r.rec, null);
});

// ── dispatch.mjs --reviewer pi ──────────────────────────────────────────────

function dispatchPi(t, { modelArgs = ["--model", MODEL], env = {} } = {}) {
  const repo = repoWithChange(t);
  writeFileSync(join(repo, "diff.patch"), "diff --git a/x b/x\n");
  const home = fakeHome(t);
  const tmp = scratch(t, "bpr-sandbox-tmp-");
  const bin = scratch(t, "bpr-sandbox-bin-");
  const { stub, record } = stubPi(bin);
  execFileSync("cp", [stub, join(bin, "pi")]);
  const before = snapshot(join(home, ".pi"));
  const base = { ...process.env };
  for (const k of ["BPR_REVIEWER", "BPR_MODEL", "BPR_REVIEWER_CMD", "MODELS_CONFIG", "ALLOW_UNFLOORED_MODEL", "PI_CODING_AGENT_DIR"]) delete base[k];
  const cli = fileURLToPath(new URL("./dispatch.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [cli, "--repo", repo, "--diff", "diff.patch", "--lens", "security", "--reviewer", "pi", ...modelArgs], {
    encoding: "utf8", timeout: 20_000,
    env: { ...base, HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: join(home, ".config"), PATH: `${bin}:${process.env.PATH}`, OPENROUTER_API_KEY: "sk-env-key-456", MODELS_CONFIG: floored(), ...env },
  });
  return { run, record, home, tmp, before };
}

test("dispatch: pi reviewer runs against the isolated config and leaves ~/.pi/agent alone", (t) => {
  const { run, record, home, tmp, before } = dispatchPi(t);
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const rec = JSON.parse(readFileSync(record, "utf8"));
  assert.ok(rec.agent.startsWith(tmp));
  assert.equal(JSON.parse(rec.settings).retry.enabled, false);
  assert.equal(JSON.parse(rec.settings).compaction.enabled, false);
  const ciHome = scratch(t);
  writeModelsConfig(floored(), ciHome);
  assert.equal(rec.models, readFileSync(join(ciHome, ".pi/agent/models.json"), "utf8"));
  assert.equal(existsSync(rec.agent), false);
  assert.deepEqual(readdirSync(tmp), []);
  assert.deepEqual(snapshot(join(home, ".pi")), before);
});

test("dispatch: a floored MODELS_CONFIG with no model pinned stops before pi starts", (t) => {
  const r = dispatchPi(t, { modelArgs: [] });
  assert.notEqual(r.run.status, 0, r.run.stdout);
  assert.match(r.run.stderr, /no model is pinned/);
  assert.equal(existsSync(r.record), false);
  assert.deepEqual(readdirSync(r.tmp), []);
  const allowed = dispatchPi(t, { modelArgs: [], env: { ALLOW_UNFLOORED_MODEL: "true" } });
  assert.equal(allowed.run.status, 0, allowed.run.stderr + allowed.run.stdout);
});
