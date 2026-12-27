// ci-chain.mjs — the per-lens fallback chain in a CI lens job (#240).
//
// Locally a chain is a loop (lens-chain.mjs runLensChain). In CI the pi agent
// is a SHA-pinned third-party `uses:` step, which a composite action cannot
// loop over, so action.yml unrolls CI_MAX_ATTEMPTS copies of it:
//
//   Resolve the fallback chain   resolve  -> model_1..model_3, limit, chain
//   per attempt N (1..3), each gated on attempt N-1's validated `advance`:
//     Check the provider (N)     provider-check.mjs  -> class, run
//     Run adversarial lens (N)   shaftoe/pi-coding-agent-action, if run == 'true'
//     Validate lens output (N)   validate -> <CHAIN_DIR>/attempt-N.json, class, advance
//   Post the lens review         parse-and-post.cjs runChainPost: replays the
//                                records through runLensChain, applies
//                                lensOutcome, posts once
//   Record attempt ledger        one ledger row per record
//
// The rules are #239's, not a copy of them: which classes advance and which
// stop (ADVANCE_CLASSES / FATAL_CLASSES), the first valid review is final, and
// a MUST FIX carried from a failed attempt is never cleared by a later PASS
// (lensOutcome). The validate step only says whether the next attempt may run;
// the post step replays the records through runLensChain itself, so the
// result cannot disagree with the local runners.
//
// Every model id reaches a step through an output of `resolve`, and every one
// passed parseModelChain's slug allowlist (no spaces, quotes or shell syntax)
// first. Nothing here is interpolated into a `run:` line.

import { appendFileSync, existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { ADVANCE_CLASSES, FATAL_CLASSES, lensOutcome, parseModelChain, resolveMaxAttempts, runLensChain, LensChainError } from "./lens-chain.mjs";
import { changedLines, markOutsideDiff } from "./review-output.mjs";

const require = createRequire(import.meta.url);
const { parseAgentReview } = require("./parse-and-post.cjs");
const { FAILURE_CLASSES, salvageLeads } = require("./reviewer-failure.cjs");
const { usageFromPiSession, outcomeFromPiSession, readChainAttempts, writeChainAttempt } = require("./attempt-ledger.cjs");
const { applyFamilyPolicy, authorFromJson, parsePolicy } = require("./model-family.cjs");

/** How many attempt steps action.yml unrolls. */
export const CI_MAX_ATTEMPTS = 3;
const MAX_SESSION_BYTES = 64 * 1024 * 1024;

/**
 * The `models` input: the matrix entry's chain. A JSON array (what
 * `toJSON(matrix.models)` gives), a comma list, or empty / `null` (the entry
 * has no chain).
 */
export function parseModelsInput(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s === "null") return [];
  if (s.startsWith("[")) {
    let v;
    try { v = JSON.parse(s); } catch { throw new Error("models is not a JSON array or a comma-separated list of model slugs"); }
    return parseModelChain(v, "models");
  }
  return parseModelChain(s, "models");
}

/**
 * The chain one CI lens job runs.
 * @returns {{chain: string[], limit: number, attempted: string[], warnings: string[]}}
 */
export function resolveCiChain({ model = "", models = "", maxAttempts = "" } = {}) {
  const warnings = [];
  const single = parseModelChain(String(model ?? ""), "model");
  if (single.length > 1) throw new Error("model names one model; put a fallback chain in `models` (the matrix entry's models)");
  const listed = parseModelsInput(models);
  const chain = listed.length ? listed : single;
  if (!chain.length) throw new Error("no model to run: set `model` (the matrix entry's model)");
  if (listed.length && single.length && single[0] !== listed[0]) {
    warnings.push(`model is ${single[0]} but the chain in models starts with ${listed[0]}; the lens runs the chain`);
  }
  const flag = String(maxAttempts ?? "").trim();
  const { maxAttempts: max } = resolveMaxAttempts({ flag: flag || null, env: {} });
  if (max > CI_MAX_ATTEMPTS) throw new Error(`max_attempts is ${max}, but a CI lens job runs at most ${CI_MAX_ATTEMPTS} attempts`);
  const limit = Math.min(chain.length, max);
  if (chain.length > limit) warnings.push(`the chain names ${chain.length} models; this job tries the first ${limit}`);
  return { chain, limit, attempted: chain.slice(0, limit), warnings };
}

/**
 * The resolved chain under model-family independence (#218). `policy` and
 * `author` come from the "Resolve the author's model family" step, which reads
 * only workflow inputs and the PR's provenance (additive only). Under require
 * a same-family or unverified entry is skipped; with none left the lens runs
 * nothing and `blocked` names the class. warn and off run the chain as is.
 */
export function applyCiFamilyPolicy(resolved, { policy = "", author = "", maxAttempts = "" } = {}) {
  const p = parsePolicy(policy, "family_policy");
  const f = applyFamilyPolicy(resolved.chain, authorFromJson(author), { policy: p });
  const warnings = [...resolved.warnings, ...f.warnings];
  if (p !== "require") return { ...resolved, warnings, policy: p, skipped: [], blocked: null };
  const flag = String(maxAttempts ?? "").trim();
  const { maxAttempts: max } = resolveMaxAttempts({ flag: flag || null, env: {} });
  const limit = Math.min(f.run.length, max, CI_MAX_ATTEMPTS);
  return { chain: f.run, limit, attempted: f.run.slice(0, limit), warnings, policy: p, skipped: f.skipped, blocked: f.blocked };
}

const quiet = { info() {}, warning() {} };

/**
 * Judge one attempt without posting anything.
 *
 * @param {object} a
 * @param {number} a.attempt          1-based
 * @param {number} a.limit            attempts this job may make
 * @param {string} a.model            the model this attempt asked for
 * @param {string} [a.probeClass]     the provider check's class; anything but "ok" means pi did not run
 * @param {string} [a.probeKind]      the provider check's kind: "routing" when this model's routing
 *                                    floor could not be verified (a configuration error)
 * @param {string} [a.piOutcome]      steps.pi_N.outcome
 * @param {string} [a.sessionText]    the attempt's pi session JSONL
 * @param {object} a.env              LENS_NAME, LENS_HEADING, AGENT_RESPONSE, AGENT_SUCCESS, FINDINGS_PATH for parseAgentReview
 * @returns {{attempt, model, class, advance: boolean, review?: {summary, findings}, carried: object[], leads: object[], why?: string, ledger: object}}
 */
export function judgeAttempt({ attempt, limit, model, probeClass = "ok", probeStatus = "", probeKind = "", piOutcome = "", sessionText = "", durationSeconds = "", env, core = quiet }) {
  const usage = usageFromPiSession(sessionText);
  const raw = String(durationSeconds ?? "").trim();
  const seconds = raw ? Number(raw) : NaN;
  const elapsedMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
  let cls, review, why, carried = [], leads = [], permanent = false;
  if (probeClass && probeClass !== "ok") {
    cls = FAILURE_CLASSES.includes(probeClass) ? probeClass : "unknown";
    // Both are this account's or this config's state, not a passing fault:
    // the same attempt fails the same way on a re-run.
    permanent = probeStatus === "404" || probeKind === "routing";
    const detail = probeStatus === "404" ? ": the model is unavailable to this account (404)"
      : probeKind === "routing" ? ": the model's routing floor in models_config could not be verified" : "";
    why = `the provider check failed (${cls}${detail}), so the agent did not run`;
  } else {
    const got = parseAgentReview({ core, env });
    if (got.ok) {
      cls = "ok";
      review = { summary: got.summary, findings: got.findings };
    } else {
      why = got.why;
      // The session says why the call failed; output that did not validate is
      // invalid output; nothing at all is unknown. Same rule as the ledger.
      const hadOutput = Boolean(String(env.AGENT_RESPONSE ?? "").trim()) || Boolean(env.FINDINGS_PATH && existsSync(env.FINDINGS_PATH));
      cls = outcomeFromPiSession(sessionText) ||
        (hadOutput || (usage.calls && piOutcome === "success") ? "invalid_output" : "unknown");
      leads = salvageLeads(got.parsed);
      // Every well-formed MUST FIX is kept here; the post step, which has the
      // PR's files, drops the ones outside the change before carrying them.
      carried = leads.filter((f) => f.severity === "MUST FIX");
    }
  }
  const advance = cls !== "ok" && ADVANCE_CLASSES.has(cls) && attempt < limit;
  return {
    attempt, model, class: cls, advance, ...(review ? { review } : {}), carried, leads, ...(why ? { why } : {}), ...(permanent ? { permanent } : {}),
    // MUST FIX findings this attempt raised (its review's, or the ones it
    // carries), so the gate can credit a carried BLOCK to this attempt.
    ledger: { requestedModel: model, usage, elapsedMs, outcome: cls,
      mustFix: review ? review.findings.filter((f) => f?.severity === "MUST FIX").length : carried.length },
  };
}

/**
 * Replay the recorded attempts through runLensChain, so the CI result follows
 * exactly the rules the local runners follow. A missing record (a step that
 * never ran or crashed) stops the chain there.
 * @returns the runLensChain result (a fatal stop's LensChainError.result included, with `fatal: true`)
 */
export async function replayChain(records, { chain, limit }) {
  const byN = new Map(records.map((r) => [r.attempt, r]));
  const models = chain && chain.length ? chain : records.map((r) => r.model);
  const attempt = async (model, n) => {
    const r = byN.get(n);
    if (!r || r.model !== model) return { ok: false, class: "unknown", stop: true, why: `attempt ${n} was not recorded: a step of that attempt failed before it was judged (see its log)` };
    if (r.class === "ok") return { ok: true, value: r.review };
    return { ok: false, class: r.class, carried: r.carried, why: r.why, permanent: Boolean(r.permanent) };
  };
  try {
    return await runLensChain({ chain: models, maxAttempts: limit || models.length, attempt });
  } catch (e) {
    if (e instanceof LensChainError) return { ...e.result, fatal: true };
    throw e;
  }
}

/**
 * The PR's changed lines, from pulls.listFiles, in changedLines' shape. A file
 * GitHub sends no patch for (binary, or too large) counts as changed on every
 * line, so a MUST FIX on it is never dropped for lack of a hunk.
 */
export function changedFromPrFiles(files) {
  const parts = [];
  const whole = [];
  for (const f of files || []) {
    if (!f || typeof f.filename !== "string") continue;
    if (!f.patch) { whole.push(f.filename); continue; }
    const removed = f.status === "removed";
    const added = f.status === "added";
    const oldName = f.previous_filename || f.filename;
    parts.push(`diff --git a/${oldName} b/${f.filename}`,
      `--- ${added ? "/dev/null" : `a/${oldName}`}`, `+++ ${removed ? "/dev/null" : `b/${f.filename}`}`, f.patch);
  }
  const map = changedLines(parts.join("\n")) || new Map();
  for (const name of whole) map.set(name, [[1, Number.MAX_SAFE_INTEGER]]);
  return map;
}

/**
 * The lens's final state: the replayed chain with every carried MUST FIX
 * kept, one outside the change marked `[UNVERIFIED LOCATION:
 * outside-changed-lines]` with its severity unchanged (#201, the local rule),
 * then lensOutcome. `changed` null (the PR's files could not be read) judges
 * no location and marks none.
 */
export function ciOutcome(result, changed, { root } = {}) {
  // Duplicates are removed on the unmarked findings first: a MUST FIX the
  // valid review repeats word for word is one finding, posted and counted once.
  const o = lensOutcome(result, (v) => v.findings);
  const own = result.ok ? (result.value?.findings || []).length : 0;
  // Then the carried findings that survive (after the review's own) are
  // marked when outside the change. The review's own findings follow CI's
  // rule: the post step checks their repository location (#206).
  const ownFindings = o.findings.slice(0, own);
  const extra = o.findings.slice(own);
  const m = changed ? markOutsideDiff(extra, changed, { root }) : { findings: extra, outside: [] };
  // A marked carried finding that now reads exactly like one of the review's
  // own (the model copied the mark) is the same finding: the review's copy is
  // kept, and the post step checks its location as it does any other.
  const ownIds = new Set(ownFindings.map(findingIdentity));
  const markedIdx = new Set(m.outside.map((x) => x.index));
  const kept = m.findings.map((f, i) => ({ f, marked: markedIdx.has(i) })).filter(({ f, marked }) => !(marked && ownIds.has(findingIdentity(f))));
  const findings = [...ownFindings, ...kept.map((k) => k.f)];
  // The positions in `findings` of the carried findings marked here, so the
  // post step does not mark them a second time (postReview's `premarked`).
  // Positions, never text: the text is the model's.
  const markedAt = kept.flatMap((k, i) => (k.marked ? [own + i] : []));
  const must = findings.filter((f) => f && f.severity === "MUST FIX").length;
  return { ...o, findings, must, result, markedAt };
}

/** A finding's identity over its four contract fields (lensOutcome's dedup key). */
export const findingIdentity = (f) => JSON.stringify([f.severity, f.location, f.detail, f.recommendation]);

/** The attempts as one line: `a/b (provider_error) > c/d (ok)`. */
export const attemptsLine = (result) => (result.attempts || []).map((a) => `${a.model} (${a.outcome})`).join(" > ");

/** The chain was stopped by a class no other model can fix. */
export const stoppedFatally = (result) => Boolean(result.fatal) || FATAL_CLASSES.has(result.class);

function readSession(p) {
  if (!p) return "";
  try {
    const st = lstatSync(p);
    return st.isFile() && st.size <= MAX_SESSION_BYTES ? readFileSync(p, "utf8") : "";
  } catch { return ""; }
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

/**
 * Text for this step's stdout that cannot be read as a workflow command. The
 * parse reasons can quote model output (an emitted lens name, a severity), and
 * the runner treats a stdout line starting with `::` as a command (add-mask,
 * stop-commands, error annotations). Escaped as @actions/core escapes command
 * data, then every `::` broken, so it stays one inert line.
 */
export function inert(m) {
  return String(m ?? "").replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/::/g, ": :");
}

const actionsCore = {
  info: (m) => console.log(inert(m)),
  warning: (m) => console.log(`::warning::${inert(m)}`),
};

// CLI: `node ci-chain.mjs resolve` and `node ci-chain.mjs validate`, from action.yml.
if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  const env = process.env;
  try {
    if (cmd === "resolve") {
      // A fresh chain for this lens job: no record or findings file left by an
      // earlier mode=lens step in the same job can be read as this one's.
      if (env.CHAIN_DIR) rmSync(env.CHAIN_DIR, { recursive: true, force: true });
      for (let n = 1; n <= CI_MAX_ATTEMPTS; n++) if (env.RUNNER_TEMP) rmSync(join(env.RUNNER_TEMP, `adversarial-findings-${n}.json`), { force: true });
      const r = applyCiFamilyPolicy(resolveCiChain({ model: env.MODEL, models: env.MODELS, maxAttempts: env.MAX_ATTEMPTS }),
        { policy: env.FAMILY_POLICY, author: env.AUTHOR, maxAttempts: env.MAX_ATTEMPTS });
      for (const w of r.warnings) console.log(`::warning::${inert(w)}`);
      for (let n = 1; n <= CI_MAX_ATTEMPTS; n++) setOutput(`model_${n}`, r.attempted[n - 1] || "");
      setOutput("limit", String(r.limit));
      setOutput("chain", r.attempted.join(","));
      // Only when blocked (an unset output reads empty). Model ids (slug
      // allowlist) and family names only: one safe output line each.
      if (r.blocked) {
        setOutput("independence_block", r.blocked.class);
        setOutput("independence_reason", inert(r.blocked.reason));
        console.log(`::error::family_policy require: ${inert(r.blocked.reason)}`);
      } else console.log(`Lens chain: ${r.attempted.join(" > ")} (at most ${r.limit} attempt(s))`);
    } else if (cmd === "validate") {
      const attempt = Number(env.ATTEMPT);
      const limit = Number(env.LIMIT);
      if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > CI_MAX_ATTEMPTS) throw new Error("ATTEMPT must be 1..3");
      if (!env.CHAIN_DIR) throw new Error("CHAIN_DIR is not set");
      const model = parseModelChain(String(env.MODEL ?? ""), "model")[0];
      if (!model) throw new Error(`attempt ${attempt} has no model`);
      const rec = judgeAttempt({
        attempt, limit: Number.isSafeInteger(limit) ? limit : attempt, model,
        probeClass: env.PROBE_CLASS || "unknown", probeStatus: /^\d{3}$/.test(env.PROBE_STATUS || "") ? env.PROBE_STATUS : "",
        probeKind: env.PROBE_KIND === "routing" ? "routing" : "", piOutcome: env.PI_OUTCOME,
        sessionText: readSession(env.SESSION_JSONL_PATH), durationSeconds: env.DURATION_SECONDS,
        env, core: actionsCore,
      });
      writeChainAttempt(env.CHAIN_DIR, rec);
      setOutput("class", rec.class);
      setOutput("advance", rec.advance ? "true" : "false");
      const verdict = rec.class === "ok" ? "a valid review; the chain stops here" :
        rec.advance ? "the chain moves to the next model" :
        FATAL_CLASSES.has(rec.class) ? "no other model can fix this; the chain stops" : "no attempts left";
      console.log(`Attempt ${attempt} (${model}): ${rec.class} — ${verdict}.`);
      if (rec.why && rec.class !== "ok") console.log(`  ${inert(rec.why)}`);
    } else {
      throw new Error(`unknown command ${JSON.stringify(cmd)} (expected resolve or validate)`);
    }
  } catch (e) {
    console.log(`::error::${inert(e.message)}`);
    process.exit(1);
  }
}

export { readChainAttempts };
