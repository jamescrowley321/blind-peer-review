// Offline tests for the per-lens fallback chain (#212). No model calls: the
// chain logic is driven by fake attempts, and the runners by a stub pi whose
// behaviour is chosen per requested model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  ADVANCE_CLASSES, DEFAULT_MAX_ATTEMPTS, FATAL_CLASSES, LensChainError, MAX_CHAIN,
  isFatalChainError, lensOutcome, parseModelChain, resolveMaxAttempts, runLensChain,
} from "./lens-chain.mjs";
import { createSlotPool, SlotsCancelledError } from "./model-slots.mjs";
import { buildMatrix, parseLensModels, readRegistry } from "./lens-matrix.mjs";
import {
  checkEvidence, lensModelsText, localModelChooser, presetChainFor, presetModelIds, readPreset, resolveModelInputs, validatePreset,
} from "./presets.mjs";
import { createPiSandbox } from "./pi-sandbox.mjs";
import { changedLines, findingsOutsideDiff, parseReviewOutput } from "./review-output.mjs";
import failureTools from "./reviewer-failure.cjs";

const { FAILURE_CLASSES } = failureTools;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NAMES = readRegistry(ROOT);

// ── chain syntax ──────────────────────────────────────────────────────────────

test("a chain is a comma-separated, ordered list of model slugs", () => {
  assert.deepEqual(parseModelChain("z-ai/glm-5.3, deepseek/deepseek-v4-flash"), ["z-ai/glm-5.3", "deepseek/deepseek-v4-flash"]);
  assert.deepEqual(parseModelChain("  a/b  "), ["a/b"]);
  assert.deepEqual(parseModelChain(["a/b", "c/d"]), ["a/b", "c/d"], "the JSON (preset) form is an array");
  assert.deepEqual(parseModelChain("openrouter/auto:floor"), ["openrouter/auto:floor"]);
  assert.deepEqual(parseModelChain(""), [], "empty is no chain, not an error: the caller's default applies");
});

test("a malformed chain fails, naming where it came from", () => {
  const bad = [
    ["a/b,,c/d", /empty entry/],
    ["a/b, ", /empty entry/],
    ["a/b c/d", /not a model slug/],
    ["a/b;rm -rf", /not a model slug/],
    ["a/b, a/b", /more than once/],
    [Array.from({ length: MAX_CHAIN + 1 }, (_, i) => `m/m${i}`).join(","), new RegExp(`at most ${MAX_CHAIN}`)],
    [["a/b", 7], /not a model slug/],
    [{ a: 1 }, /list of model slugs/],
  ];
  for (const [raw, re] of bad) {
    assert.throws(() => parseModelChain(raw, "lens_models.cold_read"), (e) => re.test(e.message) && /lens_models\.cold_read/.test(e.message), JSON.stringify(raw));
  }
});

test("the attempt limit defaults to 3 and must be a small positive integer", () => {
  assert.equal(DEFAULT_MAX_ATTEMPTS, 3);
  assert.deepEqual(resolveMaxAttempts({}), { maxAttempts: 3, source: "default" });
  assert.deepEqual(resolveMaxAttempts({ env: { BPR_MAX_ATTEMPTS: "2" } }), { maxAttempts: 2, source: "BPR_MAX_ATTEMPTS" });
  assert.deepEqual(resolveMaxAttempts({ flag: "1", env: { BPR_MAX_ATTEMPTS: "2" } }), { maxAttempts: 1, source: "--max-attempts" });
  for (const v of ["0", "-1", "1.5", "3x", String(MAX_CHAIN + 1)]) {
    assert.throws(() => resolveMaxAttempts({ flag: v }), /--max-attempts/, v);
  }
});

// ── config: lens_models, default_model, matrix ────────────────────────────────

test("lens_models takes a chain per lens and default_model takes a chain", () => {
  assert.deepEqual(parseLensModels("cold_read = z-ai/glm-5.3, deepseek/deepseek-v4-flash\nsecurity = a/b", NAMES),
    { cold_read: ["z-ai/glm-5.3", "deepseek/deepseek-v4-flash"], security: ["a/b"] });
  const m = buildMatrix({ enabled: "cold_read\nsecurity\nedge_case", lensModels: "cold_read = a/b, c/d", defaultModel: "e/f, g/h", names: NAMES });
  assert.deepEqual(m.include[0], { lens: "cold_read", name: NAMES.cold_read, model: "a/b", models: ["a/b", "c/d"] });
  assert.deepEqual(m.include[1], { lens: "security", name: NAMES.security, model: "e/f", models: ["e/f", "g/h"] });
});

test("a one-model config keeps the old matrix shape exactly", () => {
  const m = buildMatrix({ enabled: "cold_read", lensModels: "cold_read = a/b", defaultModel: "c/d", names: NAMES });
  assert.deepEqual(m.include[0], { lens: "cold_read", name: NAMES.cold_read, model: "a/b" });
});

test("an unknown lens or a malformed chain fails the config", () => {
  assert.throws(() => parseLensModels("cold_reed = a/b, c/d", NAMES), /unknown lens: cold_reed/);
  assert.throws(() => parseLensModels("cold_read = a/b,,c/d", NAMES), /lens_models\.cold_read.*empty entry/);
  assert.throws(() => parseLensModels("cold_read = a/b, a/b", NAMES), /more than once/);
  assert.throws(() => buildMatrix({ enabled: "cold_read", lensModels: "", defaultModel: "a/b c/d", names: NAMES }), /default_model.*not a model slug/);
});

function configStep(t, env) {
  const dir = mkdtempSync(join(tmpdir(), "bpr-chain-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "out");
  writeFileSync(out, "");
  const run = spawnSync(process.execPath, [join(ROOT, "scripts/lens-matrix.mjs")], {
    encoding: "utf8", env: { PATH: process.env.PATH, ACTION_PATH: ROOT, GITHUB_OUTPUT: out, ENABLED: "cold_read\nsecurity", ...env },
  });
  return { ...run, output: readFileSync(out, "utf8") };
}
const floorFor = (...models) => JSON.stringify({ providers: { openrouter: { modelOverrides: Object.fromEntries(
  models.map((m) => [m, { compat: { openRouterRouting: { data_collection: "deny" } } }])) } } });

test("config job: every chain entry is checked against the models_config floors", (t) => {
  const covered = configStep(t, { LENS_MODELS: "cold_read = a/b, c/d", DEFAULT_MODEL: "a/b", MODELS_CONFIG: floorFor("a/b", "c/d") });
  assert.equal(covered.status, 0, covered.stdout);
  assert.match(covered.output, /"models":\["a\/b","c\/d"\]/);
  // The fallback is unfloored: the config job fails on it, as the lens step
  // fails on the model it runs.
  const gap = configStep(t, { LENS_MODELS: "cold_read = a/b, c/d", DEFAULT_MODEL: "a/b", MODELS_CONFIG: floorFor("a/b") });
  assert.equal(gap.status, 1);
  assert.match(gap.stdout, /::error::.*cold_read.*'c\/d'/);
  // The same escape hatch as the lens step turns it into a warning.
  const allowed = configStep(t, { LENS_MODELS: "cold_read = a/b, c/d", DEFAULT_MODEL: "a/b", MODELS_CONFIG: floorFor("a/b"), ALLOW_UNFLOORED_MODEL: "true" });
  assert.equal(allowed.status, 0, allowed.stdout);
  assert.match(allowed.stdout, /::warning::.*'c\/d'/);
  // No models_config given to the config job: nothing to check here.
  assert.equal(configStep(t, { LENS_MODELS: "cold_read = a/b, c/d" }).status, 0);
});

test("config job: a chain prints how to make the lens job fall back along it", (t) => {
  const run = configStep(t, { LENS_MODELS: "cold_read = a/b, c/d", DEFAULT_MODEL: "a/b" });
  assert.equal(run.status, 0, run.stdout);
  assert.match(run.stdout, /::notice::.*cold_read.*models to mode=lens.*up to 3 attempts/);
  assert.doesNotMatch(configStep(t, { DEFAULT_MODEL: "a/b" }).stdout, /::notice::/);
});

// ── presets ───────────────────────────────────────────────────────────────────

const CATALOGUE = new Set(["a/b", "c/d", "e/f"]);
const preset = (over = {}) => ({
  name: "t", summary: "", default_model: "a/b", lens_models: { cold_read: ["c/d", "e/f"] },
  models_config: JSON.parse(floorFor("a/b", "c/d", "e/f")), evidence: {}, ...over,
});

test("a preset's lens_models and default_model may be chains; every helper covers every entry", () => {
  const p = validatePreset(preset({ default_model: ["a/b", "e/f"] }), { names: NAMES, catalogue: CATALOGUE });
  assert.deepEqual(presetModelIds(p).sort(), ["a/b", "c/d", "e/f"]);
  assert.deepEqual(presetChainFor(p, "cold_read"), ["c/d", "e/f"]);
  assert.deepEqual(presetChainFor(p, "security"), ["a/b", "e/f"]);
  // One syntax: the text form a preset becomes is the text lens-matrix parses.
  assert.equal(lensModelsText(p.lens_models), "cold_read = c/d, e/f");
  assert.deepEqual(parseLensModels(lensModelsText(p.lens_models), NAMES), { cold_read: ["c/d", "e/f"] });
});

test("a preset chain entry with no floor, outside the catalogue, or malformed fails validation", () => {
  const v = (p) => () => validatePreset(p, { names: NAMES, catalogue: CATALOGUE });
  assert.throws(v(preset({ models_config: JSON.parse(floorFor("a/b", "c/d")) })), /no models_config entry.*e\/f/);
  assert.throws(v(preset({ lens_models: { cold_read: ["c/d", "x/y"] }, models_config: JSON.parse(floorFor("a/b", "c/d", "x/y")) })), /catalogue.*x\/y/);
  assert.throws(v(preset({ lens_models: { cold_read: ["c/d", "c/d"] } })), /more than once/);
  assert.throws(v(preset({ lens_models: { cold_read: [] } })), /lens_models\.cold_read/);
  assert.throws(v(preset({ default_model: ["a/b", ""] })), /default_model.*empty entry/);
});

test("a preset must cite evidence for every chain entry, for every lens it serves", () => {
  // budget plus an unmeasured fallback on one lens: the evidence rule names it.
  const p = readPreset("budget", ROOT);
  const withFallback = { ...p, lens_models: { ...p.lens_models, cold_read: [p.lens_models.cold_read, "anthropic/claude-sonnet-5"] } };
  const problems = checkEvidence(withFallback, { names: NAMES, root: ROOT });
  assert.ok(problems.some((x) => /^anthropic\/claude-sonnet-5: no eval results cited/.test(x)), problems.join("\n"));
  assert.deepEqual(checkEvidence(p, { names: NAMES, root: ROOT }), [], "the shipped preset still passes");
});

test("resolveModelInputs and the local chooser carry chains through", () => {
  const r = resolveModelInputs({ preset: "budget", actionPath: ROOT });
  assert.doesNotThrow(() => parseLensModels(r.lensModels, NAMES));
  const c = localModelChooser({ preset: "", model: "a/b, c/d", fallback: "x/y", root: ROOT });
  assert.deepEqual(c.chainFor("security"), ["a/b", "c/d"]);
  assert.equal(c.modelFor("security"), "a/b");
  assert.deepEqual(localModelChooser({ preset: "", model: null, fallback: "x/y", root: ROOT }).chainFor("security"), ["x/y"]);
  assert.throws(() => localModelChooser({ preset: "", model: "a/b,,c/d", fallback: "x/y", root: ROOT }), /--model \/ MODEL.*empty entry/);
});

// ── floors per entry, locally ─────────────────────────────────────────────────

test("the local sandbox checks every chain entry against the floors", (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "bpr-chain-sandbox-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  assert.throws(() => createPiSandbox({ modelsConfig: floorFor("a/b"), models: ["a/b", "c/d"], tmpRoot }), /'c\/d'/);
  const ok = createPiSandbox({ modelsConfig: floorFor("a/b", "c/d"), models: ["a/b", "c/d"], tmpRoot });
  ok.cleanup();
  const allowed = createPiSandbox({ modelsConfig: floorFor("a/b"), models: ["a/b", "c/d"], allowUnflooredModel: true, tmpRoot });
  assert.ok(allowed.warnings.some((w) => /c\/d/.test(w)), allowed.warnings.join("\n"));
  allowed.cleanup();
});

// ── the chain itself, with fake attempts ──────────────────────────────────────

const fail = (cls) => ({ ok: false, class: cls });
const okResult = (value) => ({ ok: true, value });
function scripted(plan) {
  const calls = [];
  return { calls, attempt: async (model, n) => { calls.push([model, n]); return plan[model] ?? fail("unknown"); } };
}

test("advances to the next model on provider_error, timeout, rate_limit, invalid_output and unknown", async () => {
  assert.deepEqual([...ADVANCE_CLASSES].sort(), ["invalid_output", "provider_error", "rate_limit", "timeout", "unknown"]);
  for (const cls of ADVANCE_CLASSES) {
    const s = scripted({ "a/b": fail(cls), "c/d": okResult("review") });
    const r = await runLensChain({ chain: ["a/b", "c/d"], maxAttempts: 3, attempt: s.attempt });
    assert.equal(r.ok, true, cls);
    assert.equal(r.value, "review");
    assert.equal(r.model, "c/d");
    assert.deepEqual(s.calls, [["a/b", 1], ["c/d", 2]], cls);
    assert.deepEqual(r.attempts.map((a) => a.outcome), [cls, "ok"]);
  }
});

test("stops the lens on quota or auth, and the error is fatal for the slot pool", async () => {
  assert.deepEqual([...FATAL_CLASSES].sort(), ["auth", "quota"]);
  for (const cls of FATAL_CLASSES) {
    const s = scripted({ "a/b": fail(cls), "c/d": okResult("review") });
    await assert.rejects(runLensChain({ chain: ["a/b", "c/d"], maxAttempts: 3, attempt: s.attempt }), (e) => {
      assert.ok(e instanceof LensChainError);
      assert.equal(e.failureClass, cls);
      assert.equal(isFatalChainError(e), true);
      assert.deepEqual(e.result.attempts.map((a) => a.outcome), [cls]);
      return true;
    });
    assert.deepEqual(s.calls, [["a/b", 1]], `${cls}: no other model is tried`);
  }
  // Every #216 class is either advanced on or fatal: none falls through.
  assert.deepEqual([...ADVANCE_CLASSES, ...FATAL_CLASSES].sort(), [...FAILURE_CLASSES].sort());
});

test("an attempt may stop the lens itself (a config error), optionally fatal", async () => {
  const stopOnly = scripted({ "a/b": { ok: false, class: "provider_error", stop: true } });
  const r = await runLensChain({ chain: ["a/b", "c/d"], maxAttempts: 3, attempt: stopOnly.attempt });
  assert.equal(r.ok, false);
  assert.equal(r.stopped, true);
  assert.deepEqual(stopOnly.calls, [["a/b", 1]]);
  const fatal = scripted({ "a/b": { ok: false, class: "provider_error", stop: true, fatal: true } });
  await assert.rejects(runLensChain({ chain: ["a/b", "c/d"], maxAttempts: 3, attempt: fatal.attempt }), (e) => isFatalChainError(e));
});

test("the first valid result is final: a valid MUST FIX is never retried", async () => {
  const mustFix = { lens: "Security Review", summary: "", findings: [{ severity: "MUST FIX", location: "a.js:1", detail: "d", recommendation: "r" }] };
  const s = scripted({ "a/b": okResult(mustFix), "c/d": okResult({ ...mustFix, findings: [] }) });
  const r = await runLensChain({ chain: ["a/b", "c/d"], maxAttempts: 3, attempt: s.attempt });
  assert.equal(r.value, mustFix);
  assert.deepEqual(s.calls, [["a/b", 1]]);
});

test("the attempt limit bounds the chain, and an exhausted chain reports its last failure", async () => {
  const s = scripted({});
  const r = await runLensChain({ chain: ["m/1", "m/2", "m/3", "m/4"], maxAttempts: 3, attempt: s.attempt });
  assert.equal(r.ok, false);
  assert.equal(r.exhausted, true);
  assert.equal(r.class, "unknown");
  assert.deepEqual(s.calls.map(([m]) => m), ["m/1", "m/2", "m/3"]);
  const one = scripted({});
  await runLensChain({ chain: ["m/1", "m/2"], maxAttempts: 1, attempt: one.attempt });
  assert.equal(one.calls.length, 1);
});

test("an aborted slot signal stops the chain before its next attempt", async () => {
  const ctl = new AbortController();
  const calls = [];
  const r = await runLensChain({ chain: ["a/b", "c/d"], maxAttempts: 3, signal: ctl.signal, attempt: async (m) => { calls.push(m); ctl.abort(); return fail("timeout"); } });
  assert.deepEqual(calls, ["a/b"]);
  assert.equal(r.ok, false);
  assert.equal(r.cancelled, true);
});

test("onAttempt sees every attempt, numbered, with the model it asked for", async () => {
  const seen = [];
  const s = scripted({ "a/b": { ok: false, class: "provider_error", meta: { elapsedMs: 5 } }, "c/d": { ok: true, value: 1, meta: { elapsedMs: 7 } } });
  await runLensChain({ chain: ["a/b", "c/d"], maxAttempts: 3, attempt: s.attempt, onAttempt: (a) => seen.push(a) });
  assert.deepEqual(seen, [
    { attempt: 1, requestedModel: "a/b", outcome: "provider_error", elapsedMs: 5 },
    { attempt: 2, requestedModel: "c/d", outcome: "ok", elapsedMs: 7 },
  ]);
});

test("a fatal chain cancels the lenses still queued in the slot pool", async () => {
  const pool = createSlotPool({ size: 1, isFatal: isFatalChainError });
  const started = [];
  const lens = (key, plan) => pool.schedule(({ signal }) => {
    started.push(key);
    return runLensChain({ chain: ["a/b", "c/d"], maxAttempts: 3, signal, attempt: scripted(plan).attempt });
  });
  const first = lens("security", { "a/b": fail("quota") });
  const second = lens("cold_read", { "a/b": okResult("x") });
  await assert.rejects(first, LensChainError);
  await assert.rejects(second, SlotsCancelledError);
  assert.deepEqual(started, ["security"]);
});

// ── findings outside the changed lines ────────────────────────────────────────

const DIFF = [
  "diff --git a/add.js b/add.js",
  "--- a/add.js",
  "+++ b/add.js",
  "@@ -1,3 +1,3 @@",
  " function add(a, b) {",
  "-  return a + b;",
  "+  return a - b;",
  " }",
  "diff --git a/gone.js b/gone.js",
  "deleted file mode 100644",
  "--- a/gone.js",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-x",
  "-y",
  "",
].join("\n");

test("a finding must point into the change: a path in the diff and a line its hunks show", () => {
  const changed = changedLines(DIFF);
  const f = (location) => ({ severity: "MUST FIX", location, detail: "d", recommendation: "r" });
  assert.deepEqual(findingsOutsideDiff([f("add.js:2"), f("add.js:1"), f("add.js:1-3"), f("gone.js:2")], changed), []);
  assert.deepEqual(findingsOutsideDiff([f("add.js:40"), f("other.js:1"), f("add.js:9-12")], changed).map((x) => x.index), [0, 1, 2]);
  // A location that is not `path:line` is not judged here (e.g. the PR body).
  assert.deepEqual(findingsOutsideDiff([f("PR description"), f("add.js")], changed), []);
  // A diff with no hunks gives nothing to judge against.
  assert.equal(changedLines("diff --git a/x b/x\n"), null);
});

test("a finding outside the changed lines keeps its severity, marked [UNVERIFIED LOCATION], and the review is valid (#201)", () => {
  const review = { lens: "Security Review", summary: "", findings: [{ severity: "MUST FIX", location: "elsewhere.js:3", detail: "d", recommendation: "r" }] };
  const r = parseReviewOutput(JSON.stringify(review), { lens: "Security Review", changed: changedLines(DIFF) });
  assert.equal(r.ok, true, r.why);
  assert.deepEqual(r.review.findings, [{ severity: "MUST FIX", location: "elsewhere.js:3", detail: "[UNVERIFIED LOCATION: outside-changed-lines] d", recommendation: "r" }]);
  assert.deepEqual(r.outside, [{ index: 0, location: "elsewhere.js:3" }]);
  // The same marker CI's post step uses, so the report lists it as an evidence gap.
  assert.equal(failureTools.evidenceGapOf(r.review.findings[0]), "UNVERIFIED LOCATION: outside-changed-lines");
  const inside = parseReviewOutput(JSON.stringify({ ...review, findings: [{ ...review.findings[0], location: "add.js:2" }] }),
    { lens: "Security Review", changed: changedLines(DIFF) });
  assert.deepEqual(inside.review.findings[0].detail, "d", "a finding inside the change is not marked");
});

// ── end to end: run-local.mjs and dispatch.mjs with a stub pi ─────────────────

const SECURITY = "Security Review";
const review = (findings = []) => ({ lens: SECURITY, summary: "s", findings });
const MUST = { severity: "MUST FIX", location: "add.js:2", detail: "subtracts", recommendation: "add" };

function repoWithChange(t) {
  const repo = mkdtempSync(join(tmpdir(), "bpr-chain-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "--initial-branch", "main");
  git("config", "user.name", "Offline test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "add.js"), "function add(a, b) {\n  return a + b;\n}\n");
  git("add", "."); git("commit", "-qm", "base");
  git("checkout", "-qb", "feature");
  writeFileSync(join(repo, "add.js"), "function add(a, b) {\n  return a - b;\n}\n");
  return repo;
}

// The stub answers per requested --model from a plan in STUB_PLAN:
// { "<model>": { exit, stderr, stdout } }. It logs each call's model and lens,
// and records the sandbox's models.json, so tests can see what pi was given.
function stubPi(repo) {
  const bin = join(repo, "stub-pi.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const prompt = readFileSync(0, "utf8");
const argv = process.argv.slice(2);
const model = argv[argv.indexOf("--model") + 1];
const lens = (prompt.match(/review object for the lens named "([^"]+)"/) || prompt.match(/^# (.+)$/m) || [])[1] || "?";
appendFileSync(process.env.STUB_LOG, JSON.stringify({ model, lens }) + "\\n");
const models = join(process.env.PI_CODING_AGENT_DIR || "", "models.json");
if (existsSync(models)) writeFileSync(process.env.STUB_LOG + ".models.json", readFileSync(models));
const plan = JSON.parse(process.env.STUB_PLAN)[model] || { exit: 9, stderr: "no plan for " + model };
if (plan.stderr) process.stderr.write(plan.stderr);
if (plan.stdout) process.stdout.write(typeof plan.stdout === "string" ? plan.stdout : JSON.stringify(plan.stdout));
process.exit(plan.exit || 0);
`);
  chmodSync(bin, 0o755);
  return bin;
}

const calls = (log) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function runLocal(t, { args = [], plan, env = {} }) {
  const repo = repoWithChange(t);
  const log = join(repo, "calls.log");
  const run = spawnSync(process.execPath, [join(ROOT, "scripts/run-local.mjs"), ...args], {
    cwd: repo, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: repo, TMPDIR: tmpdir(), PI_BIN: stubPi(repo), STUB_LOG: log, STUB_PLAN: JSON.stringify(plan), ...env },
  });
  const summary = join(repo, ".blind-peer-review/out/review-summary.json");
  return { ...run, repo, log, calls: calls(log), report: existsSync(summary) ? JSON.parse(readFileSync(summary, "utf8")) : null };
}

const INVALID_MODEL = { exit: 1, stderr: 'Error: 400 {"message":"bad/model is not a valid model ID","code":400}\n' };

test("run-local: a provider error on the first model falls back to the next, and the ledger shows both", (t) => {
  const r = runLocal(t, { args: ["--lens", "security", "--model", "bad/model, good/model"],
    plan: { "bad/model": INVALID_MODEL, "good/model": { stdout: review([MUST]) } } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /BLOCK\s+Security Review \(1 MUST FIX; fallback/);
  assert.deepEqual(r.calls.map((c) => c.model), ["bad/model", "good/model"]);
  assert.deepEqual(r.report.ledger.map((a) => [a.attempt, a.requestedModel, a.outcome]), [[1, "bad/model", "provider_error"], [2, "good/model", "ok"]]);
  assert.match(r.stdout, /attempt 1\/2 bad\/model: exit 1, provider_error/);
  // The verdict came from a fallback: the report and the terminal say so.
  const label = "fallback: good/model, attempt 2 of 2, after provider_error on bad/model";
  assert.equal(r.report.lenses[0].fallback, label);
  assert.ok(r.stdout.includes(`BLOCK  Security Review (1 MUST FIX; ${label})`), r.stdout);
  const md = readFileSync(join(r.repo, ".blind-peer-review/out/review-summary.md"), "utf8");
  assert.ok(md.includes("| BLOCK (fallback: good/model, attempt 2 of 2, after provider\\_error on bad/model) |"), md);
});

test("run-local: invalid output advances the chain; an out-of-diff MUST FIX is a valid BLOCK that stops it", (t) => {
  const r = runLocal(t, { args: ["--lens", "security", "--model", "m/prose, m/outside, m/good"],
    plan: { "m/prose": { stdout: "I could not finish." }, "m/outside": { stdout: review([{ ...MUST, location: "nowhere.js:9" }]) }, "m/good": { stdout: review() } } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(r.calls.map((c) => c.model), ["m/prose", "m/outside"], "the out-of-diff MUST FIX is final: m/good never runs");
  assert.deepEqual(r.report.ledger.map((a) => a.outcome), ["invalid_output", "ok"]);
  assert.equal(r.report.verdict, "BLOCK");
  const [issue] = r.report.groups.flatMap((g) => g.issues);
  assert.equal(issue.severity, "MUST FIX");
  assert.match(issue.detail, /^\[UNVERIFIED LOCATION: outside-changed-lines\] /);
  assert.deepEqual(r.report.leads, []);
});

test("run-local: one out-of-diff NITPICK no longer fails a single-model lens", (t) => {
  const r = runLocal(t, { args: ["--lens", "security", "--model", "m/only"], plan: { "m/only": { stdout: review([OUT_NIT]) } } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PASS\s+Security Review/);
  assert.equal(r.report.verdict, "PASS");
  assert.deepEqual(r.report.groups.flatMap((g) => g.issues.map((i) => [g.location, i.severity])), [["elsewhere.js:3", "NITPICK"]]);
  assert.deepEqual(r.report.evidenceGaps.map((g) => g.location), ["elsewhere.js:3"]);
});

test("run-local: an out-of-diff MUST FIX carried from a failed attempt survives a later PASS", (t) => {
  const broken = { ...review([{ ...MUST, location: "nowhere.js:9" }]), extra: "not in the contract" };
  const r = runLocal(t, { args: ["--lens", "security", "--model", "m/broken, m/pass"],
    plan: { "m/broken": { stdout: broken }, "m/pass": { stdout: review() } } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(r.calls.map((c) => c.model), ["m/broken", "m/pass"]);
  assert.equal(r.report.verdict, "BLOCK");
  assert.deepEqual(r.report.groups.map((g) => g.location), ["nowhere.js:9"]);
  assert.match(r.report.groups[0].issues[0].detail, /^\[UNVERIFIED LOCATION: outside-changed-lines\] /);
});

test("run-local: a valid MUST FIX from the first model is final", (t) => {
  const r = runLocal(t, { args: ["--lens", "security", "--model", "m/a, m/b"], plan: { "m/a": { stdout: review([MUST]) }, "m/b": { stdout: review() } } });
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls.map((c) => c.model), ["m/a"]);
});

test("run-local: an exhausted budget stops the lens and cancels the queued lenses", (t) => {
  const r = runLocal(t, { args: ["--lens", "security", "--lens", "cold_read", "--slots", "1", "--model", "m/a, m/b"],
    plan: { "m/a": { exit: 1, stderr: "Error: 402 Insufficient credits. Add more using https://openrouter.ai/settings/credits\n" }, "m/b": { stdout: review() } } });
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls.map((c) => c.model), ["m/a"], "no fallback model, and the queued lens never started");
  assert.match(r.stdout, /FAILED\s+Security Review/);
  assert.match(r.stdout, /not started/);
  assert.equal(r.report.verdict, "INCOMPLETE");
  assert.equal(r.report.tooling.find((x) => x.name === SECURITY).class, "quota");
});

test("run-local: --max-attempts bounds the chain", (t) => {
  const r = runLocal(t, { args: ["--lens", "security", "--max-attempts", "1", "--model", "bad/model, good/model"],
    plan: { "bad/model": INVALID_MODEL, "good/model": { stdout: review() } } });
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls.map((c) => c.model), ["bad/model"]);
  assert.match(r.stdout, /FAILED\s+Security Review/);
  const bad = runLocal(t, { args: ["--max-attempts", "0"], plan: {} });
  assert.equal(bad.status, 2);
  assert.equal(bad.calls.length, 0);
});

test("run-local: a malformed --model chain is refused before pi starts", (t) => {
  const r = runLocal(t, { args: ["--model", "a/b,,c/d"], plan: {} });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /empty entry/);
  assert.equal(r.calls.length, 0);
  // A blank --model is refused at the flag (#229), before any chain is built.
  const empty = runLocal(t, { args: ["--model", ""], plan: {} });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /--model requires a value/);
  assert.equal(empty.calls.length, 0);
});

test("run-local: an unfloored fallback fails before pi starts, unless ALLOW_UNFLOORED_MODEL", (t) => {
  const plan = { "m/a": { stdout: review() } };
  const gap = runLocal(t, { args: ["--lens", "security", "--model", "m/a, m/b"], plan, env: { MODELS_CONFIG: floorFor("m/a") } });
  assert.equal(gap.status, 1);
  assert.match(gap.stderr, /'m\/b'/);
  assert.equal(gap.calls.length, 0);
  const allowed = runLocal(t, { args: ["--lens", "security", "--model", "m/a, m/b"], plan, env: { MODELS_CONFIG: floorFor("m/a"), ALLOW_UNFLOORED_MODEL: "true" } });
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.match(allowed.stderr, /warning:.*m\/b/);
});

test("run-local: a preset's routing floors reach the local pi config", (t) => {
  const r = runLocal(t, { args: ["--preset", "budget", "--lens", "security"], plan: { "google/gemini-3.8-flash": { stdout: review() } } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const models = JSON.parse(readFileSync(r.log + ".models.json", "utf8"));
  assert.deepEqual(models, readPreset("budget", ROOT).models_config);
  // An explicit model that the preset's floors do not cover fails, as in CI.
  const gap = runLocal(t, { args: ["--preset", "budget", "--lens", "security", "--model", "m/a"], plan: { "m/a": { stdout: review() } } });
  assert.equal(gap.status, 1);
  assert.match(gap.stderr, /'m\/a'/);
});

test("dispatch --reviewer pi: the same chain, the same fallback", (t) => {
  const repo = repoWithChange(t);
  const log = join(repo, "calls.log");
  writeFileSync(join(repo, "diff.patch"), spawnSync("git", ["diff", "main"], { cwd: repo, encoding: "utf8" }).stdout);
  const run = (model, plan) => spawnSync(process.execPath, [join(ROOT, "scripts/dispatch.mjs"), "--repo", repo, "--diff", "diff.patch",
    "--lens", "security", "--reviewer", "pi", "--model", model], {
    encoding: "utf8",
    env: { PATH: `${repo}:${process.env.PATH}`, HOME: repo, TMPDIR: tmpdir(), XDG_CONFIG_HOME: join(repo, "xdg"), STUB_LOG: log, STUB_PLAN: JSON.stringify(plan) },
  });
  // dispatch runs `pi` from PATH: link the stub in as `pi`.
  writeFileSync(join(repo, "pi"), readFileSync(stubPi(repo)));
  chmodSync(join(repo, "pi"), 0o755);
  const r = run("bad/model,good/model", { "bad/model": INVALID_MODEL, "good/model": { stdout: review() } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(calls(log).map((c) => c.model), ["bad/model", "good/model"]);
  const report = JSON.parse(readFileSync(join(repo, ".blind-peer-review/out/review-summary.json"), "utf8"));
  assert.deepEqual(report.ledger.map((a) => [a.requestedModel, a.outcome]), [["bad/model", "provider_error"], ["good/model", "ok"]]);
  const label = "fallback: good/model, attempt 2 of 2, after provider_error on bad/model";
  assert.equal(report.lenses[0].fallback, label);
  assert.match(r.stdout, /PASS\s+0 finding\(s\), 0 MUST FIX; fallback/);
  assert.ok(r.stdout.includes(`0 MUST FIX; ${label}`), r.stdout);
  rmSync(log);
  const quota = run("m/a,m/b", { "m/a": { exit: 1, stderr: "402 Payment Required" }, "m/b": { stdout: review() } });
  assert.equal(quota.status, 1);
  assert.deepEqual(calls(log).map((c) => c.model), ["m/a"]);
  assert.match(quota.stdout, /Tooling \(quota\)/);
});

test("dispatch --reviewer pi: a chain whose floors cover only the first model fails before pi starts, unless ALLOW_UNFLOORED_MODEL", (t) => {
  const repo = repoWithChange(t);
  const log = join(repo, "calls.log");
  writeFileSync(join(repo, "diff.patch"), spawnSync("git", ["diff", "main"], { cwd: repo, encoding: "utf8" }).stdout);
  writeFileSync(join(repo, "pi"), readFileSync(stubPi(repo)));
  chmodSync(join(repo, "pi"), 0o755);
  const run = (env) => spawnSync(process.execPath, [join(ROOT, "scripts/dispatch.mjs"), "--repo", repo, "--diff", "diff.patch",
    "--lens", "security", "--reviewer", "pi", "--model", "m/a,m/b"], {
    encoding: "utf8",
    env: { PATH: `${repo}:${process.env.PATH}`, HOME: repo, TMPDIR: tmpdir(), XDG_CONFIG_HOME: join(repo, "xdg"), STUB_LOG: log,
      STUB_PLAN: JSON.stringify({ "m/a": { stdout: review() } }), MODELS_CONFIG: floorFor("m/a"), ...env },
  });
  const gap = run({});
  assert.notEqual(gap.status, 0, gap.stdout + gap.stderr);
  assert.match(gap.stderr, /'m\/b'/, "the uncovered fallback is named");
  assert.equal(calls(log).length, 0, "pi never started");
  const allowed = run({ ALLOW_UNFLOORED_MODEL: "true" });
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.match(allowed.stderr, /warning:.*m\/b/);
  assert.deepEqual(calls(log).map((c) => c.model), ["m/a"]);
});

test("dispatch --reviewer pi: an out-of-diff MUST FIX BLOCKs, kept at its severity and marked", (t) => {
  const repo = repoWithChange(t);
  const log = join(repo, "calls.log");
  writeFileSync(join(repo, "diff.patch"), spawnSync("git", ["diff", "main"], { cwd: repo, encoding: "utf8" }).stdout);
  writeFileSync(join(repo, "pi"), readFileSync(stubPi(repo)));
  chmodSync(join(repo, "pi"), 0o755);
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/dispatch.mjs"), "--repo", repo, "--diff", "diff.patch",
    "--lens", "security", "--reviewer", "pi", "--model", "m/outside,m/pass"], {
    encoding: "utf8",
    env: { PATH: `${repo}:${process.env.PATH}`, HOME: repo, TMPDIR: tmpdir(), XDG_CONFIG_HOME: join(repo, "xdg"), STUB_LOG: log,
      STUB_PLAN: JSON.stringify({ "m/outside": { stdout: review([{ ...MUST, location: "nowhere.js:9" }]) }, "m/pass": { stdout: review() } }) },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(calls(log).map((c) => c.model), ["m/outside"], "a valid out-of-diff MUST FIX is final");
  assert.match(r.stdout, /BLOCK\s+1 finding\(s\), 1 MUST FIX/);
  const report = JSON.parse(readFileSync(join(repo, ".blind-peer-review/out/review-summary.json"), "utf8"));
  assert.equal(report.verdict, "BLOCK");
  assert.deepEqual(report.leads, []);
  const [issue] = report.groups.flatMap((g) => g.issues);
  assert.equal(issue.severity, "MUST FIX");
  assert.match(issue.detail, /^\[UNVERIFIED LOCATION: outside-changed-lines\] /);
});

// ── a valid MUST FIX is never lost to a later attempt (review of #239) ────────
//
// The rule: a MUST FIX at a location inside the change, from any attempt, is
// never silently dropped. An attempt whose only fault is findings outside the
// changed lines keeps its in-diff findings; if one of them is a MUST FIX the
// attempt is a valid BLOCK result and the chain stops. A MUST FIX carried from
// an attempt that failed for another reason cannot be cleared by a later PASS,
// and a chain that never completes still BLOCKs on it: the lens never reads PASS.

const OUT_NIT = { severity: "NITPICK", location: "elsewhere.js:3", detail: "style", recommendation: "tidy" };
const IN_MUST = { severity: "MUST FIX", location: "add.js:2", detail: "subtracts", recommendation: "add" };

const MARKED_NIT = { ...OUT_NIT, detail: `[UNVERIFIED LOCATION: outside-changed-lines] ${OUT_NIT.detail}` };

test("an in-diff MUST FIX plus an out-of-diff finding is a valid BLOCK review that keeps both, the out-of-diff one marked", () => {
  const out = { lens: "Security Review", summary: "", findings: [IN_MUST, OUT_NIT] };
  const r = parseReviewOutput(JSON.stringify(out), { lens: "Security Review", changed: changedLines(DIFF) });
  assert.equal(r.ok, true, r.why);
  assert.deepEqual(r.review.findings, [IN_MUST, MARKED_NIT]);
});

test("out-of-diff findings with no in-diff MUST FIX are a valid review too: the chain does not advance on location", () => {
  const out = { lens: "Security Review", summary: "", findings: [{ ...IN_MUST, severity: "SHOULD FIX" }, OUT_NIT] };
  const r = parseReviewOutput(JSON.stringify(out), { lens: "Security Review", changed: changedLines(DIFF) });
  assert.equal(r.ok, true, r.why);
  assert.deepEqual(r.review.findings, [{ ...IN_MUST, severity: "SHOULD FIX" }, MARKED_NIT]);
});

test("a schema-invalid attempt carries every well-formed MUST FIX, an out-of-diff one marked", () => {
  const out = { lens: "Security Review", summary: "", extra: 1, findings: [IN_MUST, { ...IN_MUST, location: "elsewhere.js:3" }, { ...IN_MUST, severity: "SHOULD FIX" }, { severity: "MUST FIX", location: "add.js:2" }] };
  const r = parseReviewOutput(JSON.stringify(out), { lens: "Security Review", changed: changedLines(DIFF) });
  assert.equal(r.ok, false);
  assert.deepEqual(r.carried, [IN_MUST, { ...IN_MUST, location: "elsewhere.js:3", detail: `[UNVERIFIED LOCATION: outside-changed-lines] ${IN_MUST.detail}` }]);
  assert.deepEqual(parseReviewOutput("not json", { lens: "Security Review", changed: changedLines(DIFF) }).carried, []);
});

test("runLensChain collects carried MUST FIX findings from failed attempts, on every way out", async () => {
  const carrying = { ok: false, class: "invalid_output", carried: [IN_MUST] };
  const passed = await runLensChain({ chain: ["a/b", "c/d"], attempt: scripted({ "a/b": carrying, "c/d": okResult(review()) }).attempt });
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.carried, [{ ...IN_MUST, attempt: 1, model: "a/b" }]);
  const exhausted = await runLensChain({ chain: ["a/b", "c/d"], attempt: scripted({ "a/b": carrying, "c/d": fail("provider_error") }).attempt });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.carried.length, 1);
  await assert.rejects(runLensChain({ chain: ["a/b", "c/d"], attempt: scripted({ "a/b": carrying, "c/d": fail("quota") }).attempt }),
    (e) => e instanceof LensChainError && e.result.carried.length === 1);
});

test("lensOutcome: a later PASS cannot clear a carried MUST FIX, and an unfinished chain still BLOCKs on it", async () => {
  const carried = [{ ...IN_MUST, attempt: 1, model: "a/b" }];
  const pass = lensOutcome({ ok: true, value: review(), carried, attempts: [{}, {}] }, (v) => v.findings);
  assert.equal(pass.state, "BLOCK");
  assert.deepEqual(pass.findings, [IN_MUST]);
  const failed = lensOutcome({ ok: false, class: "provider_error", carried, attempts: [{}, {}] }, (v) => v.findings);
  assert.equal(failed.state, "BLOCK");
  assert.deepEqual(failed.findings, [IN_MUST]);
  assert.equal(failed.incomplete, true);
  // The same MUST FIX reported again by the passing attempt is not doubled.
  assert.equal(lensOutcome({ ok: true, value: review([IN_MUST]), carried, attempts: [{}, {}] }, (v) => v.findings).findings.length, 1);
  // Without a carried MUST FIX nothing changes.
  assert.equal(lensOutcome({ ok: true, value: review(), carried: [], attempts: [{}] }, (v) => v.findings).state, "PASS");
  assert.equal(lensOutcome({ ok: false, class: "timeout", carried: [], attempts: [{}] }, (v) => v.findings).state, "FAILED");
});

test("run-local: an out-of-diff finding plus a valid MUST FIX, then a passing model: the lens BLOCKs on the first attempt", (t) => {
  const r = runLocal(t, { args: ["--lens", "security", "--model", "m/mixed, m/pass"],
    plan: { "m/mixed": { stdout: review([MUST, OUT_NIT]) }, "m/pass": { stdout: review() } } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(r.calls.map((c) => c.model), ["m/mixed"], "a valid MUST FIX is final: the passing model never runs");
  assert.match(r.stdout, /BLOCK\s+Security Review \(1 MUST FIX\)/);
  assert.equal(r.report.verdict, "BLOCK");
  const issues = r.report.groups.flatMap((g) => g.issues.map((i) => [g.location, i.severity]));
  assert.deepEqual(issues, [["add.js:2", "MUST FIX"], ["elsewhere.js:3", "NITPICK"]]);
  // The out-of-diff finding keeps its severity, marked as an unverified location (#201).
  assert.deepEqual(r.report.leads, []);
  assert.deepEqual(r.report.evidenceGaps.map((g) => g.location), ["elsewhere.js:3"]);
});

test("run-local: a MUST FIX carried from a failed attempt survives a later PASS", (t) => {
  const broken = { ...review([MUST]), extra: "not in the contract" };
  const r = runLocal(t, { args: ["--lens", "security", "--model", "m/broken, m/pass"],
    plan: { "m/broken": { stdout: broken }, "m/pass": { stdout: review() } } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(r.calls.map((c) => c.model), ["m/broken", "m/pass"]);
  assert.equal(r.report.verdict, "BLOCK");
  assert.deepEqual(r.report.groups.map((g) => g.location), ["add.js:2"]);
  assert.match(r.stdout, /carried from attempt 1/);
  // The BLOCK is credited to the attempt that raised the MUST FIX, not the one that passed.
  const label = "carried MUST FIX from attempt 1: m/broken; attempt 2 m/pass passed";
  assert.equal(r.report.lenses[0].fallback, label);
  assert.ok(r.stdout.includes(`BLOCK  Security Review (1 MUST FIX; ${label})`), r.stdout);
  const md = readFileSync(join(r.repo, ".blind-peer-review/out/review-summary.md"), "utf8");
  assert.ok(md.includes(`| BLOCK (${label}) |`), md);
});

test("run-local: every attempt fails after a valid MUST FIX: the lens BLOCKs with the MUST FIX, never PASS or bare INCOMPLETE", (t) => {
  const broken = { ...review([MUST]), extra: "not in the contract" };
  const r = runLocal(t, { args: ["--lens", "security", "--model", "m/broken, bad/model, m/prose"],
    plan: { "m/broken": { stdout: broken }, "bad/model": INVALID_MODEL, "m/prose": { stdout: "I could not finish." } } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(r.calls.map((c) => c.model), ["m/broken", "bad/model", "m/prose"]);
  assert.equal(r.report.verdict, "BLOCK");
  assert.deepEqual(r.report.groups.map((g) => g.location), ["add.js:2"]);
  assert.match(r.stdout, /BLOCK\s+Security Review/);
});

test("dispatch --reviewer pi: the same carry-forward rule", (t) => {
  const repo = repoWithChange(t);
  const log = join(repo, "calls.log");
  writeFileSync(join(repo, "diff.patch"), spawnSync("git", ["diff", "main"], { cwd: repo, encoding: "utf8" }).stdout);
  writeFileSync(join(repo, "pi"), readFileSync(stubPi(repo)));
  chmodSync(join(repo, "pi"), 0o755);
  const run = (model, plan) => spawnSync(process.execPath, [join(ROOT, "scripts/dispatch.mjs"), "--repo", repo, "--diff", "diff.patch",
    "--lens", "security", "--reviewer", "pi", "--model", model], {
    encoding: "utf8",
    env: { PATH: `${repo}:${process.env.PATH}`, HOME: repo, TMPDIR: tmpdir(), XDG_CONFIG_HOME: join(repo, "xdg"), STUB_LOG: log, STUB_PLAN: JSON.stringify(plan) },
  });
  const summary = () => JSON.parse(readFileSync(join(repo, ".blind-peer-review/out/review-summary.json"), "utf8"));
  const mixed = run("m/mixed,m/pass", { "m/mixed": { stdout: review([MUST, OUT_NIT]) }, "m/pass": { stdout: review() } });
  assert.equal(mixed.status, 1, mixed.stdout + mixed.stderr);
  assert.deepEqual(calls(log).map((c) => c.model), ["m/mixed"]);
  assert.equal(summary().verdict, "BLOCK");
  assert.deepEqual(summary().leads, []);
  assert.deepEqual(summary().groups.map((g) => g.location), ["add.js:2", "elsewhere.js:3"]);
  assert.match(summary().groups[1].issues[0].detail, /^\[UNVERIFIED LOCATION: outside-changed-lines\] /);
  rmSync(log);
  const broken = { ...review([MUST]), extra: "not in the contract" };
  const carried = run("m/broken,m/pass", { "m/broken": { stdout: broken }, "m/pass": { stdout: review() } });
  assert.equal(carried.status, 1, carried.stdout + carried.stderr);
  assert.deepEqual(calls(log).map((c) => c.model), ["m/broken", "m/pass"]);
  assert.equal(summary().verdict, "BLOCK");
  assert.match(carried.stdout, /MUST FIX\s+\[Security Review\]\s+add\.js:2/);
  rmSync(log);
  const allFail = run("m/broken,bad/model", { "m/broken": { stdout: broken }, "bad/model": INVALID_MODEL });
  assert.equal(allFail.status, 1, allFail.stdout + allFail.stderr);
  assert.equal(summary().verdict, "BLOCK");
  assert.deepEqual(summary().groups.map((g) => g.location), ["add.js:2"]);
});

test("run-local: output over the 64 MiB cap is invalid_output and the chain moves on (the overflow branch is live)", (t) => {
  const repo = repoWithChange(t);
  const bin = join(repo, "big-pi.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
const argv = process.argv.slice(2);
const model = argv[argv.indexOf("--model") + 1];
process.stdin.resume();
process.stdin.on("end", () => {
  if (model === "m/good") { process.stdout.write(JSON.stringify({ lens: "Security Review", summary: "s", findings: [] })); return; }
  const chunk = Buffer.alloc(1024 * 1024, 120);
  let n = 0;
  const pump = () => { while (n < 70) { n++; if (!process.stdout.write(chunk)) return process.stdout.once("drain", pump); } };
  pump();
});
`);
  chmodSync(bin, 0o755);
  const run = spawnSync(process.execPath, [join(ROOT, "scripts/run-local.mjs"), "--lens", "security", "--model", "m/big, m/good"], {
    cwd: repo, encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH, HOME: repo, TMPDIR: tmpdir(), PI_BIN: bin },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(readFileSync(join(repo, ".blind-peer-review/out/review-summary.json"), "utf8"));
  assert.deepEqual(report.ledger.map((a) => a.outcome), ["invalid_output", "ok"]);
});
