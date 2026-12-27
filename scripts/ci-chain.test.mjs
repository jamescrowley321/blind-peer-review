// Offline tests for the CI fallback chain (#240). No model calls and no
// network: attempts are judged from canned agent output and pi session lines,
// the GitHub client is a fake, and action.yml's `if:` expressions are evaluated
// by a small interpreter over the step list, so the gating is tested as
// shipped rather than restated.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import {
  CI_MAX_ATTEMPTS, attemptsLine, changedFromPrFiles, ciOutcome, judgeAttempt, parseModelsInput, replayChain,
  resolveCiChain, readChainAttempts, inert,
} from "./ci-chain.mjs";
import { probe, probeClass } from "./provider-check.mjs";
import { runGateStep } from "../evals/lib/harness.mjs";

const require = createRequire(import.meta.url);
const { runChainPost } = require("./parse-and-post.cjs");
const { writeChainAttempt, run: runLedger } = require("./attempt-ledger.cjs");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "ci-chain.mjs");
const ACTION = readFileSync(join(ROOT, "action.yml"), "utf8");
const LENS = "Cold Read";
const HEADING = "Cold Read — Zero-Context Adversarial Agent";
const SHA = "a".repeat(40);

const tmp = () => mkdtempSync(join(tmpdir(), "bpr-ci-chain-test-"));
const review = (findings = [], summary = "s") => JSON.stringify({ lens: LENS, summary, findings });
const must = (location = "src/app.js:2", detail = "a real bug") => ({ severity: "MUST FIX", location, detail, recommendation: "fix it" });
const should = (location = "src/app.js:2") => ({ severity: "SHOULD FIX", location, detail: "meh", recommendation: "tidy" });
// A schema failure the CI parser rejects (it tolerates extra fields): one
// finding with a severity outside the contract, next to a well-formed MUST FIX.
const schemaFail = (...findings) => JSON.stringify({ lens: LENS, summary: "s", findings: [...findings, { severity: "BLOCKER", location: "x:1", detail: "d", recommendation: "r" }] });
const envFor = (response, extra = {}) => ({ LENS_NAME: LENS, LENS_HEADING: HEADING, AGENT_RESPONSE: response, AGENT_SUCCESS: "true", FINDINGS_PATH: "", ...extra });
const session = (stopReason = "stop", errorMessage) => JSON.stringify({
  type: "message",
  message: { role: "assistant", provider: "openrouter", api: "openai-completions", model: "m/one", stopReason,
    ...(errorMessage ? { errorMessage } : {}), usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.001 } } },
}) + "\n";

// ── chain resolution ─────────────────────────────────────────────────────────

describe("resolving the chain a lens job runs", () => {
  test("models comes as the matrix's JSON array, a comma list, or empty/null", () => {
    assert.deepEqual(parseModelsInput('["a/b","c/d"]'), ["a/b", "c/d"]);
    assert.deepEqual(parseModelsInput("a/b, c/d"), ["a/b", "c/d"]);
    assert.deepEqual(parseModelsInput("null"), [], "toJSON of a missing matrix key is null: no chain");
    assert.deepEqual(parseModelsInput(""), []);
  });

  test("no chain runs `model` alone; a chain runs in order, capped at 3", () => {
    assert.deepEqual(resolveCiChain({ model: "a/b" }), { chain: ["a/b"], limit: 1, attempted: ["a/b"], warnings: [] });
    const r = resolveCiChain({ model: "a/b", models: '["a/b","c/d","e/f","g/h"]' });
    assert.deepEqual(r.attempted, ["a/b", "c/d", "e/f"]);
    assert.equal(r.limit, CI_MAX_ATTEMPTS);
    assert.match(r.warnings.join("\n"), /tries the first 3/);
    assert.equal(resolveCiChain({ model: "a/b", models: "a/b, c/d", maxAttempts: "1" }).limit, 1);
  });

  test("a model that disagrees with the chain's first is a warning, and the chain wins", () => {
    const r = resolveCiChain({ model: "google/gemini-3.8-flash", models: "a/b, c/d" });
    assert.deepEqual(r.attempted, ["a/b", "c/d"]);
    assert.match(r.warnings[0], /chain in models starts with a\/b/);
  });

  test("anything that is not a model slug fails before any step uses it", () => {
    for (const models of ['a/b, $(curl evil)', "a/b;rm -rf /", '["a/b","c d"]', "a/b,,c/d", "[not json"]) {
      assert.throws(() => resolveCiChain({ model: "a/b", models }), /models/, models);
    }
    assert.throws(() => resolveCiChain({ model: "a/b`id`" }), /model/);
    assert.throws(() => resolveCiChain({ model: "a/b", maxAttempts: "4" }), /at most 3/);
    assert.throws(() => resolveCiChain({ model: "a/b", maxAttempts: "0" }), /1 to/);
  });

  test("the resolve CLI writes one output per attempt and the chain it checks floors for", () => {
    const d = tmp();
    try {
      const out = join(d, "out");
      writeFileSync(out, "");
      const r = spawnSync(process.execPath, [SCRIPT, "resolve"], { encoding: "utf8",
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, MODEL: "a/b", MODELS: '["a/b","c/d"]' } });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(readFileSync(out, "utf8"), "model_1=a/b\nmodel_2=c/d\nmodel_3=\nlimit=2\nchain=a/b,c/d\n");
      const bad = spawnSync(process.execPath, [SCRIPT, "resolve"], { encoding: "utf8",
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, MODEL: "a/b", MODELS: "a/b, x\ny=z" } });
      assert.equal(bad.status, 1, "a newline in a model id must not reach GITHUB_OUTPUT");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

// ── judging one attempt ──────────────────────────────────────────────────────

describe("judging an attempt (validate, posts nothing)", () => {
  const judge = (o) => judgeAttempt({ attempt: 1, limit: 3, model: "m/one", ...o });

  test("a valid review is final: class ok, no advance", () => {
    const r = judge({ env: envFor(review([should()])) });
    assert.equal(r.class, "ok");
    assert.equal(r.advance, false);
    assert.deepEqual(r.review.findings, [should()]);
  });

  test("a valid MUST FIX is final too: never retried for a PASS", () => {
    const r = judge({ env: envFor(review([must()])) });
    assert.equal(r.class, "ok");
    assert.equal(r.advance, false);
  });

  test("output that is not a review is invalid_output and moves on", () => {
    const r = judge({ env: envFor("I could not do it."), sessionText: session() });
    assert.equal(r.class, "invalid_output");
    assert.equal(r.advance, true);
  });

  test("a provider error in the session is provider_error and moves on", () => {
    const r = judge({ env: envFor(""), sessionText: session("error", "503 Service Unavailable"), piOutcome: "failure" });
    assert.equal(r.class, "provider_error");
    assert.equal(r.advance, true);
  });

  test("quota and auth stop the chain, whichever attempt hits them", () => {
    assert.deepEqual([judge({ probeClass: "quota", env: envFor("") }).advance, judge({ probeClass: "auth", env: envFor("") }).advance], [false, false]);
    const q = judge({ env: envFor(""), sessionText: session("error", "402 Payment Required: insufficient credits") });
    assert.equal(q.class, "quota");
    assert.equal(q.advance, false);
  });

  test("a 404 from the provider check skips this model and moves on", () => {
    const r = judge({ probeClass: "provider_error", env: envFor(review([])) });
    assert.equal(r.class, "provider_error", "the agent did not run, so its (absent) output is not read");
    assert.equal(r.advance, true);
  });

  test("the last attempt never advances", () => {
    assert.equal(judgeAttempt({ attempt: 3, limit: 3, model: "m/x", env: envFor("nope") }).advance, false);
    assert.equal(judgeAttempt({ attempt: 1, limit: 1, model: "m/x", env: envFor("nope") }).advance, false);
  });

  test("a schema failure keeps its well-formed MUST FIX findings to carry", () => {
    const bad = JSON.stringify({ lens: LENS, summary: "s", findings: [must(), { severity: "BLOCKER", location: "x:1", detail: "d", recommendation: "r" }] });
    const r = judge({ env: envFor(bad), sessionText: session() });
    assert.equal(r.class, "invalid_output");
    assert.deepEqual(r.carried, [must()]);
  });

  test("the attempt's own findings file is read, not another attempt's", () => {
    const d = tmp();
    try {
      const f = join(d, "adversarial-findings-2.json");
      writeFileSync(f, review([should("src/b.js:3")]));
      const r = judgeAttempt({ attempt: 2, limit: 3, model: "m/two", env: envFor("", { FINDINGS_PATH: f }) });
      assert.equal(r.class, "ok");
      assert.equal(r.review.findings[0].location, "src/b.js:3");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  test("the provider check maps 402/401/403 to a stop and 404 to the next model", () => {
    assert.deepEqual(probeClass({ ok: true }), { class: "ok", run: true });
    assert.deepEqual(probeClass({ ok: false, fatal: false, status: 429 }), { class: "ok", run: true }, "transient: the agent tries");
    assert.deepEqual(probeClass({ ok: false, fatal: true, status: 402 }), { class: "quota", run: false });
    assert.deepEqual(probeClass({ ok: false, fatal: true, status: 401 }), { class: "auth", run: false });
    assert.deepEqual(probeClass({ ok: false, fatal: true, status: 403 }), { class: "auth", run: false });
    assert.deepEqual(probeClass({ ok: false, fatal: true, status: 404 }), { class: "provider_error", run: false });
    assert.deepEqual(probeClass({ ok: false, fatal: false, status: 503 }, { strict: true }), { class: "provider_error", run: false },
      "require_successful_probe: a non-success skips this model, and the chain moves on");
    assert.deepEqual(probeClass({ ok: false, fatal: true, reason: "provider routing configuration could not be verified" }), { class: "provider_error", run: false });
  });
});

// ── the final outcome: #239's rules, replayed ────────────────────────────────

const rec = (attempt, model, o) => judgeAttempt({ attempt, limit: 3, model, ...o });
const CHANGED = changedFromPrFiles([{ filename: "src/app.js", status: "modified", patch: "@@ -1,3 +1,4 @@\n a\n+b\n c\n d" }]);

describe("the chain's outcome (replayed through runLensChain and lensOutcome)", () => {
  test("provider error, then a valid PASS: the PASS is the result", async () => {
    const records = [rec(1, "m/one", { env: envFor(""), sessionText: session("error", "503") }), rec(2, "m/two", { env: envFor(review([])) })];
    const r = await replayChain(records, { chain: ["m/one", "m/two"], limit: 2 });
    const o = ciOutcome(r, CHANGED);
    assert.equal(o.state, "PASS");
    assert.equal(r.model, "m/two");
    assert.equal(attemptsLine(r), "m/one (provider_error) > m/two (ok)");
  });

  test("a later PASS never clears a carried MUST FIX inside the change", async () => {
    const bad = schemaFail(must("src/app.js:2"));
    const records = [rec(1, "m/one", { env: envFor(bad), sessionText: session() }), rec(2, "m/two", { env: envFor(review([])) })];
    assert.equal(records[0].class, "invalid_output");
    const o = ciOutcome(await replayChain(records, { chain: ["m/one", "m/two"], limit: 2 }), CHANGED);
    assert.equal(o.state, "BLOCK");
    assert.equal(o.must, 1);
    assert.equal(o.incomplete, false);
  });

  test("a carried MUST FIX outside the change keeps its severity, marked [UNVERIFIED LOCATION] (#201, as locally)", async () => {
    const bad = JSON.stringify({ lens: LENS, summary: "s", findings: [must("src/other.js:99"), { severity: "X" }] });
    const records = [rec(1, "m/one", { env: envFor(bad), sessionText: session() }), rec(2, "m/two", { env: envFor(review([])) })];
    const r = await replayChain(records, { chain: ["m/one", "m/two"], limit: 2 });
    const o = ciOutcome(r, CHANGED);
    assert.equal(o.state, "BLOCK", "a later PASS cannot clear it, wherever it points");
    assert.match(o.findings[0].detail, /^\[UNVERIFIED LOCATION: outside-changed-lines\] /);
    const unknown = ciOutcome(r, null);
    assert.equal(unknown.state, "BLOCK", "unknown files: losing a blocker is the failure to avoid");
    assert.doesNotMatch(unknown.findings[0].detail, /UNVERIFIED/, "with no files nothing is judged");
  });

  test("a file GitHub sent no patch for counts as changed on every line", () => {
    const m = changedFromPrFiles([{ filename: "big.bin", status: "modified" }]);
    assert.deepEqual(m.get("big.bin"), [[1, Number.MAX_SAFE_INTEGER]]);
  });

  test("quota stops the chain: FAILED, never a PASS, and no later model ran", async () => {
    const records = [rec(1, "m/one", { probeClass: "quota", env: envFor("") })];
    const r = await replayChain(records, { chain: ["m/one", "m/two"], limit: 2 });
    assert.equal(r.fatal, true);
    assert.equal(r.attempts.length, 1);
    assert.equal(ciOutcome(r, CHANGED).state, "FAILED");
  });

  test("an exhausted chain with a carried MUST FIX BLOCKs, marked incomplete", async () => {
    const bad = schemaFail(must());
    const records = [rec(1, "m/one", { env: envFor(bad), sessionText: session() }), rec(2, "m/two", { env: envFor("prose"), sessionText: session() })];
    const o = ciOutcome(await replayChain(records, { chain: ["m/one", "m/two"], limit: 2 }), CHANGED);
    assert.equal(o.state, "BLOCK");
    assert.equal(o.incomplete, true);
  });

  test("a missing record (a step that never ran) stops the chain there", async () => {
    const records = [rec(1, "m/one", { env: envFor("prose"), sessionText: session() })];
    const r = await replayChain(records, { chain: ["m/one", "m/two"], limit: 2 });
    assert.equal(r.stopped, true);
    assert.equal(ciOutcome(r, CHANGED).state, "FAILED");
  });
});

// ── the post step: one review, for the final outcome ─────────────────────────

function fakeGitHub({ files = [{ filename: "src/app.js", status: "modified", patch: "@@ -1,3 +1,4 @@\n a\n+b\n c\n d" }] } = {}) {
  const calls = { createReview: [] };
  const reviews = [];
  const listFiles = async () => ({ data: files });
  const listReviews = async () => ({ data: reviews });
  const listComments = async () => ({ data: [] });
  const listReviewComments = async () => ({ data: [] });
  const github = {
    paginate: async (fn) => (await fn()).data,
    graphql: async () => ({}),
    rest: {
      pulls: {
        listFiles, listReviews, listReviewComments, get: async () => ({ data: { head: { sha: SHA } } }),
        createReview: async (args) => {
          calls.createReview.push(args);
          const r = { id: reviews.length + 1, submitted_at: "2026-01-01T00:00:00Z", commit_id: args.commit_id, body: args.body, state: args.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED", user: { login: "github-actions[bot]" } };
          reviews.push(r);
          return { data: r };
        },
        dismissReview: async () => ({}),
      },
      issues: { listComments, deleteComment: async () => ({}) },
    },
  };
  return { github, calls };
}
const fakeCore = () => {
  const c = { failed: null, infos: [], warnings: [] };
  return Object.assign(c, { setFailed: (m) => { c.failed = m; }, info: (m) => c.infos.push(m), warning: (m) => c.warnings.push(m) });
};
const context = { repo: { owner: "o", repo: "r" }, payload: { pull_request: { number: 7, head: { sha: SHA } } } };

async function post(records, { chain, limit = chain.length, env = {} } = {}) {
  const d = tmp();
  try {
    for (const r of records) writeChainAttempt(d, r);
    const core = fakeCore();
    const { github, calls } = fakeGitHub();
    await runChainPost({ core, github, context, env: { LENS_NAME: LENS, LENS_HEADING: HEADING, PR_NUMBER: "7", CHAIN: chain.join(","), LIMIT: String(limit), CHAIN_DIR: d, DISMISS_SUPERSEDED: "false", CLEANUP_AGENT_COMMENTS: "false", ...env } });
    return { core, calls };
  } finally { rmSync(d, { recursive: true, force: true }); }
}

describe("posting the final outcome (runChainPost)", () => {
  test("first model fails with a provider error: ONE review is posted, the fallback's", async () => {
    const { core, calls } = await post([
      rec(1, "m/one", { env: envFor(""), sessionText: session("error", "502 Bad Gateway") }),
      rec(2, "m/two", { env: envFor(review([should()], "fine")) }),
    ], { chain: ["m/one", "m/two"] });
    assert.equal(core.failed, null);
    assert.equal(calls.createReview.length, 1);
    assert.equal(calls.createReview[0].event, "COMMENT");
    assert.match(calls.createReview[0].body, /Reviewed by m\/two, attempt 2 of the fallback chain \(m\/one \(provider_error\) &gt; m\/two \(ok\)\)|Reviewed by m\/two, attempt 2/);
  });

  test("a carried MUST FIX turns the fallback's PASS into REQUEST_CHANGES", async () => {
    const bad = schemaFail(must());
    const { calls } = await post([
      rec(1, "m/one", { env: envFor(bad), sessionText: session() }),
      rec(2, "m/two", { env: envFor(review([])) }),
    ], { chain: ["m/one", "m/two"] });
    assert.equal(calls.createReview.length, 1);
    assert.equal(calls.createReview[0].event, "REQUEST_CHANGES");
    assert.match(calls.createReview[0].body, /MUST FIX carried from attempt 1/);
  });

  test("every model fails: nothing is posted and the job fails naming each attempt", async () => {
    const { core, calls } = await post([
      rec(1, "m/one", { env: envFor("prose"), sessionText: session() }),
      rec(2, "m/two", { env: envFor(""), sessionText: session("error", "timed out") }),
    ], { chain: ["m/one", "m/two"] });
    assert.equal(calls.createReview.length, 0);
    assert.match(core.failed, /m\/one \(invalid_output\) > m\/two \(timeout\)/);
  });

  test("quota: nothing is posted, and the failure says re-running will not help", async () => {
    const { core, calls } = await post([rec(1, "m/one", { probeClass: "quota", env: envFor("") })], { chain: ["m/one", "m/two"] });
    assert.equal(calls.createReview.length, 0);
    assert.match(core.failed, /stopped on quota.*re-running will not help/);
  });

  test("an incomplete chain with a carried MUST FIX posts the BLOCK and fails the job", async () => {
    const bad = schemaFail(must());
    const { core, calls } = await post([
      rec(1, "m/one", { env: envFor(bad), sessionText: session() }),
      rec(2, "m/two", { probeClass: "auth", env: envFor("") }),
    ], { chain: ["m/one", "m/two"] });
    assert.equal(calls.createReview.length, 1);
    assert.equal(calls.createReview[0].event, "REQUEST_CHANGES");
    assert.match(core.failed, /did not complete.*1 carried MUST FIX/);
  });

  test("a last model the provider check refused (404) does not advise a re-run", async () => {
    const { core, calls } = await post([rec(1, "m/one", { probeClass: "provider_error", probeStatus: "404", env: envFor("") })], { chain: ["m/one"] });
    assert.equal(calls.createReview.length, 0);
    assert.match(core.failed, /unavailable to this account \(404\).*Re-running will not help/);
    assert.doesNotMatch(core.failed, /Re-run this job to retry/);
  });

  test("a carried MUST FIX outside the PR's files is posted with exactly one [UNVERIFIED LOCATION] mark", async () => {
    const { calls } = await post([
      rec(1, "m/one", { env: envFor(schemaFail(must("src/other.js:99"))), sessionText: session() }),
      rec(2, "m/two", { env: envFor(review([])) }),
    ], { chain: ["m/one", "m/two"] });
    const [posted] = require("./findings-report.cjs").parseReview(calls.createReview[0].body);
    assert.equal(posted.detail, "[UNVERIFIED LOCATION: outside-changed-lines] a real bug");
  });

  test("the same out-of-diff MUST FIX from a failed attempt and the valid one is posted once and counted once", async () => {
    const same = must("src/other.js:99");
    const records = [rec(1, "m/one", { env: envFor(schemaFail(same)), sessionText: session() }), rec(2, "m/two", { env: envFor(review([same])) })];
    const o = ciOutcome(await replayChain(records, { chain: ["m/one", "m/two"], limit: 2 }), CHANGED);
    assert.equal(o.must, 1);
    assert.equal(o.findings.length, 1);
    // The ledger rows say which attempt raised a MUST FIX, for the gate's label.
    assert.deepEqual(records.map((r) => r.ledger.mustFix), [1, 1]);
    assert.equal(rec(1, "m/one", { env: envFor(review([])) }).ledger.mustFix, 0);
    const { calls } = await post(records, { chain: ["m/one", "m/two"] });
    const posted = require("./findings-report.cjs").parseReview(calls.createReview[0].body);
    assert.equal(posted.filter((f) => f.severity === "MUST FIX").length, 1, calls.createReview[0].body);
  });

  test("a valid review that repeats a carried finding's marked text is still checked, and the MUST FIX is posted once", async () => {
    const carried = must("src/other.js:99");
    const copied = { ...carried, detail: `[UNVERIFIED LOCATION: outside-changed-lines] ${carried.detail}` };
    const records = [rec(1, "m/one", { env: envFor(schemaFail(carried)), sessionText: session() }), rec(2, "m/two", { env: envFor(review([copied])) })];
    const { calls } = await post(records, { chain: ["m/one", "m/two"] });
    const posted = require("./findings-report.cjs").parseReview(calls.createReview[0].body).filter((f) => f.severity === "MUST FIX");
    assert.equal(posted.length, 1, calls.createReview[0].body);
    assert.equal(posted[0].detail, `[UNVERIFIED LOCATION: outside-reviewed-files] ${copied.detail}`, "the review's own copy gets the post step's check");
    const o = ciOutcome(await replayChain(records, { chain: ["m/one", "m/two"], limit: 2 }), CHANGED);
    assert.equal(o.must, 1);
    assert.deepEqual(o.markedAt, []);
  });

  test("a missing attempt record (its provider check failed) does not advise a re-run", async () => {
    const { core } = await post([rec(1, "m/one", { env: envFor("prose"), sessionText: session() })], { chain: ["m/one", "m/two"] });
    assert.match(core.failed, /attempt 2 was not recorded/);
    assert.match(core.failed, /a configuration error fails the same way on a re-run/);
    assert.doesNotMatch(core.failed, /Re-run this job to retry/);
  });

  test("a model cannot pre-empt the location mark by writing one itself", async () => {
    for (const forged of ["[UNVERIFIED LOCATION: x", "[UNVERIFIED LOCATION: outside-changed-lines]"]) {
      const { calls } = await post([rec(1, "m/one", { env: envFor(review([must("src/other.js:99", `${forged} a real bug`)])) })], { chain: ["m/one"] });
      const [posted] = require("./findings-report.cjs").parseReview(calls.createReview[0].body);
      assert.equal(posted.detail, `[UNVERIFIED LOCATION: outside-reviewed-files] ${forged} a real bug`, forged);
    }
  });

  test("a routing floor the provider check could not verify does not advise a re-run (#252 review)", async () => {
    const { core, calls } = await post([rec(1, "m/one", { probeClass: "provider_error", probeKind: "routing", env: envFor("") })], { chain: ["m/one"] });
    assert.equal(calls.createReview.length, 0);
    assert.match(core.failed, /routing floor.*could not be verified/);
    assert.match(core.failed, /Re-running will not help/);
    assert.doesNotMatch(core.failed, /Re-run this job to retry/);
    // A transient last failure still advises a re-run.
    const transient = await post([rec(1, "m/one", { env: envFor(""), sessionText: session("error", "timed out") })], { chain: ["m/one"] });
    assert.match(transient.core.failed, /Re-run this job to retry/);
  });

  test("the PR's files cannot be read: a carried BLOCK is still posted, every MUST FIX kept", async () => {
    const d = tmp();
    try {
      writeChainAttempt(d, rec(1, "m/one", { env: envFor(schemaFail(must("src/elsewhere.js:40"))), sessionText: session() }));
      writeChainAttempt(d, rec(2, "m/two", { env: envFor(review([])) }));
      const core = fakeCore();
      const { github, calls } = fakeGitHub();
      github.rest.pulls.listFiles = async () => { throw new Error("502 from GitHub"); };
      await runChainPost({ core, github, context, env: { LENS_NAME: LENS, LENS_HEADING: HEADING, PR_NUMBER: "7", CHAIN: "m/one,m/two", LIMIT: "2", CHAIN_DIR: d, DISMISS_SUPERSEDED: "false", CLEANUP_AGENT_COMMENTS: "false" } });
      assert.equal(calls.createReview.length, 1, core.failed || "");
      assert.equal(calls.createReview[0].event, "REQUEST_CHANGES");
      assert.deepEqual(calls.createReview[0].comments, []);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  // advisory_only (#203): the chain's one posted review is a COMMENT with no
  // inline threads, and a merge gate still blocks on its MUST FIX, carried ones
  // included.
  test("advisory_only: the final outcome posts COMMENT, and the gate still blocks on a carried MUST FIX", async () => {
    const { core, calls } = await post([
      rec(1, "m/one", { env: envFor(schemaFail(must())), sessionText: session() }),
      rec(2, "m/two", { env: envFor(review([])) }),
    ], { chain: ["m/one", "m/two"], env: { ADVISORY_ONLY: "true" } });
    assert.equal(core.failed, null);
    assert.equal(calls.createReview.length, 1);
    const posted = calls.createReview[0];
    assert.equal(posted.event, "COMMENT");
    assert.deepEqual(posted.comments, []);
    assert.match(posted.body, /Advisory only/);
    const onPr = { id: 1, commit_id: SHA, state: "COMMENTED", submitted_at: "2026-01-01T00:00:00Z", user: { login: "github-actions[bot]" }, body: posted.body };
    const gate = await runGateStep({ expected: [LENS], reviews: [onPr], headSha: SHA });
    assert.equal(gate.passed, false, "advisory_only turned a carried MUST FIX into a passing gate");
    assert.match(gate.failed, /MUST FIX/);
  });

  test("advisory_only: an incomplete chain's carried BLOCK posts COMMENT, still fails the job and the gate", async () => {
    const { core, calls } = await post([
      rec(1, "m/one", { env: envFor(schemaFail(must())), sessionText: session() }),
      rec(2, "m/two", { probeClass: "auth", env: envFor("") }),
    ], { chain: ["m/one", "m/two"], env: { ADVISORY_ONLY: "true" } });
    assert.equal(calls.createReview[0].event, "COMMENT");
    assert.match(core.failed, /did not complete/);
    const onPr = { id: 1, commit_id: SHA, state: "COMMENTED", submitted_at: "2026-01-01T00:00:00Z", user: { login: "github-actions[bot]" }, body: calls.createReview[0].body };
    assert.equal((await runGateStep({ expected: [LENS], reviews: [onPr], headSha: SHA })).passed, false);
  });

  test("advisory_only: a fallback PASS posts COMMENT and passes the gate; an invalid value posts nothing", async () => {
    const ok = await post([
      rec(1, "m/one", { env: envFor(""), sessionText: session("error", "503") }),
      rec(2, "m/two", { env: envFor(review([should()])) }),
    ], { chain: ["m/one", "m/two"], env: { ADVISORY_ONLY: "true" } });
    assert.equal(ok.calls.createReview[0].event, "COMMENT");
    const onPr = { id: 1, commit_id: SHA, state: "COMMENTED", submitted_at: "2026-01-01T00:00:00Z", user: { login: "github-actions[bot]" }, body: ok.calls.createReview[0].body };
    const gate = await runGateStep({ expected: [LENS], reviews: [onPr], headSha: SHA });
    assert.equal(gate.passed, true, gate.failed);
    for (const v of ["yes", "", "tru"]) {
      const bad = await post([rec(1, "m/one", { env: envFor(review([must()])) })], { chain: ["m/one"], env: { ADVISORY_ONLY: v } });
      assert.equal(bad.calls.createReview.length, 0, v);
      assert.match(bad.core.failed, /advisory_only/);
    }
  });

  test("advisory_only off: a carried MUST FIX still requests changes", async () => {
    const { calls } = await post([
      rec(1, "m/one", { env: envFor(schemaFail(must())), sessionText: session() }),
      rec(2, "m/two", { env: envFor(review([])) }),
    ], { chain: ["m/one", "m/two"], env: { ADVISORY_ONLY: "false" } });
    assert.equal(calls.createReview[0].event, "REQUEST_CHANGES");
  });

  test("no record at all fails the job without posting", async () => {
    const { core, calls } = await post([], { chain: ["m/one"] });
    assert.equal(calls.createReview.length, 0);
    assert.match(core.failed, /no attempt was recorded/);
  });
});

// ── the ledger: every attempt ────────────────────────────────────────────────

test("the ledger artifact has one row per attempt, in order, with its outcome", async () => {
  const d = tmp();
  try {
    const chainDir = join(d, "chain"), ledgerDir = join(d, "ledger");
    writeChainAttempt(chainDir, rec(1, "m/one", { probeClass: "provider_error", env: envFor("") }));
    writeChainAttempt(chainDir, rec(2, "m/two", { env: envFor("prose"), sessionText: session() }));
    writeChainAttempt(chainDir, rec(3, "m/three", { env: envFor(review([])), sessionText: session() }));
    assert.deepEqual(readChainAttempts(chainDir).map((r) => r.attempt), [1, 2, 3]);
    const core = { warning: (m) => assert.fail(m), summary: { addRaw() { return this; }, async write() {} } };
    await runLedger({ core, env: { LENS_KEY: "cold_read", LENS_NAME: LENS, CHAIN_DIR: chainDir, LEDGER_DIR: ledgerDir, HEAD_SHA: SHA, POST_OUTCOME: "success" } });
    const doc = JSON.parse(readFileSync(join(ledgerDir, "cold_read.json"), "utf8"));
    assert.deepEqual(doc.attempts.map((a) => [a.attempt, a.requestedModel, a.outcome]),
      [[1, "m/one", "provider_error"], [2, "m/two", "invalid_output"], [3, "m/three", "ok"]]);
    assert.equal(doc.headSha, SHA);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("a final attempt that validated but was not posted is not ok in the ledger", async () => {
  const d = tmp();
  try {
    const chainDir = join(d, "chain"), ledgerDir = join(d, "ledger");
    writeChainAttempt(chainDir, rec(1, "m/one", { env: envFor(review([])) }));
    const core = { warning: (m) => assert.fail(m), summary: { addRaw() { return this; }, async write() {} } };
    await runLedger({ core, env: { LENS_KEY: "cold_read", LENS_NAME: LENS, CHAIN_DIR: chainDir, LEDGER_DIR: ledgerDir, HEAD_SHA: SHA, POST_OUTCOME: "failure" } });
    const doc = JSON.parse(readFileSync(join(ledgerDir, "cold_read.json"), "utf8"));
    assert.deepEqual(doc.attempts.map((a) => a.outcome), ["unknown"]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("the validate CLI writes its record and the outputs the next attempt is gated on", () => {
  const d = tmp();
  try {
    const out = join(d, "out");
    writeFileSync(out, "");
    const run = (env) => spawnSync(process.execPath, [SCRIPT, "validate"], { encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, CHAIN_DIR: join(d, "chain"), LENS_NAME: LENS, LENS_HEADING: HEADING, LIMIT: "3", ...env } });
    let r = run({ ATTEMPT: "1", MODEL: "m/one", PROBE_CLASS: "ok", AGENT_RESPONSE: "not a review" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = run({ ATTEMPT: "2", MODEL: "m/two", PROBE_CLASS: "ok", AGENT_RESPONSE: review([]) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(out, "utf8"), "class=invalid_output\nadvance=true\nclass=ok\nadvance=false\n");
    assert.ok(existsSync(join(d, "chain", "attempt-1.json")) && existsSync(join(d, "chain", "attempt-2.json")));
    assert.equal(run({ ATTEMPT: "1", MODEL: "bad model", PROBE_CLASS: "ok" }).status, 1, "a model that is not a slug is refused");
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("the models.json step checks the floor of every model the chain may run", () => {
  const d = tmp();
  try {
    const config = JSON.stringify({ providers: { openrouter: { modelOverrides: { "a/b": { compat: { openRouterRouting: { data_collection: "deny" } } } } } } });
    const run = (env) => spawnSync(process.execPath, [join(ROOT, "scripts", "models-config.mjs")], { encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: d, MODELS_CONFIG: config, MODEL: "a/b", ...env } });
    assert.equal(run({}).status, 0, "the first model alone is floored");
    const r = run({ CHAIN: "a/b,c/d" });
    assert.equal(r.status, 1, "an unfloored fallback fails the step before any attempt");
    assert.match(r.stdout, /::error::.*c\/d/);
    assert.equal(run({ CHAIN: "a/b,c/d", ALLOW_UNFLOORED_MODEL: "true" }).status, 0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("model text in a parse reason cannot become a workflow command on the validate step's stdout", () => {
  const d = tmp();
  try {
    const out = join(d, "out");
    writeFileSync(out, "");
    const evil = JSON.stringify({ lens: "x\n::add-mask::MUST FIX\n::stop-commands::zz\r\n::error::pwned %0A", summary: "s", findings: [] });
    const r = spawnSync(process.execPath, [SCRIPT, "validate"], { encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, CHAIN_DIR: join(d, "chain"), LENS_NAME: LENS, LENS_HEADING: HEADING, LIMIT: "2",
        ATTEMPT: "1", MODEL: "m/one", PROBE_CLASS: "ok", AGENT_RESPONSE: evil } });
    assert.equal(r.status, 0, r.stderr);
    const commands = r.stdout.split(/\r?\n/).filter((l) => /^\s*::/.test(l));
    assert.deepEqual(commands, [], "no stdout line may start a workflow command");
    assert.match(r.stdout, /%0A/, "the newline is escaped, not dropped");
    assert.equal(readFileSync(out, "utf8"), "class=invalid_output\nadvance=true\n");
    assert.equal(inert("a::b%\n"), "a: :b%25%0A");
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("resolve starts the chain clean: no record or findings file from an earlier lens step survives", () => {
  const d = tmp();
  try {
    const chainDir = join(d, "bpr-chain");
    writeChainAttempt(chainDir, rec(2, "m/old", { env: envFor(review([])) }));
    writeFileSync(join(d, "adversarial-findings-2.json"), review([must()]));
    const out = join(d, "out");
    writeFileSync(out, "");
    const r = spawnSync(process.execPath, [SCRIPT, "resolve"], { encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, MODEL: "a/b", CHAIN_DIR: chainDir, RUNNER_TEMP: d } });
    assert.equal(r.status, 0, r.stdout);
    assert.deepEqual(readChainAttempts(chainDir), []);
    assert.equal(existsSync(join(d, "adversarial-findings-2.json")), false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ── action.yml: the unrolled steps and their gating, as shipped ──────────────

/** The composite's steps: name, id, if, uses, continue-on-error, env and with keys, run. Indentation-based. */
function actionSteps(yml) {
  const lines = yml.split("\n");
  const at = lines.findIndex((l) => l === "  steps:");
  const steps = [];
  let cur = null, section = null, block = null;
  for (const l of lines.slice(at + 1)) {
    if (/^    - name: /.test(l)) { cur = { name: l.slice(12).trim(), env: {}, with: {} }; steps.push(cur); section = null; block = null; continue; }
    if (!cur || /^\s*#/.test(l) || !l.trim()) continue;
    const top = l.match(/^      ([a-z-]+):\s?(.*)$/);
    if (top) {
      section = null; block = null;
      const [, k, v] = top;
      if (k === "env" || k === "with") { section = k; continue; }
      cur[k] = v.trim();
      if (v.trim() === "|") { block = { target: cur, key: k, indent: /^        / }; cur[k] = ""; }
      continue;
    }
    if (block && block.indent.test(l)) { block.target[block.key] += l.trim() + "\n"; continue; }
    const kv = section && l.match(/^        ([A-Za-z_][A-Za-z0-9_-]*):\s?(.*)$/);
    if (kv) {
      block = null;
      cur[section][kv[1]] = kv[2].trim();
      if (kv[2].trim() === "|") { cur[section][kv[1]] = ""; block = { target: cur[section], key: kv[1], indent: /^          / }; }
    }
  }
  return steps;
}

/**
 * Evaluate a GitHub `if:` over a fake context. Supports what action.yml uses:
 * contexts, '…' literals, == != && || ! ( ), always() cancelled() success()
 * failure(). An expression with no status function gets the implicit
 * success() &&, as Actions does.
 */
function evalIf(expr, { lookup, failed, cancelled = false }) {
  if (expr === undefined) expr = "success()";
  const status = /\b(always|cancelled|success|failure)\(\)/.test(expr);
  let js = expr
    .replace(/\b(inputs|steps|env|github|runner)\.[A-Za-z0-9_.-]+/g, (m) => `__get(${JSON.stringify(m)})`)
    .replace(/!=/g, "\u0001").replace(/==/g, "===").replace(/\u0001/g, "!==");
  if (!status) js = `success() && (${js})`;
  // eslint-disable-next-line no-new-func
  const fn = new Function("__get", "always", "cancelled", "success", "failure", `return Boolean(${js});`);
  return fn(lookup, () => true, () => cancelled, () => !failed && !cancelled, () => failed);
}

/**
 * Walk the lens-mode steps in order. `scenario[n]` sets attempt n:
 * { probe: "ok"|"quota"|…, response: agent text, session: pi JSONL, piFails }.
 * The validate steps run the REAL judgeAttempt, so the gating sees the real
 * `advance`.
 */
function simulate(scenario, { model = "m/one", models = '["m/one","m/two","m/three"]' } = {}) {
  const steps = actionSteps(ACTION);
  const chain = resolveCiChain({ model, models });
  const outputs = {}, outcomes = {};
  const ran = [];
  let failed = false;
  const inputs = { mode: "lens", models, model };
  const lookup = (path) => {
    const p = path.split(".");
    if (p[0] === "inputs") return inputs[p[1]] ?? "";
    if (p[0] === "steps") return p[2] === "outcome" ? (outcomes[p[1]] ?? "") : (outputs[p[1]]?.[p[3]] ?? "");
    return "";
  };
  for (const s of steps) {
    if (!evalIf(s.if, { lookup, failed })) { if (s.id) outcomes[s.id] = "skipped"; continue; }
    ran.push(s.id || s.name);
    const m = (s.id || "").match(/^(probe|pi|validate)_(\d)$/);
    if (s.id === "chain") {
      outputs.chain = { limit: String(chain.limit), chain: chain.attempted.join(",") };
      chain.attempted.forEach((x, i) => { outputs.chain[`model_${i + 1}`] = x; });
      for (let i = chain.attempted.length; i < 3; i++) outputs.chain[`model_${i + 1}`] = "";
    } else if (m && m[1] === "probe") {
      if (scenario[m[2]]?.probeCrashes) { outcomes[s.id] = "failure"; failed = true; outputs[s.id] = {}; continue; }
      const c = scenario[m[2]]?.probe ?? "ok";
      outputs[s.id] = { class: c, run: ["ok"].includes(c) ? "true" : "false" };
    } else if (m && m[1] === "pi") {
      const fails = Boolean(scenario[m[2]]?.piFails);
      outcomes[s.id] = fails ? "failure" : "success";
      if (fails && s["continue-on-error"] !== "true") failed = true;
      outputs[s.id] = { response: scenario[m[2]]?.response ?? "" };
    } else if (m && m[1] === "validate") {
      const n = Number(m[2]);
      const r = judgeAttempt({ attempt: n, limit: chain.limit, model: chain.attempted[n - 1],
        // As the CLI reads it: an unset PROBE_CLASS is "unknown".
        probeClass: outputs[`probe_${n}`]?.class || "unknown", piOutcome: outcomes[`pi_${n}`], sessionText: scenario[n]?.session ?? "",
        env: envFor(outputs[`pi_${n}`]?.response ?? "") });
      outputs[s.id] = { class: r.class, advance: r.advance ? "true" : "false" };
    }
    if (s.id && !outcomes[s.id]) outcomes[s.id] = "success";
  }
  return ran;
}
const attemptSteps = (ran) => ran.filter((x) => /^(probe|pi|validate)_\d$/.test(x));

describe("action.yml gating (the shipped if: expressions, evaluated)", () => {
  test("first attempt valid: attempts 2 and 3 never run, the review is posted once", () => {
    const ran = simulate({ 1: { response: review([]) } });
    assert.deepEqual(attemptSteps(ran), ["probe_1", "pi_1", "validate_1"]);
    assert.equal(ran.filter((x) => x === "post").length, 1);
  });

  test("first model fails with a provider error (agent step fails): the fallback runs, then stops", () => {
    const ran = simulate({ 1: { piFails: true, session: session("error", "503 Service Unavailable") }, 2: { response: review([]) } });
    assert.deepEqual(attemptSteps(ran), ["probe_1", "pi_1", "validate_1", "probe_2", "pi_2", "validate_2"]);
    assert.ok(ran.includes("post"));
  });

  test("a 404 at the provider check skips that agent run and moves to the next model", () => {
    const ran = simulate({ 1: { probe: "provider_error" }, 2: { response: "prose" , session: session() }, 3: { response: review([]) } });
    assert.deepEqual(attemptSteps(ran), ["probe_1", "validate_1", "probe_2", "pi_2", "validate_2", "probe_3", "pi_3", "validate_3"]);
  });

  test("quota or auth at any attempt stops the chain: no later attempt step runs", () => {
    for (const c of ["quota", "auth"]) {
      assert.deepEqual(attemptSteps(simulate({ 1: { probe: c } })), ["probe_1", "validate_1"], c);
      assert.deepEqual(attemptSteps(simulate({ 1: { response: "x", session: session() }, 2: { probe: c } })),
        ["probe_1", "pi_1", "validate_1", "probe_2", "validate_2"], c);
    }
  });

  test("a crashed provider check stops the chain at every attempt, not only the first (#252 review)", () => {
    assert.deepEqual(attemptSteps(simulate({ 1: { probeCrashes: true } })), ["probe_1"]);
    assert.deepEqual(attemptSteps(simulate({ 1: { response: "x", session: session() }, 2: { probeCrashes: true } })),
      ["probe_1", "pi_1", "validate_1", "probe_2"], "attempt 2's crash is not judged as unknown and advanced past");
    assert.deepEqual(attemptSteps(simulate({ 1: { response: "x", session: session() }, 2: { response: "x", session: session() }, 3: { probeCrashes: true } })),
      ["probe_1", "pi_1", "validate_1", "probe_2", "pi_2", "validate_2", "probe_3"]);
  });

  test("a chain of one runs one attempt, however it fails", () => {
    const ran = simulate({ 1: { response: "prose", session: session() } }, { model: "m/one", models: "null" });
    assert.deepEqual(attemptSteps(ran), ["probe_1", "pi_1", "validate_1"]);
  });

  test("three failures exhaust the chain at three attempts", () => {
    const bad = { response: "prose", session: session() };
    const ran = simulate({ 1: bad, 2: bad, 3: bad }, { models: '["m/one","m/two","m/three","m/four"]' });
    assert.equal(attemptSteps(ran).length, 9);
  });
});

describe("action.yml: the unrolled attempts stay pinned and injection-free", () => {
  const steps = actionSteps(ACTION);
  const byId = Object.fromEntries(steps.filter((s) => s.id).map((s) => [s.id, s]));

  test(`exactly ${CI_MAX_ATTEMPTS} agent steps, all on the same full-SHA pin, each on its chain output and own findings file`, () => {
    const pis = steps.filter((s) => /shaftoe\/pi-coding-agent-action@/.test(s.uses || ""));
    assert.deepEqual(pis.map((s) => s.id), ["pi_1", "pi_2", "pi_3"]);
    const pins = new Set(pis.map((s) => s.uses.match(/@(\S+)/)[1]));
    assert.equal(pins.size, 1);
    assert.match([...pins][0], /^[0-9a-f]{40}$/);
    for (const [i, s] of pis.entries()) {
      const n = i + 1;
      assert.equal(s["continue-on-error"], "true", `${s.id}: a failed attempt must not fail the job before the chain decides`);
      assert.equal(s.with.model, `\${{ steps.chain.outputs.model_${n} }}`);
      assert.equal(s.env.ADVERSARIAL_FINDINGS_PATH, `\${{ runner.temp }}/adversarial-findings-${n}.json`);
      assert.equal(byId[`validate_${n}`].env.FINDINGS_PATH, s.env.ADVERSARIAL_FINDINGS_PATH, "validate reads its own attempt's file");
      assert.equal(byId[`probe_${n}`].env.LENS_MODEL, `\${{ steps.chain.outputs.model_${n} }}`, "the provider check runs per attempt, on its model");
    }
  });

  test("every uses: in action.yml is pinned to a full commit SHA", () => {
    for (const s of steps.filter((x) => x.uses)) assert.match(s.uses, /@[0-9a-f]{40}(\s|$)/, s.name);
  });

  test("every validate step is gated on its own provider check having succeeded", () => {
    for (const n of [1, 2, 3]) assert.match(byId[`validate_${n}`].if, new RegExp(`steps\\.probe_${n}\\.outcome == 'success'`), `validate_${n}`);
  });

  test("each validate step reads its own provider check's kind (routing)", () => {
    for (const n of [1, 2, 3]) assert.equal(byId[`validate_${n}`].env.PROBE_KIND, `\${{ steps.probe_${n}.outputs.kind }}`, `validate_${n}`);
  });

  test("each attempt's provider check clears that attempt's findings file, before its agent runs", () => {
    for (const n of [1, 2, 3]) {
      assert.equal(byId[`probe_${n}`].env.FINDINGS_PATH, byId[`pi_${n}`].env.ADVERSARIAL_FINDINGS_PATH, `probe_${n}`);
    }
  });

  test("the ledger step is given the chain's attempt limit", () => {
    const ledger = steps.find((s) => s.name === "Record attempt ledger");
    assert.equal(ledger.env.LIMIT, "${{ steps.chain.outputs.limit }}");
  });

  test("attempt N+1 is gated on attempt N's validated advance output", () => {
    for (const n of [2, 3]) {
      for (const id of [`probe_${n}`, `pi_${n}`, `validate_${n}`]) {
        assert.match(byId[id].if, new RegExp(`steps\\.validate_${n - 1}\\.outputs\\.advance == 'true'`), id);
        assert.match(byId[id].if, /!cancelled\(\)/, `${id}: a failed earlier attempt must not skip it`);
      }
      assert.match(byId[`pi_${n}`].if, new RegExp(`steps\\.probe_${n}\\.outputs\\.run == 'true'`));
    }
  });

  test("no run: line interpolates an expression other than github.action_path", () => {
    for (const s of steps.filter((x) => x.run !== undefined)) {
      const exprs = [...String(s.run).matchAll(/\$\{\{(.*?)\}\}/g)].map((m) => m[1].trim());
      for (const e of exprs) assert.equal(e, "github.action_path", `${s.name}: run: interpolates ${e}`);
    }
  });

  test("the post step passes advisory_only; no attempt step posts or reads it", () => {
    assert.equal(byId.post.env.ADVISORY_ONLY, "${{ inputs.advisory_only }}");
  });

  test("model ids reach the attempt steps only from the chain step's outputs", () => {
    for (const s of steps.filter((x) => /^(probe|pi|validate)_\d$/.test(x.id || ""))) {
      const text = JSON.stringify(s);
      assert.doesNotMatch(text, /inputs\.models?\b|matrix\./, s.id);
    }
    assert.equal(byId.chain.env.MODELS, "${{ inputs.models }}", "the chain is read from env, validated, then exported");
    assert.equal(byId.chain.env.CHAIN_DIR, byId.validate_1.env.CHAIN_DIR, "resolve clears the same chain dir the attempts write");
    assert.match(byId.chain.run, /ci-chain\.mjs" resolve$/);
  });

  test("the validate steps cannot post: shell steps with no token; only the post step posts", () => {
    for (const n of [1, 2, 3]) {
      const v = byId[`validate_${n}`];
      assert.equal(v.shell, "bash");
      assert.equal(v.uses, undefined);
      assert.doesNotMatch(JSON.stringify(v.env), /github_token|GITHUB_TOKEN/);
    }
    const posters = steps.filter((s) => /parse-and-post\.cjs/.test(s.with.script || ""));
    assert.deepEqual(posters.map((s) => s.id), ["post"]);
    const order = steps.map((s) => s.id);
    assert.ok(order.indexOf("post") > order.indexOf("validate_3"), "post runs after every attempt");
  });

  test("floors: models.json is checked for every chain entry; the ledger reads every attempt", () => {
    const write = steps.find((s) => s.name.startsWith("Write pi models.json"));
    assert.equal(write.env.CHAIN, "${{ steps.chain.outputs.chain }}");
    const order = steps.map((s) => s.name);
    assert.ok(order.indexOf("Resolve the fallback chain") < order.indexOf(write.name));
    const ledger = steps.find((s) => s.name === "Record attempt ledger");
    assert.equal(ledger.env.CHAIN_DIR, byId.validate_1.env.CHAIN_DIR);
  });

  test("the example caller passes the matrix entry's chain to mode=lens", () => {
    const example = readFileSync(join(ROOT, "examples", "caller-workflow.yml"), "utf8");
    assert.match(example, /^\s+models: \$\{\{ toJSON\(matrix\.models\) \}\}\s*$/m);
  });
});

// ── provider-check.mjs in a chain (PROBE_CHAIN=true), offline ────────────────

describe("provider-check.mjs in a fallback-chain attempt", () => {
  const PROBE = join(ROOT, "scripts", "provider-check.mjs");
  // No OPENROUTER_API_KEY: the check stops before any network call.
  const run = (env) => {
    const d = tmp();
    const out = join(d, "out");
    writeFileSync(out, "");
    const r = spawnSync(process.execPath, [PROBE], { encoding: "utf8",
      env: { PATH: process.env.PATH, PROBE_CHAIN: "true", LENS_MODEL: "m/one", GITHUB_OUTPUT: out, ...env(d) } });
    const outputs = Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split("=")));
    rmSync(d, { recursive: true, force: true });
    return { ...r, outputs };
  };

  test("require_successful_probe must be exactly true or false: a typo fails the step, it is never non-strict", () => {
    for (const v of ["True", "yes", "1", "TRUE", " true", "on"]) {
      const r = run(() => ({ REQUIRE_SUCCESSFUL_PROBE: v }));
      assert.notEqual(r.status, 0, v);
      assert.match(r.stdout + r.stderr, /require_successful_probe must be true or false/, v);
      assert.notEqual(r.outputs.run, "true", `${v}: the agent must not run`);
    }
    for (const v of ["true", "false", ""]) {
      const r = run(() => ({ REQUIRE_SUCCESSFUL_PROBE: v }));
      assert.equal(r.status, 0, `${v}: ${r.stdout}${r.stderr}`);
      assert.equal(r.outputs.class, "auth", "then the missing key is reported as before");
    }
  });

  test("the attempt's findings file is removed before anything else, so no earlier write can be read as this attempt's", () => {
    const d = tmp();
    try {
      const f = join(d, "adversarial-findings-2.json");
      writeFileSync(f, review([must()]));
      const r = run(() => ({ FINDINGS_PATH: f }));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(existsSync(f), false);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  test("a routing floor that misses the model: probe() says routing, before any network call", async () => {
    const floor = JSON.stringify({ providers: { openrouter: { modelOverrides: { "m/other": { compat: { openRouterRouting: { zdr: true, data_collection: "deny" } } } } } } });
    const r = await probe({ model: "m/one", key: "k", modelsConfig: floor, fetchImpl: () => assert.fail("no network call") });
    assert.equal(r.routing, true);
    assert.deepEqual(probeClass(r), { class: "provider_error", run: false });
  });

  test("a findings path that cannot be cleared fails the step", () => {
    const r = run((d) => ({ FINDINGS_PATH: d }));
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /findings file/);
  });
});
