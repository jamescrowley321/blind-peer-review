#!/usr/bin/env node
// Blind Peer Review — local mode (Node, no shell).
//
// Runs the review personas against your working branch BEFORE you push, using
// the pi CLI. Each lens reads the branch diff and writes its findings to
// .blind-peer-review/out/<lens>.json. A repo can override any persona by committing
// .blind-peer-review/lenses/<lens>.md (trusted local tuning). Language-agnostic.
//
// Usage:
//   node scripts/run-local.mjs                     # branch + working edits vs default branch
//   node scripts/run-local.mjs --base main
//   node scripts/run-local.mjs --lens security --lens red_team   # repeatable
//   PI_BIN=pi MODEL=z-ai/glm-5.2 node scripts/run-local.mjs
//   node scripts/run-local.mjs --slots 1           # at most 1 model call at a time
//   node scripts/run-local.mjs --private-diagnostics   # raw reviewer output to this terminal only
//   node scripts/run-local.mjs --preset budget      # or BPR_PRESET=budget; per-lens models from presets/
//
// Lenses run in parallel through one pool of model-call slots: at most N pi
// processes at once, N from --slots, else BPR_SLOTS, else 3. The pool size is
// printed first. The transcript still reads lens by lens, in lens order.
//
// Requires: git, the `pi` CLI on PATH, and a provider key in OPENROUTER_API_KEY.
// Adjust the pi argv below for your pi version if needed.
//
// pi runs against a private, temporary config, never your ~/.pi/agent: its
// built-in retries and auto-compaction are off, and the key is read from the
// environment only. Routing floors come from MODELS_CONFIG (the same JSON and
// allowlist as the action's `models_config` input); ALLOW_UNFLOORED_MODEL=true
// is the same escape hatch as `allow_unfloored_model`.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import outputTools from "./safe-output.cjs";
const { writeOutput } = outputTools;

import reportTools from "./findings-report.cjs";
import { chooseLenses } from "./dispatch.mjs";
import { parseReviewOutput } from "./review-output.mjs";
const { writeLocalReport } = reportTools;

import { scopeDiff } from "./scope-diff.mjs";
import { createPiSandbox, sandboxOptionsFromEnv } from "./pi-sandbox.mjs";
import { createSlotPool, resolveSlots, SlotsCancelledError } from "./model-slots.mjs";
import failureTools from "./reviewer-failure.cjs";
const { classifyFailure, combinedVerdict, salvageLeads } = failureTools;
import { localModelChooser } from "./presets.mjs";
import ledgerTools from "./attempt-ledger.cjs";
const { createLedger, ledgerLines, readPiSessionDir, usageFromPiSession } = ledgerTools;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LENS_DIR = join(ROOT, "lenses");
const CONTRACT = join(ROOT, "contracts", "shared_review_contract.md");
let OUT;              // ephemeral: diff + per-lens findings
let OVERRIDE_DIR;  // committed: per-repo persona overrides

// The lens registry is the shared, harness-neutral manifest — one source of truth.
// Default selection follows manifest flags; --lens explicitly replaces it.
let manifest;
try {
  manifest = JSON.parse(readFileSync(join(LENS_DIR, "manifest.json"), "utf8"));
} catch (e) {
  console.error(`error: could not read the lens registry at ${join(LENS_DIR, "manifest.json")} — ${e.message}`);
  process.exit(1);
}
let contractText;
try {
  contractText = readFileSync(CONTRACT, "utf8");
} catch (e) {
  // Without the contract a lens has no trust boundary and no output envelope.
  // Reviewing anyway would produce unparseable findings from an unguarded lens,
  // so stop rather than degrade quietly.
  console.error(`error: could not read the review contract at ${CONTRACT} — ${e.message}`);
  process.exit(1);
}
const NAMES = Object.fromEntries(manifest.lenses.map((l) => [l.key, l.name]));

function printHelp() {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n")
    .filter((l) => l.startsWith("//")).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
}

let base = null;

let lensOverride = null;
let PI_BIN = process.env.PI_BIN || "pi";
let PROVIDER = process.env.PROVIDER || "openrouter";
let MODEL = process.env.MODEL || "z-ai/glm-5.2";
let modelExplicit = Boolean(process.env.MODEL);
let PRESET = process.env.BPR_PRESET || "";
let THINKING = process.env.THINKING || "medium";
let slotsFlag = null;
// Raw reviewer output is printed to this terminal only, never into a report.
let privateDiagnostics = false;
const diagnose = (name, text) => { if (privateDiagnostics && text) console.error(`[private diagnostics: ${name}]\n${text}`); };

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--base") {
    base = argv[++i];
    // Not shell injection — the diff goes through execFileSync with an argument
    // array, so there is no shell to inject into. This stops a ref that begins
    // with "-" from being read by git as an option instead of a revision.
    if (base === undefined) { console.error("error: --base requires a value"); process.exit(1); }
    if (!/^[A-Za-z0-9_./~^-]+$/.test(base) || base.startsWith("-")) {
      console.error(`error: '${base}' is not a valid git ref for --base`);
      process.exit(1);
    }
  }
  // Repeatable, not comma-separated: --lens security --lens red_team
  else if (a === "--lens") {
    const v = argv[++i];
    if (!v) { console.error("error: --lens requires a value"); process.exit(1); }
    (lensOverride ??= []).push(v.trim());
  }
  else if (a === "--model") { MODEL = argv[++i]; modelExplicit = true; }
  else if (a === "--preset") PRESET = argv[++i] ?? "";
  else if (a === "--provider") PROVIDER = argv[++i];
  else if (a === "--slots") {
    slotsFlag = argv[++i];
    if (slotsFlag === undefined) { console.error("error: --slots requires a value"); process.exit(2); }
  }
  else if (a === "--private-diagnostics") privateDiagnostics = true;
  else if (a === "-h" || a === "--help") { printHelp(); process.exit(0); }
  else { console.error(`Unknown arg: ${a}`); process.exit(2); }
}

let slots;
try { slots = resolveSlots({ flag: slotsFlag, env: process.env }); }
catch (e) { console.error(`error: ${e.message}`); process.exit(2); }
console.log(`Model-call slots: ${slots.slots} (${slots.source})`);

// A preset picks each lens's model; an explicit --model / MODEL overrides it.
let models;
try { models = localModelChooser({ preset: PRESET, model: modelExplicit ? MODEL : null, fallback: MODEL, root: ROOT }); }
catch (e) { console.error(`error: ${e.message}`); process.exit(2); }
if (models.preset) {
  console.error(`preset '${models.preset.name}': per-lens models from presets/${models.preset.name}.json. ` +
    "Its routing floors (models_config) are not written to your ~/.pi/agent/models.json; " +
    "locally the request is routed by that file and your account settings.");
}

let lenses;
try { lenses = chooseLenses(manifest, lensOverride?.join(",") ?? null); }
catch (e) { console.error(`error: ${e.message}`); process.exit(2); }

let diff, repo, patch;
try {
  const scoped = scopeDiff({ base });
  diff = scoped.diff;
  base = scoped.base;
  repo = scoped.root;
  patch = scoped.outputPath;
  OUT = dirname(patch);
  OVERRIDE_DIR = join(repo, ".blind-peer-review/lenses");
  writeOutput(patch, diff);
  for (const warning of scoped.warnings) console.error(`warning: ${warning}`);
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
if (!diff.trim()) { console.log(`No changes vs ${base} — nothing to review.`); process.exit(0); }
console.log(`Diff: ${diff.split("\n").length} lines vs ${base}`);

// pi runs in the background now, several at once. A signal to this process
// alone must not leave them running against a deleted sandbox, so pass it on.
// Registered BEFORE the sandbox's handler, so it runs (and, being `once`, is
// removed) first: the sandbox's handler re-raises the signal, and a listener
// still attached at that moment would swallow it.
const live = new Set();
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const forward = (sig) => { for (const child of live) child.kill(sig); };
for (const sig of SIGNALS) process.once(sig, forward);

const attempts = new Map(); // key -> { elapsedMs, usage } for the attempt ledger (#213)

// One private pi config for the whole run, deleted on every way out: normal
// exit, process.exit on failure, an uncaught error, or SIGINT/SIGTERM/SIGHUP.
let sandbox;
try {
  sandbox = createPiSandbox({ ...sandboxOptionsFromEnv(process.env, MODEL), cleanupOnExit: true });
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
for (const w of sandbox.warnings) console.error(`warning: ${w}`);
const piEnv = sandbox.env(process.env);

// One pi process, asynchronously, so several can share the slot pool. Same
// contract as the spawnSync call it replaces: the prompt on stdin, stdout and
// stderr collected (64 MiB cap each), `error` set if pi could not be run.
const MAX_BUFFER = 64 * 1024 * 1024;
function runPi(input, model, sessionDir) {
  return new Promise((resolvePi) => {
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolvePi(r); } };
    // --no-approve: a repo's .pi/settings.json overrides agent-dir settings, and
    // would otherwise be able to turn retries or compaction back on.
    const child = spawn(PI_BIN, ["--provider", PROVIDER, "--model", model, "--thinking", THINKING, "--no-approve", "--session-dir", sessionDir], {
      cwd: repo, env: piEnv, stdio: ["pipe", "pipe", "pipe"],
    });
    live.add(child);
    const out = { stdout: [], stderr: [], bytes: { stdout: 0, stderr: 0 } };
    let overflow = null;
    for (const stream of ["stdout", "stderr"]) {
      child[stream].on("data", (d) => {
        out.bytes[stream] += d.length;
        if (out.bytes[stream] > MAX_BUFFER) {
          overflow ??= new Error(`${stream} maxBuffer length exceeded`);
          child.kill("SIGTERM");
          return;
        }
        out[stream].push(d);
      });
    }
    child.on("error", (error) => { live.delete(child); done({ error }); });
    child.on("close", (status, signal) => {
      live.delete(child);
      done({
        status, signal, error: overflow,
        stdout: Buffer.concat(out.stdout).toString("utf8"),
        stderr: Buffer.concat(out.stderr).toString("utf8"),
      });
    });
    // pi may exit without reading all of stdin; that is its exit status's story.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
// Review one lens inside its slot. `log` collects its transcript lines, which
// are printed in lens order however the slots finish.
async function reviewLens(key, log) {
  // Registry membership is also the path guard: `key` is about to be joined into
  // a filename, and only keys the manifest declares get that far, so a traversal
  // sequence never reaches the filesystem.
  const name = NAMES[key];
  if (!name) { log(`skip: unknown lens '${key}' (not in lenses/manifest.json)`); return null; }
  // A committed local override wins over the base persona (trusted, static tuning).
  const overridePath = join(OVERRIDE_DIR, `${key}.md`);
  const personaPath = existsSync(overridePath) ? overridePath : join(LENS_DIR, `${key}.md`);
  if (!existsSync(personaPath)) return { key, name, state: "FAILED", note: `missing ${personaPath}` };
  if (personaPath === overridePath) log(`  (local override: ${overridePath})`);

  const persona = readFileSync(personaPath, "utf8").split("__PR_NUMBER__").join("N/A (local review)");
  // The shared contract carries the trust boundary, the severity terms and the
  // output envelope. Local runs used to inline their own envelope and skip the
  // rest, which left a local review with no injection defence at all.
  const prompt = [
    "LOCAL MODE: There is no pull request. The full diff to review is in the file",
    `\`${patch}\` (a \`git diff\`). Read that file instead of calling any GitHub tool.`,
    "Read surrounding source files on disk to confirm findings. Do NOT modify files.",
    "",
    persona,
    "",
    contractText,
    "",
    "There is no submission tool here: print the contract's JSON object to stdout as",
    "your entire output — no prose, no markdown fences.",
  ].join("\n");

  log(`── ${name} ──`);
  // A private session dir, read for the attempt ledger and then removed: pi's
  // session holds the served model and the cost (#213).
  const sessionDir = mkdtempSync(join(OUT, ".pi-session-"));
  const started = performance.now();
  const res = await runPi(prompt, models.modelFor(key), sessionDir);
  attempts.set(key, { elapsedMs: performance.now() - started, usage: usageFromPiSession(readPiSessionDir(sessionDir)?.text) });
  rmSync(sessionDir, { recursive: true, force: true });
  if (res.error) {
    log(`  ! could not run ${PI_BIN}: ${res.error.message}`);
    diagnose(name, res.error.message);
    return { key, name, state: "FAILED", must: 0, note: `could not run ${PI_BIN}`, failure: classifyFailure({ text: `${res.error.code} ${res.error.message}` }) };
  }
  const out = res.stdout || "";
  try {
    writeOutput(join(OUT, `${key}.json`), out);
    if (res.status !== 0) writeOutput(join(OUT, `${key}.err`), res.stderr || "");
  } catch (e) {
    log(`  ! could not safely write review output: ${e.message}`);
    return { key, name, state: "FAILED", must: 0, note: e.message };
  }
  if (res.status !== 0) {
    log(`  ! exit ${res.status} (see ${join(OUT, `${key}.err`)})`);
    diagnose(name, res.stderr);
    const failure = classifyFailure({ text: res.stderr, signal: res.signal, exitCode: res.status });
    return { key, name, state: "FAILED", must: 0, note: `exit ${res.status}, ${failure.class}`, failure };
  }
  // Adjudicate on the parsed severity, never on the text. A lens that writes
  // "no MUST FIX findings" is a pass, and substring matching would block it.
  // One parser for both runners (#230): bare JSON, or exactly one fenced
  // block with or without prose around it, then the findings contract.
  const result = parseReviewOutput(out, { lens: name });
  if (!result.ok) {
    log(`  ! ${join(OUT, `${key}.json`)} is not the contract object — lens FAILED`);
    diagnose(name, `${result.why}\n${out}`);
    return { key, name, state: "FAILED", must: 0, note: result.class, failure: classifyFailure({ kind: result.class }), leads: salvageLeads(result.parsed) };
  }
  const parsed = result.review;
  const must = parsed.findings.filter((f) => f && f.severity === "MUST FIX").length;
  log(`  → ${join(OUT, `${key}.json`)} (${must} MUST FIX)`);
  return { key, name, state: must ? "BLOCK" : "PASS", must, findings: parsed.findings };
}

// No fatal classifier is wired in yet (#216/#212), so the pool's default
// applies: only an error marked `fatal: true` cancels the queued lenses.
const pool = createSlotPool({ size: slots.slots });
const logs = lenses.map(() => []);
const finished = lenses.map(() => false);
let flushed = 0;
const flush = () => {
  while (flushed < lenses.length && finished[flushed]) {
    for (const line of logs[flushed]) console.log(line);
    flushed++;
  }
};
const outcomes = await Promise.all(lenses.map((key, i) => {
  const log = (line) => logs[i].push(line);
  return pool.schedule(() => reviewLens(key, log))
    .catch((e) => {
      // Cancelled by a fatal error elsewhere, or a bug in this runner: either
      // way the lens has not passed.
      const name = NAMES[key] || key;
      if (e instanceof SlotsCancelledError) {
        log(`── ${name} ──`);
        log(`  ! not started: ${e.message}`);
        return { key, name, state: "FAILED", must: 0, note: e.message };
      }
      log(`  ! ${name}: ${e.message}`);
      return { key, name, state: "FAILED", must: 0, note: e.message };
    })
    .then((v) => { finished[i] = true; flush(); return v; });
}));
const verdicts = outcomes.filter(Boolean);
for (const sig of SIGNALS) process.removeListener(sig, forward);

sandbox.cleanup();
console.log(`\nDone. Findings in ${OUT}/. Review MUST FIX items before pushing.`);

// Fail closed: a MUST FIX blocks, and so does a lens whose review could not be
// read. A review nobody could parse has not passed.
console.log("\n── verdict ──");
for (const v of verdicts) {
  const detail = v.state === "FAILED" ? ` (${v.note})` : ` (${v.must} MUST FIX)`;
  console.log(`  ${v.state.padEnd(6)} ${v.name}${detail}`);
}
const ledger = createLedger();
for (const v of verdicts) {
  if (attempts.has(v.key)) ledger.record({ lens: v.key, lensName: v.name, reviewer: "pi", requestedModel: models.modelFor(v.key), ...attempts.get(v.key),
    outcome: v.state === "FAILED" ? v.failure?.class || "unknown" : "ok" });
}
for (const line of ledgerLines(ledger.attempts())) console.log(line);
const blocked = verdicts.filter((v) => v.state !== "PASS");
// A failed lens alone is INCOMPLETE, not BLOCK — and still not a pass.
const overall = verdicts.length ? combinedVerdict(verdicts.map((v) => ({ verdict: v.state }))) : "PASS";
try {
  writeLocalReport(OUT, verdicts.map((v) => ({ ...v, verdict: v.state })), overall, { ledger: ledger.attempts() });
} catch (e) {
  console.error(`warning: combined report could not be written: ${e.message}`);
}
if (blocked.length) {
  for (const v of verdicts) {
    for (const f of (v.findings || []).filter((f) => f.severity === "MUST FIX")) {
      console.log(`\n  [${v.name}] ${f.location}\n    ${f.detail}`);
    }
  }
  console.log(`\n${overall} — ${blocked.length} lens(es) blocked or failed.`);
  process.exit(1);
}
console.log("\nPASS — no MUST FIX findings.");
