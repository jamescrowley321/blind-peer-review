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
//   MODEL="z-ai/glm-5.2, google/gemini-3.8-flash" node scripts/run-local.mjs   # a fallback chain
//   node scripts/run-local.mjs --max-attempts 2     # or BPR_MAX_ATTEMPTS; at most 2 models per lens (default 3)
//   node scripts/run-local.mjs --mode documents    # or code; default auto (docs/document-review.md)
//   node scripts/run-local.mjs --pr-body body.md   # the PR/task description: every lens reads it (ACs, provenance)
//   node scripts/run-local.mjs --family-policy require   # or BPR_FAMILY_POLICY: off | warn (default) | require
//   node scripts/run-local.mjs --author-model claude-opus-5-5   # or BPR_AUTHOR_MODEL; `human`, or model ids
//   node scripts/run-local.mjs --verify-blockers   # or BPR_VERIFY_BLOCKERS=true; a second model checks each MUST FIX
//     --verify-model "a/b, c/d"   # or BPR_VERIFY_MODEL; verifier candidates (default: every lens chain's models)
//     --verify-scope must,should  # or BPR_VERIFY_SCOPE; also verify SHOULD FIX (default must)
//     --verify-max 5              # or BPR_VERIFY_MAX; findings verified per review, 1 to 50 (default 5)
//     --verify-refuted downgrade  # or BPR_VERIFY_REFUTED; REFUTED MUST FIX -> SHOULD FIX (default keep)
//   node scripts/run-local.mjs --verify-claims     # or BPR_VERIFY_CLAIMS=true; document mode: check factual claims
//     --claims-max 10             # or BPR_CLAIMS_MAX; claims checked per review, 1 to 50 (default 10)
//     --all-claims                # or BPR_ALL_CLAIMS; every selected claim, up to a hard cap of 200
//     (verifier candidates: --verify-model, else every lens chain's models)
//
// Second-model verification (#220, scripts/verify-findings.mjs), off by
// default: each MUST FIX of a completed lens goes to a verifier whose family
// differs from the author's and the raising reviewer's (always under require).
// It answers CONFIRMED, REFUTED or UNVERIFIABLE with an exact quote from the
// cited source; a quote not in it reads as UNVERIFIABLE. A REFUTED MUST FIX is
// kept, marked disputed, and still blocks, unless --verify-refuted downgrade,
// which is reported loudly. Nothing else changes a finding. Flags and env
// only, never the repo's files. Every verifier attempt is in the ledger.
//
// Claim verification (#237, scripts/verify-claims.mjs), off by default and in
// documents or mixed mode only: statements added in the changed sections are
// classified (proposal, factual, historical); factual and historical claims
// are checked against the pinned source context by a verifier from a different
// family than the Evidence lens's model and the author, with the local
// evidence pipeline pre-screening passages when it is installed. A
// CONTRADICTED claim is a "Claim Check" finding (SHOULD FIX, or MUST FIX when
// contradicted by the document it cites); nothing else changes any lens.
// Flags and env only, never the repo's files. Not in CI (docs/document-review.md).
//
// Model-family independence (#218): the author is --author-model (trusted)
// plus the Co-Authored-By trailers and provenance in the commits on
// base..HEAD, which can only add families. Under warn a reviewer of the
// author's family is reported as "same family as the author"; under require
// it is skipped in favour of the next independent chain entry, and a lens
// with none fails closed. See docs/model-selection.md.
//
// In documents or mixed mode the evidence and existing_work lenses get the
// pinned source context (scripts/source-context.mjs): followed links, the
// existing-work index and prior uses, read from the merge base only, with the
// base commit's `documents` config. It is written to
// .blind-peer-review/out/source-context.md as well.
//
// --pr-body <file>: the PR or task description. Every lens's prompt points at
// a copy, .blind-peer-review/out/pr-body.md (CRLF to LF, at most 64 KiB,
// marked when cut), as untrusted data, so the Acceptance lens has criteria and
// the Policy lens sees the provenance section; an empty file is reported to
// the lenses as an empty description (scripts/pr-body.mjs). Its links also
// feed the source context. Without it, no prompt changes and a stale copy is
// removed.
//
// Lenses run in parallel through one pool of model-call slots: at most N pi
// processes at once, N from --slots, else BPR_SLOTS, else 3. The pool size is
// printed first. The transcript still reads lens by lens, in lens order.
//
// Each lens runs a fallback chain of models (#212): --model / MODEL, or the
// preset's lens_models, may list several ("a/b, c/d"). A provider error, a
// timeout, a rate limit or an output that is not a valid review (bad JSON or
// a schema failure) moves to the next model; an exhausted budget or a bad key stops the lens and cancels the
// lenses still queued. The first valid review is final: a valid MUST FIX is
// never retried. Every model of every chain must be covered by the routing
// floors, and every attempt is in the attempt ledger.
//
// Requires: git, the `pi` CLI on PATH, and a provider key in OPENROUTER_API_KEY.
// Adjust the pi argv below for your pi version if needed.
//
// pi runs against a private, temporary config, never your ~/.pi/agent: its
// built-in retries and auto-compaction are off, and the key is read from the
// environment only. Routing floors come from MODELS_CONFIG (the same JSON and
// allowlist as the action's `models_config` input), else the preset's
// models_config, else your own $XDG_CONFIG_HOME/blind-peer-review/models.json
// (default ~/.config), and never from the repo under review. Which one applies
// is printed at start-up. ALLOW_UNFLOORED_MODEL=true is the same escape hatch
// as `allow_unfloored_model`.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import outputTools from "./safe-output.cjs";
const { writeOutput } = outputTools;

import reportTools from "./findings-report.cjs";
import { chooseLenses, piIsolationArgs } from "./dispatch.mjs";
import { parseReviewOutput } from "./review-output.mjs";
import { planReview, baseDocumentsConfig, repoReader, sourceContextProvider, SOURCE_CONTEXT_LENSES } from "./document-review.mjs";
const { writeLocalReport } = reportTools;

import { scopeDiff } from "./scope-diff.mjs";
import { createPiSandbox, sandboxOptionsFromEnv } from "./pi-sandbox.mjs";
import { createReaper } from "./child-reaper.mjs";
import { describeFloors, resolveFloors } from "./routing-floors.mjs";
import { createSlotPool, resolveSlots, SlotsCancelledError } from "./model-slots.mjs";
import failureTools from "./reviewer-failure.cjs";
const { classifyFailure, combinedVerdict, salvageLeads } = failureTools;
import { isFatalChainError, LensChainError, lensOutcome, resolveMaxAttempts, runLensChain } from "./lens-chain.mjs";
import { changedLines } from "./review-output.mjs";
import { localModelChooser } from "./presets.mjs";
import familyTools from "./model-family.cjs";
const { applyFamilyPolicy, commitMessages, scanProvenance, coverage, describeAuthor, gapMessage, localFamilySettings, renderIndependence, resolveAuthor } = familyTools;
import { laneState, repoHeadReader, resolveVerifySettings, verificationLines, verifyFindings } from "./verify-findings.mjs";
import { CLAIM_LANE, claimLines, resolveClaimSettings, verifyClaims } from "./verify-claims.mjs";
import { nli as localNli, retrieve as localRetrieve } from "./local-evidence.mjs";
import { prBodyPromptLines, readPrBody, writePrBodyCopy } from "./pr-body.mjs";
import ledgerTools from "./attempt-ledger.cjs";
const { createLedger, fallbackLabel, ledgerLines, outcomeFromPiSession, readPiSessionDir, usageFromPiSession, privateSessionDir, removeSessionDir } = ledgerTools;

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
let PRESET = (process.env.BPR_PRESET ?? "").trim();
// Set but blank is a mistake, not "no preset": say so rather than run without one.
if (process.env.BPR_PRESET !== undefined && process.env.BPR_PRESET !== "" && !PRESET) {
  console.error("error: BPR_PRESET is set but blank; unset it or name a preset");
  process.exit(1);
}
let THINKING = process.env.THINKING || "medium";
let slotsFlag = null;
let maxAttemptsFlag = null;
let familyPolicyFlag = null;
let authorModelFlag = null;
// Second-model verification (#220): null means not given.
const verifyFlags = { enabled: null, scope: null, max: null, refuted: null, models: null };
// Claim verification (#237): null means not given.
const claimFlags = { enabled: null, max: null, all: null };
let modeFlag; // --mode: auto (default) | code | documents
let prBodyPath = null; // --pr-body: the PR description, for every lens and the source context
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
  else if (a === "--model") {
    MODEL = argv[++i]?.trim();
    if (!MODEL) { console.error("error: --model requires a value"); process.exit(1); }
    modelExplicit = true;
  }
  else if (a === "--preset") {
    PRESET = argv[++i]?.trim();
    if (!PRESET) { console.error("error: --preset requires a value"); process.exit(1); }
  }
  else if (a === "--provider") PROVIDER = argv[++i];
  else if (a === "--slots") {
    slotsFlag = argv[++i];
    if (slotsFlag === undefined) { console.error("error: --slots requires a value"); process.exit(2); }
  }
  else if (a === "--max-attempts") {
    maxAttemptsFlag = argv[++i];
    if (maxAttemptsFlag === undefined) { console.error("error: --max-attempts requires a value"); process.exit(2); }
  }
  else if (a === "--family-policy" || a === "--author-model") {
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) { console.error(`error: ${a} requires a value`); process.exit(2); }
    if (a === "--family-policy") familyPolicyFlag = v; else authorModelFlag = v;
  }
  else if (a === "--private-diagnostics") privateDiagnostics = true;
  else if (a === "--verify-blockers") verifyFlags.enabled = true;
  else if (a === "--verify-claims") claimFlags.enabled = true;
  else if (a === "--all-claims") claimFlags.all = true;
  else if (a === "--claims-max") {
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) { console.error(`error: ${a} requires a value`); process.exit(2); }
    claimFlags.max = v;
  }
  else if (["--verify-model", "--verify-scope", "--verify-max", "--verify-refuted"].includes(a)) {
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) { console.error(`error: ${a} requires a value`); process.exit(2); }
    verifyFlags[{ "--verify-model": "models", "--verify-scope": "scope", "--verify-max": "max", "--verify-refuted": "refuted" }[a]] = v;
  }
  else if (a === "--mode") {
    modeFlag = argv[++i];
    if (modeFlag === undefined) { console.error("error: --mode requires a value"); process.exit(2); }
  }
  else if (a === "--pr-body") {
    prBodyPath = argv[++i];
    if (prBodyPath === undefined || prBodyPath.startsWith("-")) { console.error("error: --pr-body requires a file"); process.exit(2); }
  }
  else if (a === "-h" || a === "--help") { printHelp(); process.exit(0); }
  else { console.error(`Unknown arg: ${a}`); process.exit(2); }
}

let slots;
try { slots = resolveSlots({ flag: slotsFlag, env: process.env }); }
catch (e) { console.error(`error: ${e.message}`); process.exit(2); }
console.log(`Model-call slots: ${slots.slots} (${slots.source})`);
let maxAttempts;
try { ({ maxAttempts } = resolveMaxAttempts({ flag: maxAttemptsFlag, env: process.env })); }
catch (e) { console.error(`error: ${e.message}`); process.exit(2); }
// Model-family independence (#218): flags and env only, never the repo's files.
let familySettings;
try { familySettings = localFamilySettings({ policyFlag: familyPolicyFlag, authorFlag: authorModelFlag, env: process.env }); }
catch (e) { console.error(`error: ${e.message}`); process.exit(2); }
// Second-model verification (#220): flags and env only, never the repo's files.
let verify;
try { verify = resolveVerifySettings({ flags: verifyFlags, env: process.env }); }
catch (e) { console.error(`error: ${e.message}`); process.exit(2); }
// Claim verification (#237): flags and env only, never the repo's files.
let claimSettings;
try { claimSettings = resolveClaimSettings({ flags: claimFlags, env: process.env }); }
catch (e) { console.error(`error: ${e.message}`); process.exit(2); }

// A preset picks each lens's chain; an explicit --model / MODEL overrides it.
let models;
try { models = localModelChooser({ preset: PRESET, model: modelExplicit ? MODEL : null, fallback: MODEL, root: ROOT }); }
catch (e) { console.error(`error: ${e.message}`); process.exit(2); }
if (models.preset && modelExplicit) {
  const how = process.argv.includes("--model") ? `--model ${MODEL}` : `MODEL=${MODEL}`;
  console.error(`${how} overrides preset '${models.preset.name}': every lens runs ${MODEL}, not the preset's per-lens models.`);
}

let lenses;
try { lenses = chooseLenses(manifest, lensOverride?.join(",") ?? null); }
catch (e) { console.error(`error: ${e.message}`); process.exit(2); }
const unmodelled = lenses.filter((k) => !models.chainFor(k).length);
if (unmodelled.length) { console.error(`error: no model for ${unmodelled.join(", ")}: --model / MODEL is empty`); process.exit(2); }

let diff, repo, patch, mergeBase;
try {
  const scoped = scopeDiff({ base });
  diff = scoped.diff;
  base = scoped.base;
  repo = scoped.root;
  mergeBase = scoped.mergeBase;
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
// The commits' trailers are the change's own text: they can only add families.
let commitText = "";
if (familySettings.policy !== "off") {
  const read = commitMessages(repo, base);
  const lost = [];
  if (read === null) {
    // The trailers can only add families: without them, require could pass
    // when it should not. Fail closed, as the CI author step does.
    if (familySettings.policy === "require") { console.error(`error: family_policy require: could not read the commit messages on ${base}..HEAD`); process.exit(1); }
    console.error(`warning: could not read the commit messages on ${base}..HEAD; the author is taken from --author-model alone`);
  } else {
    commitText = read.text;
    // Every cap that dropped text the scan would read (a message over 64 KiB,
    // a scanned line over 4 KiB, a provenance section over 16 KiB, the whole
    // over 4 MiB): unread trailers could only add families. Same rule as CI.
    lost.push(...read.cuts, ...scanProvenance(commitText).cuts);
  }
  for (const msg of lost) {
    if (familySettings.policy === "require") { console.error(`error: family_policy require: ${msg}`); process.exit(1); }
    console.error(`warning: ${msg}`);
  }
}
const author = resolveAuthor({ declared: familySettings.declared, untrustedText: commitText });
if (familySettings.policy !== "off") console.log(`Model independence: ${familySettings.policy} (${familySettings.sources.policy}); author ${describeAuthor(author)}`);

// Code or document review (#233). Code mode returns the lens set chosen above
// and no preamble, so a code review is unchanged; mixed adds the document
// lenses and leaves every code lens's prompt as it was. The documents config
// comes from the merge base, never from the branch under review.
let plan, sourceContext = null, prBodyLines = [];
try {
  // Every lens's prompt points at a capped, normalised copy in the out dir
  // (scripts/pr-body.mjs); the source context gets the file as read, as before.
  const body = readPrBody(prBodyPath);
  const bodyCopy = writePrBodyCopy(OUT, body);
  prBodyLines = prBodyPromptLines(body, bodyCopy);
  if (body?.empty) console.error("warning: --pr-body: the file is empty; the lenses are told there is no description");
  if (body?.truncated) console.error(`warning: --pr-body: the description is ${body.bytes} bytes; the lenses get the first ${Buffer.byteLength(body.text)}`);
  const prBody = body === null ? "" : body.raw;
  const cfg = baseDocumentsConfig({ repo, mergeBase, manifest, modeFlag });
  if (cfg.warning) console.error(`warning: ${cfg.warning}`);
  sourceContext = sourceContextProvider({ repo, mergeBase: cfg.commit ?? mergeBase, diff, prBody, outDir: OUT });
  plan = planReview({
    diff, manifest, modeFlag, lensArg: lensOverride?.join(",") ?? null, chooseLenses,
    documents: cfg.documents, readFile: repoReader(repo), outDir: OUT, sourceContextFor: sourceContext.sourceContextFor,
  });
  // Built once, here, so its status is printed before any lens starts.
  // Claim verification checks against the same bundle, so it builds it too.
  if (plan.mode !== "code" && (claimSettings.enabled || plan.lenses.some((k) => SOURCE_CONTEXT_LENSES.includes(k)))) sourceContext.sourceContextFor(SOURCE_CONTEXT_LENSES[0]);
} catch (e) { console.error(`error: ${e.message}`); process.exit(2); }
lenses = plan.lenses;
for (const w of plan.warnings) console.error(`warning: ${w}`);
if (plan.mode !== "code") {
  const noModel = lenses.filter((k) => !models.chainFor(k).length);
  if (noModel.length) { console.error(`error: no model for ${noModel.join(", ")}: --model / MODEL is empty`); process.exit(2); }
  console.log(`Review mode: ${plan.mode} (${plan.selection.reason}); sections in ${plan.sectionsPath}`);
  const described = sourceContext.describe();
  if (described) console.log(described);
  for (const w of sourceContext.warnings()) console.error(`warning: ${w}`);
}

// pi runs in the background now, several at once. On every way out (a signal
// to this process alone, an uncaught error, process.exit) the reaper stops the
// pi processes (SIGTERM, then SIGKILL after a short grace), then removes the
// private session dirs of the attempts in flight (#213) and the sandbox, then
// exits non-zero. Shared with dispatch.mjs: scripts/child-reaper.mjs (#244).
const reaper = createReaper({ warn: (m) => console.error(`warning: ${m}`) }).install();

// Every attempt of every lens's chain, in the attempt ledger (#213).
const ledger = createLedger();
// The lines the diff shows: a finding that points outside them is not a
// valid review, and the chain moves on (#212).
const changed = changedLines(diff);

// One private pi config for the whole run, deleted on every way out: normal
// exit, process.exit on failure, an uncaught error, or SIGINT/SIGTERM/SIGHUP.
// Every model any selected lens may run, each chain entry included (#212), and
// only those: the fallback MODEL is not checked unless a lens uses it.
// Under family_policy require, only the entries that will run (#218): a
// skipped same-family model is never floor-checked.
const runChain = (k) => applyFamilyPolicy(models.chainFor(k), author, { policy: familySettings.policy }).run;
// The verifier candidates (#220): --verify-model, else every lens chain's
// models in lens order. Only those independent of the author can ever run,
// so only those are floor-checked.
const verifyChain = !verify.enabled ? [] : verify.models.length ? verify.models : [...new Set(lenses.flatMap((k) => models.chainFor(k)))];
const verifyRun = applyFamilyPolicy(verifyChain, author, { policy: "require" }).run;
if (verify.enabled) {
  console.log(`Second-model verification: on (${verify.severities.join(", ")}; at most ${verify.maxFindings}; REFUTED: ${verify.refuted}); candidates ${verifyChain.join(", ") || "none"}`);
  if (!verifyRun.length) console.error("warning: no verifier candidate is independent of the author; every finding stays unverified (declare the author with --author-model, or pass --verify-model)");
}
// The claim verifier candidates (#237): the same rule. Document mode only.
const claimsOn = claimSettings.enabled && plan.mode !== "code";
if (claimSettings.enabled && !claimsOn) console.error("warning: --verify-claims applies to document reviews only; this is a code review, so no claim is checked");
const claimChain = !claimsOn ? [] : verify.models.length ? verify.models : [...new Set(lenses.flatMap((k) => models.chainFor(k)))];
const claimRun = applyFamilyPolicy(claimChain, author, { policy: "require" }).run;
if (claimsOn) {
  console.log(`Claim verification: on (at most ${claimSettings.cap} claim(s)${claimSettings.all ? ", --all-claims" : ""}); candidates ${claimChain.join(", ") || "none"}`);
  if (!claimRun.length) console.error("warning: no claim verifier candidate is independent of the author; no claim will be checked (declare the author with --author-model, or pass --verify-model)");
}
const usedModels = [...new Set([...lenses.flatMap(runChain), ...verifyRun, ...claimRun])];
// The floors come from MODELS_CONFIG, else the preset's own models_config, else
// the user's own file, never from the repo under review (#238). The first that
// is set wins whole, as an explicit models_config does in the action.
let floors;
try { floors = resolveFloors({ env: process.env, preset: models.preset, repo }); }
catch (e) { console.error(`error: ${e.message}`); process.exit(1); }
for (const w of floors.warnings) console.error(`warning: ${w}`);
const floorSource = {
  env: models.preset ? `MODELS_CONFIG (in place of preset '${models.preset.name}' floors)` : "MODELS_CONFIG",
  preset: models.preset ? `preset '${models.preset.name}' models_config` : "",
  user: floors.label,
}[floors.source] || "";
const floorNote = floorSource
  ? `routing floors from ${floorSource}, checked for ${usedModels.join(", ") || "no model (every lens is blocked by family_policy require)"}`
  : "no routing floors: these requests carry none (set MODELS_CONFIG or write the user floors file to add them)";
if (models.preset && !modelExplicit) {
  const show = (c) => (c.length > 1 ? `[${c.join(", ")}]` : c[0]);
  const each = lenses.map((k) => `${k} → ${show(models.chainFor(k))}`).join(", ");
  console.error(`preset '${models.preset.name}': ${each}. ${floorNote}.`);
} else {
  console.error(`${floorNote}.`);
}

let sandbox;
// Every lens blocked under require: no pi runs, so no sandbox or floor check.
if (!usedModels.length) sandbox = { warnings: [], env: (e) => e, cleanup() {} };
else try {
  // The floor is checked for every model in usedModels, before pi starts.
  sandbox = createPiSandbox(sandboxOptionsFromEnv(process.env, usedModels, { floors }));
  const box = sandbox;
  reaper.cleanup(() => box.cleanup());
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
console.log(describeFloors(floors));
for (const w of sandbox.warnings) console.error(`warning: ${w}`);
const piEnv = sandbox.env(process.env);

// One pi process, asynchronously, so several can share the slot pool. Same
// contract as the spawnSync call it replaces: the prompt on stdin, stdout and
// stderr collected (64 MiB cap each), `error` set if pi could not be run.
const MAX_BUFFER = 64 * 1024 * 1024;
function runPi(input, model, sessionDir, { noTools = false } = {}) {
  return new Promise((resolvePi) => {
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolvePi(r); } };
    // piIsolationArgs (shared with dispatch.mjs): read-only tools, and nothing
    // from the repo's own agent setup — no AGENTS.md/CLAUDE.md, skills,
    // extensions or MCP servers. The session goes only into this attempt's
    // private sessionDir (for the attempt ledger, #213). --no-approve also
    // matters for the sandbox: a repo's .pi/settings.json overrides agent-dir
    // settings, and could turn retries or compaction back on. The lens still
    // reads the patch and source files, so the read tools stay.
    // detached: its own process group, so the reaper reaches pi's own
    // subprocesses too. A terminal's Ctrl-C is forwarded by the reaper.
    const child = spawn(PI_BIN, ["--provider", PROVIDER, "--model", model, "--thinking", THINKING, ...piIsolationArgs(sessionDir, { noTools })], {
      cwd: repo, env: piEnv, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true,
    });
    reaper.track(child);
    const out = { stdout: [], stderr: [], bytes: { stdout: 0, stderr: 0 } };
    let overflow = null;
    for (const stream of ["stdout", "stderr"]) {
      child[stream].on("data", (d) => {
        out.bytes[stream] += d.length;
        if (out.bytes[stream] > MAX_BUFFER) {
          overflow ??= Object.assign(new Error(`${stream} maxBuffer length exceeded`), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
          child.kill("SIGTERM");
          return;
        }
        out[stream].push(d);
      });
    }
    child.on("error", (error) => { done({ error }); });
    child.on("close", (status, signal) => {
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
// Each lens's attempts, in order, for the attempt ledger (#213). Recorded into
// the ledger in lens order once every lens is done, so the ledger reads the
// same however the slots interleave.
const lensAttempts = new Map();

// Review one lens inside its slot: its whole fallback chain runs in this one
// slot (#212, #217). `log` collects its transcript lines, which are printed in
// lens order however the slots finish.
async function reviewLens(key, log, signal) {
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
    ...(prBodyLines.length ? [...prBodyLines, ""] : []),
    ...(plan.prefixFor(key) ? [plan.prefixFor(key), ""] : []),
    persona,
    "",
    contractText,
    "",
    "There is no submission tool here: print the contract's JSON object to stdout as",
    "your entire output — no prose, no markdown fences.",
  ].join("\n");

  log(`── ${name} ──`);
  // Under require, entries of the author's family are skipped (#218); with
  // none left the lens fails closed and no model is called.
  const fam = applyFamilyPolicy(models.chainFor(key), author, { policy: familySettings.policy });
  for (const w of fam.warnings) log(`  ! ${w}`);
  if (fam.blocked) {
    log(`  ! family_policy require: ${fam.blocked.reason}`);
    return { key, name, state: "FAILED", must: 0, note: `family_policy require: ${fam.blocked.class}`, independence: fam.blocked };
  }
  const chain = fam.run;
  const planned = Math.min(chain.length, maxAttempts);
  if (chain.length > maxAttempts) log(`  (chain of ${chain.length}, at most ${maxAttempts} attempt(s): ${chain.slice(maxAttempts).join(", ")} will not run)`);
  const tried = [];
  lensAttempts.set(key, tried);

  // One model. Returns the chain's attempt shape: ok with the review, or a
  // failure class (and, for a failure no model can fix, stop/fatal).
  const attempt = async (model, n) => {
    // Stopping on a signal: a slot freed by a dying pi must not start a new
    // attempt (or overwrite this lens's output).
    if (reaper.stopping) return { ok: false, class: "unknown", stop: true, note: "stopping" };
    const label = planned > 1 ? `attempt ${n}/${planned} ${model}` : model;
    // A private 0700 session dir outside the repo, read for the attempt ledger
    // and then removed: pi's session holds the served model and the cost
    // (#213). Outside the repo, because every lens's read tools are rooted
    // there. Null means no session is kept and the ledger reads "unknown".
    // Removed in a finally, so an attempt that throws leaves nothing behind.
    const sessionDir = privateSessionDir(repo);
    const dropSession = sessionDir ? reaper.cleanup(() => removeSessionDir(sessionDir)) : () => {};
    let res, session = "", meta;
    try {
      const started = performance.now();
      res = await runPi(prompt, model, sessionDir);
      const elapsedMs = performance.now() - started;
      try { session = sessionDir ? readPiSessionDir(sessionDir)?.text ?? "" : ""; } catch { session = ""; }
      let usage;
      try { usage = usageFromPiSession(session); } catch { usage = usageFromPiSession(""); }
      meta = { elapsedMs, usage };
    } finally {
      removeSessionDir(sessionDir, (m) => log(`  ! warning: ${m}`));
      dropSession();
    }
    if (res.error && res.status === undefined) {
      // pi could not be started: every lens and every model would fail the
      // same way, so this is a config error that stops the run.
      log(`  ! ${label}: could not run ${PI_BIN}: ${res.error.message}`);
      diagnose(name, res.error.message);
      return { ok: false, class: classifyFailure({ code: res.error.code }).class, stop: true, fatal: true, note: `could not run ${PI_BIN}`, meta };
    }
    const out = res.stdout || "";
    try {
      writeOutput(join(OUT, `${key}.json`), out);
      // With a chain, every attempt's raw output is also kept on its own, so a
      // later attempt never overwrites what an earlier one reported.
      if (planned > 1) writeOutput(join(OUT, `${key}.attempt-${n}.json`), out);
      if (res.status !== 0) writeOutput(join(OUT, `${key}.err`), res.stderr || "");
    } catch (e) {
      log(`  ! could not safely write review output: ${e.message}`);
      return { ok: false, class: "unknown", stop: true, note: e.message, meta };
    }
    // Output over the cap: this runner killed pi, so its exit status says
    // nothing about the provider. Classified before the status check, which
    // would otherwise read the kill as a provider_error.
    if (res.error) {
      log(`  ! ${label}: ${res.error.message}, invalid_output`);
      diagnose(name, res.error.message);
      return { ok: false, class: classifyFailure({ code: res.error.code }).class, note: "invalid_output", meta };
    }
    if (res.status !== 0) {
      diagnose(name, res.stderr);
      const cls = classifyFailure({ text: res.stderr, signal: res.signal, exitCode: res.status }).class;
      const failureClass = cls === "unknown" ? outcomeFromPiSession(session) || cls : cls;
      log(`  ! ${label}: exit ${res.status}, ${failureClass} (see ${join(OUT, `${key}.err`)})`);
      return { ok: false, class: failureClass, note: `exit ${res.status}, ${failureClass}`, meta };
    }
    // Adjudicate on the parsed severity, never on the text. A lens that writes
    // "no MUST FIX findings" is a pass, and substring matching would block it.
    // One parser for both runners (#230): bare JSON, or exactly one fenced
    // block with or without prose around it, then the findings contract. A
    // finding outside the changed lines keeps its severity, marked (#201).
    const result = parseReviewOutput(out, { lens: name, changed, root: repo });
    if (!result.ok) {
      // pi can exit 0 after a provider error; its session then says which.
      const failureClass = outcomeFromPiSession(session) || result.class;
      log(`  ! ${label}: ${join(OUT, `${key}.json`)} is not a valid review (${failureClass})`);
      diagnose(name, `${result.why}\n${out}`);
      // Its MUST FIX findings are carried: no later attempt can drop them.
      const carried = result.carried || [];
      if (carried.length) log(`  ! ${label}: ${carried.length} MUST FIX carried forward`);
      return { ok: false, class: failureClass, note: failureClass, leads: salvageLeads(result.parsed), carried, meta: { ...meta, mustFix: carried.length } };
    }
    if (result.outside?.length) log(`  ! ${label}: ${result.outside.length} finding(s) outside the changed lines, kept and marked [UNVERIFIED LOCATION]`);
    return { ok: true, value: { review: result.review }, meta: { ...meta, mustFix: result.review.findings.filter((f) => f.severity === "MUST FIX").length } };
  };

  const r = await runLensChain({ chain, maxAttempts, signal, attempt, onAttempt: (a) => tried.push({ ...a, planned }) });
  // The model of the final successful attempt, for model-family coverage (#218).
  return { ...lensVerdict(key, name, r, log), model: r.ok ? r.model : null, completed: Boolean(r.ok) };
}

/** A chain's result as the lens's verdict row. */
// A carried MUST FIX (lens-chain.mjs lensOutcome): a later PASS cannot clear
// it, and a chain that never completes still BLOCKs on it.
function lensVerdict(key, name, r, log) {
  const o = lensOutcome(r, (v) => v.review.findings);
  const carriedNote = o.carried.length
    ? `${o.carried.length} MUST FIX carried from attempt ${[...new Set(o.carried.map((c) => c.attempt))].join(", ")}` : "";
  if (r.ok) {
    log(`  → ${join(OUT, `${key}.json`)} (${o.must} MUST FIX${r.attempts.length > 1 ? `, from ${r.model} on attempt ${r.attempts.length}` : ""}${carriedNote ? `; ${carriedNote}` : ""})`);
    return { key, name, state: o.state, must: o.must, findings: o.findings, ownFindings: o.own };
  }
  if (r.cancelled) log(`  ! run cancelled: no further attempts`);
  else if (r.exhausted && r.attempts.length > 1) log(`  ! no valid review after ${r.attempts.length} attempt(s)${o.state === "BLOCK" ? "" : " — lens FAILED"}`);
  else if (r.stopped && r.attempts.length) log(`  ! stopped on ${r.class}: another model cannot fix it`);
  const leads = r.last?.leads ? { leads: r.last.leads } : {};
  if (o.state === "BLOCK") {
    log(`  → BLOCK: ${carriedNote}; the chain did not complete (${r.class})`);
    return { key, name, state: "BLOCK", must: o.must, findings: o.findings, note: `${carriedNote}; chain incomplete (${r.class})`, ...leads };
  }
  return { key, name, state: "FAILED", must: 0, note: r.last?.note || r.class,
    failure: classifyFailure({ kind: r.class }), ...leads };
}

// A chain stopped on an exhausted budget, a bad key or a pi that cannot run is
// fatal (#216 classes, #212): the lenses still queued are cancelled and never
// start, and running ones stop before their next attempt.
const pool = createSlotPool({ size: slots.slots, isFatal: isFatalChainError });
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
  return pool.schedule(({ signal }) => reviewLens(key, log, signal))
    .catch((e) => {
      const name = NAMES[key] || key;
      // This lens's own chain stopped the run: it is FAILED with that class.
      if (e instanceof LensChainError) {
        const v = lensVerdict(key, name, e.result, log);
        log(`  ! queued lenses cancelled`);
        return v;
      }
      // Cancelled by a fatal error elsewhere, or a bug in this runner: either
      // way the lens has not passed.
      if (e instanceof SlotsCancelledError) {
        log(`── ${name} ──`);
        log(`  ! not started: ${e.message}`);
        const cls = e.cause instanceof LensChainError ? e.cause.failureClass : "unknown";
        return { key, name, state: "FAILED", must: 0, note: e.message, failure: classifyFailure({ kind: cls }) };
      }
      log(`  ! ${name}: ${e.message}`);
      return { key, name, state: "FAILED", must: 0, note: e.message };
    })
    .then((v) => { finished[i] = true; flush(); return v; });
}));
// Stopped by a signal: no verdict or report for a run that was cut short. The
// reaper finishes and exits with the signal.
if (reaper.stopping) await new Promise(() => {});
const verdicts = outcomes.filter(Boolean);

// Second-model verification (#220): after every lens, while the sandbox and
// the reaper are still up. A verifier failure of any kind leaves every
// finding as it is; only a REFUTED verdict changes one (verify-findings.mjs).
// One verifier call through pi, no tools (#220, #237): {ok, text} or {ok: false, class, fatal?}.
const verifierCall = async (model, prompt) => {
  if (reaper.stopping) return { ok: false, class: "unknown", fatal: true };
  const sessionDir = privateSessionDir(repo);
  const dropSession = sessionDir ? reaper.cleanup(() => removeSessionDir(sessionDir)) : () => {};
  let res, session = "", meta;
  try {
    const started = performance.now();
    // No tools: the verifier's source is in its prompt (#220, #237).
    res = await runPi(prompt, model, sessionDir, { noTools: true });
    const elapsedMs = performance.now() - started;
    try { session = sessionDir ? readPiSessionDir(sessionDir)?.text ?? "" : ""; } catch { session = ""; }
    let usage;
    try { usage = usageFromPiSession(session); } catch { usage = usageFromPiSession(""); }
    meta = { elapsedMs, usage };
  } finally {
    removeSessionDir(sessionDir, (m) => console.error(`warning: ${m}`));
    dropSession();
  }
  // pi could not be started: no verifier can run.
  if (res.error && res.status === undefined) return { ok: false, class: classifyFailure({ code: res.error.code }).class, fatal: true, meta };
  if (res.error) return { ok: false, class: classifyFailure({ code: res.error.code }).class, meta };
  if (res.status !== 0) {
    diagnose("verifier", res.stderr);
    const cls = classifyFailure({ text: res.stderr, signal: res.signal }).class;
    return { ok: false, class: cls === "unknown" ? outcomeFromPiSession(session) || cls : cls, meta };
  }
  // pi can exit 0 after a provider error; its session then says which.
  const failed = outcomeFromPiSession(session);
  if (failed) return { ok: false, class: failed, meta };
  return { ok: true, text: res.stdout || "", meta };
};
let verification = null;
const verifyAttempts = [];
if (verify.enabled) {
  const call = verifierCall;
  const lanes = verdicts.map((v) => ({ key: v.key, name: v.name, model: v.model ?? null,
    completed: Boolean(v.completed) && v.state !== "FAILED", findings: v.findings || [],
    // Findings past the final review's own are carried from a failed attempt (#239): never verified.
    ownFindings: Number.isSafeInteger(v.ownFindings) ? v.ownFindings : 0 }));
  try {
    verification = await verifyFindings({ lanes, diff, readHead: repoHeadReader(repo), root: repo, author, chain: verifyChain,
      settings: verify, call, maxAttempts, onAttempt: (a) => verifyAttempts.push(a) });
  } catch (e) {
    console.error(`warning: second-model verification failed (${e.message}); every finding stays as it is`);
  }
  if (verification) {
    for (const [i, v] of verdicts.entries()) {
      if (!lanes[i].completed) continue;
      const lane = verification.lanes[i];
      v.findings = lane.findings;
      v.must = lane.findings.filter((f) => f.severity === "MUST FIX").length;
      v.state = laneState(lane);
    }
  }
  if (reaper.stopping) await new Promise(() => {});
}
// Claim verification (#237): after the lenses and their verification. It reads
// the lanes and never changes one: a CONTRADICTED claim is a finding of its
// own "Claim Check" lane, and nothing it does can turn a BLOCK into a PASS.
let claims = null;
const claimAttempts = [];
if (claimsOn) {
  const lanes = verdicts.map((v) => ({ key: v.key, name: v.name, model: v.model ?? null,
    completed: Boolean(v.completed) && v.state !== "FAILED", findings: v.findings || [] }));
  try {
    claims = await verifyClaims({ files: plan.files, readFile: repoReader(repo), bundle: sourceContext?.bundle() ?? null, lanes, author,
      chain: claimChain, settings: claimSettings, call: verifierCall, local: { retrieve: localRetrieve, nli: localNli }, maxAttempts,
      onAttempt: (a) => claimAttempts.push(a) });
  } catch (e) {
    console.error(`warning: claim verification failed (${e.message}); no claim was checked`);
  }
  if (claims?.local.note) console.error(claims.local.note);
  if (claims?.findings.length) {
    const must = claims.findings.filter((f) => f.severity === "MUST FIX").length;
    verdicts.push({ key: CLAIM_LANE.key, name: CLAIM_LANE.name, model: null, completed: true, findings: claims.findings, must,
      state: laneState({ completed: true, findings: claims.findings }), note: `${claims.findings.length} contradicted claim(s)` });
  }
  if (reaper.stopping) await new Promise(() => {});
}
// Every lens is done and no pi process is left: the default signal and exit
// behaviour applies from here.
reaper.uninstall();
sandbox.cleanup();
console.log(`\nDone. Findings in ${OUT}/. Review MUST FIX items before pushing.`);

// Fail closed: a MUST FIX blocks, and so does a lens whose review could not be
// read. A review nobody could parse has not passed.
for (const v of verdicts) {
  for (const a of lensAttempts.get(v.key) || []) ledger.record({ lens: v.key, lensName: v.name, reviewer: "pi", ...a });
}
// The verifier's attempts, one ledger lens per verified finding, so its cost is counted.
for (const a of verifyAttempts) ledger.record({ ...a, lens: `verify_${a.index}`, lensName: `Verifier ${a.index}`, reviewer: "pi" });
// The claim verifier's attempts, one ledger lens per checked claim (#237).
for (const a of claimAttempts) ledger.record({ ...a, lens: `claim_${a.index}`, lensName: `Claim verifier ${a.index}`, reviewer: "pi" });
console.log("\n── verdict ──");
for (const v of verdicts) {
  // A verdict from a fallback attempt says so (#254), as the report does.
  const fb = v.state === "FAILED" ? "" : fallbackLabel(ledger.forLens(v.key));
  const detail = v.state === "FAILED" ? ` (${v.note})` : ` (${v.must} MUST FIX${fb ? `; ${fb}` : ""})`;
  console.log(`  ${v.state.padEnd(6)} ${v.name}${detail}`);
}
for (const line of ledgerLines(ledger.attempts())) console.log(line);
if (verification) {
  for (const line of verificationLines(verification)) console.log(line);
  if (verification.downgraded) console.error(`warning: DOWNGRADED ${verification.downgraded} MUST FIX to SHOULD FIX on the verifier's say-so (--verify-refuted downgrade / BPR_VERIFY_REFUTED); the verdict below reflects it`);
} else if (verify.enabled) console.error("warning: second-model verification did not run; every finding is as the lenses reported it");
if (claims) for (const line of claimLines(claims)) console.log(line);
const blocked = verdicts.filter((v) => v.state !== "PASS");
// A failed lens alone is INCOMPLETE, not BLOCK — and still not a pass.
const overall = verdicts.length ? combinedVerdict(verdicts.map((v) => ({ verdict: v.state }))) : "PASS";
// Model-family coverage (#218): distinct independent families among the
// lenses that completed. A gap is reported, never enforced.
const independence = familySettings.policy === "off" ? null : {
  policy: familySettings.policy, author,
  coverage: coverage(verdicts.filter((v) => !v.independence && v.key !== CLAIM_LANE.key).map((v) => ({ lens: v.name, model: v.model ?? null, completed: Boolean(v.completed) })), author),
  blocked: verdicts.filter((v) => v.independence).map((v) => ({ lens: v.name, class: v.independence.class })),
};
if (independence) for (const line of renderIndependence(independence)) console.log(line);
if (independence?.coverage.gap) console.error(`warning: ${gapMessage(independence)} (reported, not enforced)`);
try {
  writeLocalReport(OUT, verdicts.map((v) => ({ ...v, verdict: v.state })), overall, { ledger: ledger.attempts(), independence, evidenceGaps: sourceContext?.gaps() ?? [], verification: verification?.summary ?? null, claims: claims?.summary ?? null });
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
