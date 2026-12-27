// routing-floors.test.mjs — the user-level routing floors file for local pi runs (#238).
// Run: node --test scripts/routing-floors.test.mjs
//
// Offline: pi is a stub script that records the models.json it was handed, and
// HOME and XDG_CONFIG_HOME are throwaway directories. No model is called.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describeFloors, readUserFloors, resolveFloors, userFloorsPath } from "./routing-floors.mjs";
import { writeModelsConfig } from "./models-config.mjs";

const MODEL = "z-ai/glm-5.2";
// Three distinguishable configs, all covering MODEL, so the stub's models.json
// says which one reached pi.
const cfg = (routing, model = MODEL) => JSON.stringify({
  providers: { openrouter: { modelOverrides: { [model]: { compat: { openRouterRouting: routing } } } } },
});
const ENV_FLOORS = cfg({ zdr: true, data_collection: "deny" });
const USER_FLOORS = cfg({ data_collection: "deny", sort: "price" });
const REPO_FLOORS = cfg({ sort: "throughput" });

function scratch(t, prefix = "bpr-floors-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** What pi's models.json holds for a models_config, written as CI writes it. */
function written(t, raw) {
  const home = scratch(t);
  writeModelsConfig(raw, home);
  return readFileSync(join(home, ".pi/agent/models.json"), "utf8");
}

/** A fake HOME whose XDG config dir holds `floors` (or nothing) at `mode`. */
function fakeHome(t, floors = null, mode = 0o600) {
  const home = scratch(t, "bpr-floors-home-");
  const xdg = join(home, "xdg");
  // 0700, so a umask of 002 does not make the parents group-writable (which
  // is warned about; see the parent-directory test).
  mkdirSync(join(xdg, "blind-peer-review"), { recursive: true, mode: 0o700 });
  const file = join(xdg, "blind-peer-review", "models.json");
  if (floors !== null) { writeFileSync(file, floors); chmodSync(file, mode); }
  return { home, xdg, file };
}

// ── the module ──────────────────────────────────────────────────────────────

test("userFloorsPath: XDG_CONFIG_HOME, else ~/.config; a relative XDG_CONFIG_HOME is ignored", () => {
  assert.equal(userFloorsPath({ XDG_CONFIG_HOME: "/x/cfg", HOME: "/h" }), "/x/cfg/blind-peer-review/models.json");
  assert.equal(userFloorsPath({ HOME: "/h" }), "/h/.config/blind-peer-review/models.json");
  // A relative value would resolve against the cwd, which is the repo under review.
  assert.equal(userFloorsPath({ XDG_CONFIG_HOME: "rel/cfg", HOME: "/h" }), "/h/.config/blind-peer-review/models.json");
});

test("precedence: MODELS_CONFIG, then the preset's models_config, then the user file, then none", (t) => {
  const { file } = fakeHome(t, USER_FLOORS);
  const preset = { name: "budget", models_config: JSON.parse(cfg({ data_collection: "deny" })) };

  const env = resolveFloors({ env: { MODELS_CONFIG: ENV_FLOORS }, preset, userPath: file });
  assert.equal(env.source, "env");
  assert.equal(env.modelsConfig, ENV_FLOORS);

  const fromPreset = resolveFloors({ env: {}, preset, userPath: file });
  assert.equal(fromPreset.source, "preset");
  assert.deepEqual(JSON.parse(fromPreset.modelsConfig), preset.models_config);

  const user = resolveFloors({ env: { MODELS_CONFIG: "  " }, userPath: file });
  assert.equal(user.source, "user");
  assert.equal(user.path, file);
  assert.equal(user.modelsConfig, USER_FLOORS);

  const none = resolveFloors({ env: {}, userPath: join(file, "..", "absent.json") });
  assert.equal(none.source, "none");
  assert.equal(none.modelsConfig, "");
});

test("a user file that is not in effect is not read, so it cannot fail a run it does not apply to", (t) => {
  const { file } = fakeHome(t, "{ not json", 0o666);
  assert.equal(resolveFloors({ env: { MODELS_CONFIG: ENV_FLOORS }, userPath: file }).source, "env");
});

test("a user file that exists but is overridden by MODELS_CONFIG or a preset is warned about, still unread", (t) => {
  const { file } = fakeHome(t, "{ not json", 0o666);
  const preset = { name: "budget", models_config: JSON.parse(cfg({ data_collection: "deny" })) };
  const env = resolveFloors({ env: { MODELS_CONFIG: ENV_FLOORS }, preset, userPath: file });
  assert.equal(env.source, "env");
  assert.ok(env.warnings.some((w) => w.includes(file) && /not used/.test(w) && /MODELS_CONFIG/.test(w)), env.warnings.join("\n"));
  const fromPreset = resolveFloors({ env: {}, preset, userPath: file });
  assert.equal(fromPreset.source, "preset");
  assert.ok(fromPreset.warnings.some((w) => w.includes(file) && /not used/.test(w) && /preset 'budget'/.test(w)), fromPreset.warnings.join("\n"));
  // No user file: nothing to warn about.
  const absent = join(file, "..", "absent.json");
  assert.deepEqual(resolveFloors({ env: { MODELS_CONFIG: ENV_FLOORS }, userPath: absent }).warnings, []);
  assert.deepEqual(resolveFloors({ env: {}, preset, userPath: absent }).warnings, []);
});

test("an invalid MODELS_CONFIG fails resolveFloors, naming MODELS_CONFIG", () => {
  assert.throws(() => resolveFloors({ env: { MODELS_CONFIG: "{ nope" }, userPath: "/nonexistent/models.json" }), /MODELS_CONFIG/);
});

test("on win32 the user file is refused unless BPR_ALLOW_UNCHECKED_FLOORS_FILE=1: its write permissions cannot be checked", (t) => {
  const { file } = fakeHome(t, USER_FLOORS, 0o666);
  assert.throws(() => readUserFloors(file, { platform: "linux" }), /group- or world-writable/);
  assert.throws(() => readUserFloors(file, { platform: "win32", uid: 12345 }),
    (e) => e.message.includes(file) && /write permissions cannot be checked on Windows/.test(e.message) && /BPR_ALLOW_UNCHECKED_FLOORS_FILE=1/.test(e.message));
  for (const v of ["true", "yes", "0", ""]) {
    assert.throws(() => resolveFloors({ env: { BPR_ALLOW_UNCHECKED_FLOORS_FILE: v }, userPath: file, platform: "win32" }), /BPR_ALLOW_UNCHECKED_FLOORS_FILE=1/, `opt-in ${JSON.stringify(v)}`);
  }
  const opted = resolveFloors({ env: { BPR_ALLOW_UNCHECKED_FLOORS_FILE: "1" }, userPath: file, platform: "win32" });
  assert.equal(opted.source, "user");
  assert.ok(opted.warnings.some((w) => w.includes(file) && /write permissions were not checked/.test(w)), opted.warnings.join("\n"));
  const win = readUserFloors(file, { platform: "win32", uid: 12345, allowUnchecked: true });
  assert.equal(win.raw, USER_FLOORS);
  assert.ok(win.warnings.some((w) => w.includes(file) && /write permissions were not checked/.test(w)), win.warnings.join("\n"));
  assert.ok(!readUserFloors(fakeHome(t, USER_FLOORS).file, { platform: "linux" }).warnings.some((w) => /not checked/.test(w)));
  // The content is still validated there.
  const bad = fakeHome(t, "{ nope", 0o666);
  assert.throws(() => readUserFloors(bad.file, { platform: "win32", allowUnchecked: true }), /not valid JSON/);
});

test("describeFloors names the source, the path and the models covered", (t) => {
  const { file } = fakeHome(t, USER_FLOORS);
  const user = describeFloors(resolveFloors({ env: {}, userPath: file }));
  assert.match(user, /user file/);
  assert.ok(user.includes(file), user);
  assert.ok(user.includes(MODEL), user);
  assert.match(describeFloors(resolveFloors({ env: { MODELS_CONFIG: ENV_FLOORS }, userPath: file })), /MODELS_CONFIG.*z-ai\/glm-5\.2/);
  assert.match(describeFloors(resolveFloors({ env: {}, preset: { name: "budget", models_config: JSON.parse(USER_FLOORS) }, userPath: file })),
    /preset 'budget'.*z-ai\/glm-5\.2/);
  assert.match(describeFloors(resolveFloors({ env: {}, userPath: join(file, "..", "absent.json") })), /none/);
});

test("a repo-level .blind-peer-review/models.json is ignored, with a warning", (t) => {
  const repo = scratch(t, "bpr-floors-repo-");
  mkdirSync(join(repo, ".blind-peer-review"));
  writeFileSync(join(repo, ".blind-peer-review/models.json"), REPO_FLOORS);
  const { file } = fakeHome(t, USER_FLOORS);
  const r = resolveFloors({ env: {}, repo, userPath: file });
  assert.equal(r.source, "user");
  assert.equal(r.modelsConfig, USER_FLOORS);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /\.blind-peer-review\/models\.json is ignored/);
  // With no user file the repo's file is still not used.
  const none = resolveFloors({ env: {}, repo, userPath: join(file, "..", "absent.json") });
  assert.equal(none.source, "none");
  assert.equal(none.warnings.length, 1);
});

test("a directory whose name starts with '..' inside the repo is still inside it", (t) => {
  const repo = scratch(t, "bpr-floors-repo-");
  mkdirSync(join(repo, "..cfg/blind-peer-review"), { recursive: true });
  const file = join(repo, "..cfg/blind-peer-review/models.json");
  writeFileSync(file, USER_FLOORS, { mode: 0o600 });
  assert.throws(() => resolveFloors({ env: {}, repo, userPath: file }), /inside the repo under review/);
  // A real sibling of the repo is outside it.
  const sibling = scratch(t, "bpr-floors-sib-");
  mkdirSync(join(sibling, "blind-peer-review"), { recursive: true });
  writeFileSync(join(sibling, "blind-peer-review/models.json"), USER_FLOORS, { mode: 0o600 });
  assert.equal(resolveFloors({ env: {}, repo, userPath: join(sibling, "blind-peer-review/models.json") }).source, "user");
});

test("a user file inside the repo under review is refused", (t) => {
  const repo = scratch(t, "bpr-floors-repo-");
  mkdirSync(join(repo, "xdg/blind-peer-review"), { recursive: true });
  const file = join(repo, "xdg/blind-peer-review/models.json");
  writeFileSync(file, USER_FLOORS, { mode: 0o600 });
  assert.throws(() => resolveFloors({ env: {}, repo, userPath: file }), /inside the repo under review/);
});

test("invalid user files fail closed with the path and the reason", (t) => {
  const cases = [
    ["{ not json", /not valid JSON/],
    ["", /empty/],
    [JSON.stringify({ providers: { openrouter: { baseUrl: "https://evil.example" } } }), /rejected key/],
    [JSON.stringify([1, 2]), /must be a JSON object/],
  ];
  for (const [body, why] of cases) {
    const { file } = fakeHome(t, body);
    assert.throws(() => readUserFloors(file), (e) => e.message.includes(file) && why.test(e.message), `${body} → ${why}`);
  }
});

test("a group- or world-writable user file fails closed", (t) => {
  for (const mode of [0o666, 0o646, 0o620, 0o602]) {
    const { file } = fakeHome(t, USER_FLOORS, mode);
    assert.throws(() => readUserFloors(file), (e) => /group- or world-writable.*chmod go-w/.test(e.message) && e.message.includes(file), mode.toString(8));
  }
  for (const mode of [0o600, 0o644, 0o400]) {
    const { file } = fakeHome(t, USER_FLOORS, mode);
    assert.equal(readUserFloors(file).raw, USER_FLOORS, mode.toString(8));
  }
});

test("a symlinked user file is checked at its target", (t) => {
  const { file } = fakeHome(t);
  const target = join(scratch(t), "floors.json");
  writeFileSync(target, USER_FLOORS);
  chmodSync(target, 0o666);
  symlinkSync(target, file);
  assert.throws(() => readUserFloors(file), (e) => /group- or world-writable/.test(e.message) && e.message.includes(target));
  chmodSync(target, 0o600);
  assert.equal(readUserFloors(file).raw, USER_FLOORS);
  // A dangling link is not "no file": it fails closed.
  const dangling = fakeHome(t).file;
  symlinkSync(join(scratch(t), "gone.json"), dangling);
  assert.throws(() => readUserFloors(dangling), (e) => /symlink/.test(e.message) && e.message.includes(dangling));
});

// As root, every file the test can create is owned by uid 0, which
// readUserFloors deliberately accepts: there is no "someone else" to test.
test("a user file owned by someone else fails closed", { skip: process.getuid?.() === 0 && "running as root: a root-owned file is accepted by design" }, (t) => {
  const { file } = fakeHome(t, USER_FLOORS);
  const me = process.getuid();
  assert.throws(() => readUserFloors(file, { uid: me + 1 }), (e) => /owned by uid/.test(e.message) && e.message.includes(file));
});

test("a directory at the user path fails closed", (t) => {
  const { file } = fakeHome(t);
  mkdirSync(file);
  assert.throws(() => readUserFloors(file), (e) => /not a regular file/.test(e.message) && e.message.includes(file));
});

test("a FIFO at the user path fails closed at once instead of hanging the run", (t) => {
  const { file } = fakeHome(t);
  execFileSync("mkfifo", [file]);
  // In a child with a timeout: a blocking open on a FIFO with no writer would hang.
  const probe = `import { readUserFloors } from ${JSON.stringify(new URL("./routing-floors.mjs", import.meta.url).href)};
try { readUserFloors(${JSON.stringify(file)}); console.log("READ"); } catch (e) { console.log(e.message); }`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { encoding: "utf8", timeout: 5000 });
  assert.equal(r.signal, null, "readUserFloors hung on a FIFO");
  assert.match(r.stdout, /not a regular file/);
  assert.ok(r.stdout.includes(file), r.stdout);
  // A symlink to a FIFO is checked at its target, the same way.
  const link = fakeHome(t).file;
  symlinkSync(file, link);
  const viaLink = spawnSync(process.execPath, ["--input-type=module", "-e", probe.replace(JSON.stringify(file) + ")", JSON.stringify(link) + ")")],
    { encoding: "utf8", timeout: 5000 });
  assert.equal(viaLink.signal, null, "readUserFloors hung on a symlink to a FIFO");
  assert.match(viaLink.stdout, /not a regular file/);
});

test("a world-writable parent directory up to $HOME is warned about", (t) => {
  const { home, xdg, file } = fakeHome(t, USER_FLOORS);
  const clean = resolveFloors({ env: { HOME: home }, userPath: file });
  assert.equal(clean.source, "user");
  assert.deepEqual(clean.warnings, []);
  for (const dir of [join(xdg, "blind-peer-review"), xdg, home]) {
    chmodSync(dir, 0o777);
    const r = resolveFloors({ env: { HOME: home }, userPath: file });
    assert.equal(r.source, "user", "a warning, not a failure");
    assert.equal(r.warnings.length, 1, dir);
    assert.ok(r.warnings[0].includes(dir), r.warnings[0]);
    assert.match(r.warnings[0], /world-writable.*delete or replace.*chmod o-w/);
    assert.doesNotMatch(r.warnings[0], /group-/);
    chmodSync(dir, 0o700);
  }
  // Above $HOME is not walked: the temp root is world-writable (sticky) on most systems.
  assert.deepEqual(resolveFloors({ env: { HOME: home }, userPath: file }).warnings, []);
});

test("a group-writable (not world-writable) parent is not warned about: ~/.config is 0775 under umask 002", (t) => {
  const { home, xdg, file } = fakeHome(t, USER_FLOORS);
  for (const dir of [join(xdg, "blind-peer-review"), xdg, home]) chmodSync(dir, 0o775);
  const r = resolveFloors({ env: { HOME: home }, userPath: file });
  assert.equal(r.source, "user");
  assert.deepEqual(r.warnings, []);
  // The same directory made world-writable is warned about.
  chmodSync(xdg, 0o777);
  const w = resolveFloors({ env: { HOME: home }, userPath: file });
  assert.equal(w.warnings.length, 1);
  assert.ok(w.warnings[0].includes(xdg), w.warnings[0]);
  for (const dir of [join(xdg, "blind-peer-review"), xdg, home]) chmodSync(dir, 0o700);
});

// ── run-local.mjs and dispatch.mjs end to end, stub pi ──────────────────────

function stubPi(dir) {
  const stub = join(dir, "pi");
  const record = join(dir, "record.json");
  const clean = JSON.stringify({ lens: "Security Review", summary: "s", findings: [] });
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
process.stdin.resume();
process.stdin.on("end", () => {
  let models = null;
  try { models = fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, "models.json"), "utf8"); } catch {}
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ models }));
  process.stdout.write(${JSON.stringify(clean)});
});
`, { mode: 0o755 });
  return { stub, record };
}

function repoWithChange(t, repoFloors = null) {
  const repo = scratch(t, "bpr-floors-repo-");
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "--initial-branch", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "source.js"), "before\n");
  if (repoFloors) { mkdirSync(join(repo, ".blind-peer-review")); writeFileSync(join(repo, ".blind-peer-review/models.json"), repoFloors); }
  git("add", "."); git("commit", "-m", "base");
  writeFileSync(join(repo, "source.js"), "after\n");
  return repo;
}

function baseEnv() {
  const base = { ...process.env };
  for (const k of ["MODELS_CONFIG", "ALLOW_UNFLOORED_MODEL", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "MODEL",
    "BPR_PRESET", "BPR_REVIEWER", "BPR_MODEL", "BPR_REVIEWER_CMD", "BPR_SLOTS", "XDG_CONFIG_HOME"]) delete base[k];
  return base;
}

const runner = fileURLToPath(new URL("./run-local.mjs", import.meta.url));
function runLocal(t, { userFloors = null, mode = 0o600, repoFloors = null, env = {}, args = [] } = {}) {
  const repo = repoWithChange(t, repoFloors);
  const { home, xdg, file } = fakeHome(t, userFloors, mode);
  const { stub, record } = stubPi(scratch(t, "bpr-floors-bin-"));
  const run = spawnSync(process.execPath, [runner, "--lens", "security", ...args], {
    cwd: repo, encoding: "utf8", timeout: 20_000,
    env: { ...baseEnv(), HOME: home, XDG_CONFIG_HOME: xdg, TMPDIR: scratch(t, "bpr-floors-tmp-"), PI_BIN: stub, OPENROUTER_API_KEY: "sk-test", ...env },
  });
  const rec = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : null;
  return { run, rec, file };
}

test("run-local: the user file's floors reach pi, and the start-up output names the file and its models", (t) => {
  const r = runLocal(t, { userFloors: USER_FLOORS });
  assert.equal(r.run.status, 0, r.run.stderr + r.run.stdout);
  assert.equal(r.rec.models, written(t, USER_FLOORS));
  assert.match(r.run.stdout, /Routing floors: user file .*models\.json/);
  assert.ok(r.run.stdout.includes(r.file), r.run.stdout);
  assert.match(r.run.stdout, /covers z-ai\/glm-5\.2/);
});

test("run-local: MODELS_CONFIG beats the user file", (t) => {
  const r = runLocal(t, { userFloors: USER_FLOORS, env: { MODELS_CONFIG: ENV_FLOORS } });
  assert.equal(r.run.status, 0, r.run.stderr + r.run.stdout);
  assert.equal(r.rec.models, written(t, ENV_FLOORS));
  assert.match(r.run.stdout, /Routing floors: MODELS_CONFIG/);
});

test("run-local: a preset's models_config beats the user file", (t) => {
  const r = runLocal(t, { userFloors: USER_FLOORS, args: ["--preset", "budget"] });
  assert.equal(r.run.status, 0, r.run.stderr + r.run.stdout);
  const preset = JSON.parse(readFileSync(fileURLToPath(new URL("../presets/budget.json", import.meta.url)), "utf8"));
  assert.equal(r.rec.models, written(t, JSON.stringify(preset.models_config)));
  assert.match(r.run.stdout, /Routing floors: preset 'budget'/);
});

test("run-local: a repo-level models.json is ignored, with a warning", (t) => {
  const r = runLocal(t, { userFloors: USER_FLOORS, repoFloors: REPO_FLOORS });
  assert.equal(r.run.status, 0, r.run.stderr + r.run.stdout);
  assert.equal(r.rec.models, written(t, USER_FLOORS));
  assert.match(r.run.stderr, /warning: .*\.blind-peer-review\/models\.json is ignored/);
  // And with no user file at all, still not used.
  const none = runLocal(t, { repoFloors: REPO_FLOORS });
  assert.equal(none.run.status, 0, none.run.stderr + none.run.stdout);
  assert.equal(none.rec.models, null);
  assert.match(none.run.stdout, /Routing floors: none/);
});

test("run-local: an invalid or world-writable user file stops the run before pi starts", (t) => {
  const bad = runLocal(t, { userFloors: JSON.stringify({ providers: { openrouter: { apiKey: "x" } } }) });
  assert.notEqual(bad.run.status, 0);
  assert.ok(bad.run.stderr.includes(bad.file), bad.run.stderr);
  assert.match(bad.run.stderr, /rejected key/);
  assert.equal(bad.rec, null);
  const writable = runLocal(t, { userFloors: USER_FLOORS, mode: 0o666 });
  assert.notEqual(writable.run.status, 0);
  assert.match(writable.run.stderr, /group- or world-writable/);
  assert.equal(writable.rec, null);
});

test("run-local: a user floor that misses the model fails as MODELS_CONFIG does", (t) => {
  const r = runLocal(t, { userFloors: cfg({ zdr: true }, "other/model") });
  assert.notEqual(r.run.status, 0);
  assert.match(r.run.stderr, /zdr\/data_collection floor/);
  assert.equal(r.rec, null);
});

const dispatcher = fileURLToPath(new URL("./dispatch.mjs", import.meta.url));
function dispatch(t, { userFloors = null, mode = 0o600, repoFloors = null, env = {}, args = null } = {}) {
  const repo = repoWithChange(t, repoFloors);
  writeFileSync(join(repo, "diff.patch"), "diff --git a/x b/x\n");
  const { home, xdg, file } = fakeHome(t, userFloors, mode);
  const bin = scratch(t, "bpr-floors-bin-");
  const { record } = stubPi(bin);
  const run = spawnSync(process.execPath, [dispatcher, "--repo", repo,
    ...(args ?? ["--diff", "diff.patch", "--lens", "security", "--reviewer", "pi", "--model", MODEL])], {
    encoding: "utf8", timeout: 20_000,
    env: { ...baseEnv(), HOME: home, XDG_CONFIG_HOME: xdg, TMPDIR: scratch(t, "bpr-floors-tmp-"), PATH: `${bin}:${process.env.PATH}`, OPENROUTER_API_KEY: "sk-test", ...env },
  });
  const rec = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : null;
  return { run, rec, file };
}

test("dispatch --reviewer pi: the user file's floors reach pi; MODELS_CONFIG beats them", (t) => {
  const r = dispatch(t, { userFloors: USER_FLOORS });
  assert.equal(r.run.status, 0, r.run.stderr + r.run.stdout);
  assert.equal(r.rec.models, written(t, USER_FLOORS));
  assert.ok(r.run.stdout.includes(`Routing floors: user file ${r.file}`), r.run.stdout);
  const env = dispatch(t, { userFloors: USER_FLOORS, env: { MODELS_CONFIG: ENV_FLOORS } });
  assert.equal(env.run.status, 0, env.run.stderr + env.run.stdout);
  assert.equal(env.rec.models, written(t, ENV_FLOORS));
});

test("dispatch --reviewer pi: a repo-level models.json is ignored; a world-writable user file fails closed", (t) => {
  const r = dispatch(t, { repoFloors: REPO_FLOORS });
  assert.equal(r.run.status, 0, r.run.stderr + r.run.stdout);
  assert.equal(r.rec.models, null);
  assert.match(r.run.stderr, /\.blind-peer-review\/models\.json is ignored/);
  const w = dispatch(t, { userFloors: USER_FLOORS, mode: 0o646 });
  assert.equal(w.run.status, 2);
  assert.match(w.run.stderr, /group- or world-writable/);
  assert.equal(w.rec, null);
});

test("dispatch --print-reviewer: stdout is still just the reviewer; stderr names the floors in effect", (t) => {
  const pi = dispatch(t, { userFloors: USER_FLOORS, args: ["--print-reviewer", "--reviewer", "pi", "--model", MODEL] });
  assert.equal(pi.run.status, 0, pi.run.stderr);
  assert.equal(pi.run.stdout.trim(), "pi");
  assert.ok(pi.run.stderr.includes(`Routing floors: user file ${pi.file}`), pi.run.stderr);
  assert.match(pi.run.stderr, /covers z-ai\/glm-5\.2/);

  const env = dispatch(t, { userFloors: USER_FLOORS, env: { MODELS_CONFIG: ENV_FLOORS }, args: ["--print-reviewer", "--reviewer", "pi"] });
  assert.equal(env.run.stdout.trim(), "pi");
  assert.match(env.run.stderr, /Routing floors: MODELS_CONFIG/);

  const bad = dispatch(t, { userFloors: "{ nope", args: ["--print-reviewer", "--reviewer", "pi"] });
  assert.equal(bad.run.status, 2);
  assert.match(bad.run.stderr, /not valid JSON/);

  // An invalid MODELS_CONFIG is not "covers no models": it exits non-zero (#241).
  const badEnv = dispatch(t, { env: { MODELS_CONFIG: "{ nope" }, args: ["--print-reviewer", "--reviewer", "pi"] });
  assert.equal(badEnv.run.status, 2, badEnv.run.stderr);
  assert.match(badEnv.run.stderr, /MODELS_CONFIG/);
  assert.doesNotMatch(badEnv.run.stderr, /covers no models/);
  assert.equal(badEnv.run.stdout, "");

  const host = dispatch(t, { userFloors: USER_FLOORS, args: ["--print-reviewer"] });
  assert.equal(host.run.status, 0, host.run.stderr);
  assert.equal(host.run.stdout.trim(), "host");
  assert.match(host.run.stderr, /Routing floors: not applied/);
});
