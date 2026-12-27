// Attempt ledger (#213): requested vs served model, latency, cost, outcome.
// Offline: stub pi binaries and fixtures shaped like pi's own session JSONL.
//
// Where each fixture field comes from (pi 1.10.0, installed under
// ~/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/):
//   * session entries `{"type":"message", ..., "message": AssistantMessage}` and
//     `{"type":"usage", kind, provider, model, usage}`:
//       pi-coding-agent/docs/session-format.md (SessionMessageEntry, UsageEntry)
//   * AssistantMessage.{provider, api, model, responseModel, usage, stopReason,
//     errorMessage}: pi-coding-agent/docs/message-types.md
//   * `responseModel` is set only when the provider's `model` differs from the
//     requested id: pi-coding-agent/dist/bundle/chunks/openai-completions-*.js
//     (`chunk.model !== model.id && (output.responseModel ||= chunk.model)`)
//   * usage.cost.total + usage.cost.totalFromProvider (true = billed cost the
//     provider reported, false/absent = catalogue estimate):
//       pi-ai/dist/types.d.ts (Usage.cost) and pi-ai/dist/utils/openrouter-cost.js
//   * `--mode json` emits the same AssistantMessage in `message_end` events:
//       pi-coding-agent/docs/json.md
// Account-specific values (session ids, cwd, response ids) are placeholders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, chmodSync, statSync, realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeCore, makeGithub, makeContext, botReview, HEAD_SHA } from "../evals/lib/harness.mjs";

const require = createRequire(import.meta.url);
const ledgerTools = require("./attempt-ledger.cjs");
const { OUTCOMES, COST_SOURCES, usageFromPiSession, outcomeFromPiSession, readPiSessionDir, createLedger, normalizeAttempt, summarizeLedger, readLedgerDir, privateSessionDir, fallbackLabel, writeChainAttempt } = ledgerTools;
const { buildReport, renderReport, renderReview } = require("./findings-report.cjs");
const { FAILURE_CLASSES } = require("./reviewer-failure.cjs");
const gate = require("./gate.cjs");

const REQUESTED = "deepseek/deepseek-v4-flash";
const usage = ({ total = 0.000123, fromProvider = true, input = 1200, output = 40 } = {}) => ({
  input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
  cost: { input: 0.0001, output: 0.00002, cacheRead: 0, cacheWrite: 0, total, ...(fromProvider === "absent" ? {} : { totalFromProvider: fromProvider }) },
});
const assistant = ({ model = REQUESTED, responseModel, u = usage(), stopReason = "stop", errorMessage } = {}) => ({
  type: "message", id: "b2c3d4e5", parentId: "a1b2c3d4", timestamp: "2026-12-26T00:00:02.000Z",
  message: { role: "assistant", content: [{ type: "text", text: "RAW_MODEL_TEXT_SENTINEL" }], api: "openai-completions", provider: "openrouter",
    model, ...(responseModel ? { responseModel } : {}), responseId: "gen-REDACTED", usage: u, stopReason, ...(errorMessage ? { errorMessage } : {}), timestamp: 1798243202000 },
});
const header = { type: "session", version: 3, id: "00000000-0000-0000-0000-000000000000", timestamp: "2026-12-26T00:00:00.000Z", cwd: "/redacted" };
const user = { type: "message", id: "a1b2c3d4", parentId: null, timestamp: "2026-12-26T00:00:01.000Z", message: { role: "user", content: "review", timestamp: 1798243201000 } };
const jsonl = (...entries) => entries.map((e) => JSON.stringify(e)).join("\n") + "\n";

// ── reading pi's session ──

test("served model and reported cost come from pi's session entries", () => {
  const u = usageFromPiSession(jsonl(header, user, assistant(), assistant({ u: usage({ total: 0.0002 }) })));
  assert.equal(u.servedModel, REQUESTED, "no responseModel means pi saw the requested id");
  assert.equal(u.provider, "openrouter");
  assert.equal(u.api, "openai-completions");
  assert.equal(u.calls, 2);
  assert.equal(u.cost.source, "reported");
  assert.ok(Math.abs(u.cost.usd - 0.000323) < 1e-12);
  assert.equal(u.tokens.input, 2400);
  assert.equal(u.endpoint, null, "pi does not record OpenRouter's upstream provider");
});

test("responseModel is the served model when the provider routed elsewhere", () => {
  const u = usageFromPiSession(jsonl(header, assistant({ responseModel: "deepseek/deepseek-v4-flash-20261201" })));
  assert.equal(u.servedModel, "deepseek/deepseek-v4-flash-20261201");
  assert.deepEqual(u.servedModels, ["deepseek/deepseek-v4-flash-20261201"]);
});

test("cost is labelled estimate when pi priced it from the catalogue", () => {
  const u = usageFromPiSession(jsonl(header, assistant({ u: usage({ fromProvider: false, total: 0.004 }) })));
  assert.deepEqual(u.cost, { usd: 0.004, source: "estimate" });
  const absent = usageFromPiSession(jsonl(header, assistant({ u: usage({ fromProvider: "absent", total: 0.004 }) })));
  assert.equal(absent.cost.source, "estimate", "absent totalFromProvider means a catalogue estimate");
});

test("missing cost is unknown, never zero", () => {
  // A catalogue with no price makes pi write total 0 that the provider did not report.
  for (const text of ["", "not json\n", jsonl(header, user), jsonl(header, assistant({ u: usage({ fromProvider: false, total: 0 }) })),
    jsonl(header, assistant({ u: { input: 1, output: 1, totalTokens: 2 } })), jsonl(header, assistant(), assistant({ u: usage({ fromProvider: false, total: 0 }) }))]) {
    const u = usageFromPiSession(text);
    assert.equal(u.cost.source, "unknown", text);
    assert.equal(u.cost.usd, null, "unknown cost must be null, not 0");
  }
  // A provider-reported 0 (a free model) is a real 0.
  assert.deepEqual(usageFromPiSession(jsonl(header, assistant({ u: usage({ total: 0 }) }))).cost, { usd: 0, source: "reported" });
});

test("mixed reported and estimated calls are an estimate", () => {
  const u = usageFromPiSession(jsonl(header, assistant(), assistant({ u: usage({ fromProvider: false, total: 0.001 }) })));
  assert.equal(u.cost.source, "estimate");
});

test("usage entries (cache warming) count toward cost; --mode json message_end events are read too", () => {
  const warm = { type: "usage", id: "f6g7h8i9", parentId: "b2c3d4e5", timestamp: "2026-12-26T00:00:03.000Z", kind: "cache_warm", provider: "openrouter", model: REQUESTED, usage: usage({ total: 0.0001 }) };
  const u = usageFromPiSession(jsonl(header, assistant(), warm));
  assert.ok(Math.abs(u.cost.usd - 0.000223) < 1e-12);
  const events = jsonl(header, { type: "message_end", message: assistant().message }, { type: "turn_end", message: assistant().message, toolResults: [] },
    { type: "agent_end", messages: [assistant().message] });
  assert.equal(usageFromPiSession(events).calls, 1, "turn_end and agent_end repeat message_end; count it once");
});

test("a provider error in the session is classified, and its text never comes back", () => {
  const err = assistant({ stopReason: "error", errorMessage: "402 RAW_PROVIDER_SENTINEL Insufficient credits", u: usage({ total: 0, fromProvider: false, input: 0, output: 0 }) });
  assert.equal(outcomeFromPiSession(jsonl(header, err)), "quota");
  assert.equal(outcomeFromPiSession(jsonl(header, assistant())), null, "a clean session has no failure");
  assert.equal(outcomeFromPiSession(jsonl(header, assistant({ stopReason: "aborted" }))), "timeout");
  assert.doesNotMatch(JSON.stringify(usageFromPiSession(jsonl(header, err))), /SENTINEL/);
});

test("readPiSessionDir reads the session pi wrote under --session-dir, and tolerates none", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bpr-ledger-sess-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(readPiSessionDir(join(dir, "absent")), null);
  assert.equal(readPiSessionDir(dir), null);
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "nested", "2026-12-26T00-00-00-000Z_0000.jsonl"), jsonl(header, assistant()));
  assert.equal(readPiSessionDir(dir).text.includes('"assistant"'), true);
});

// ── the ledger ──

test("a ledger records N attempts per lens, numbered per lens", () => {
  const ledger = createLedger();
  const a1 = ledger.record({ lens: "security", lensName: "Security Review", reviewer: "pi", requestedModel: REQUESTED, elapsedMs: 1200.4, outcome: "rate_limit" });
  const a2 = ledger.record({ lens: "security", lensName: "Security Review", reviewer: "pi", requestedModel: "z-ai/glm-5.2", elapsedMs: 900, outcome: "ok",
    usage: usageFromPiSession(jsonl(header, assistant({ model: "z-ai/glm-5.2" }))) });
  const b1 = ledger.record({ lens: "red_team", lensName: "Red Team", reviewer: "pi", requestedModel: REQUESTED, elapsedMs: 10, outcome: "ok" });
  assert.deepEqual([a1.attempt, a2.attempt, b1.attempt], [1, 2, 1]);
  assert.equal(a1.elapsedMs, 1200);
  assert.equal(ledger.attempts().length, 3);
  assert.equal(ledger.forLens("security").length, 2);
  assert.equal(a1.cost.source, "unknown");
  assert.equal(a1.cost.usd, null);
  assert.equal(a1.servedModel, null);
  assert.equal(a1.mismatch, null, "no served model means a mismatch cannot be judged");
  assert.equal(a2.mismatch, false);
});

test("a served model that differs from the requested one is flagged", () => {
  const ledger = createLedger();
  const a = ledger.record({ lens: "security", lensName: "Security Review", reviewer: "pi", requestedModel: REQUESTED, elapsedMs: 5, outcome: "ok",
    usage: usageFromPiSession(jsonl(header, assistant({ responseModel: "other/fallback-model" }))) });
  assert.equal(a.mismatch, true);
  const totals = summarizeLedger(ledger.attempts());
  assert.equal(totals.mismatches, 1);
});

test("outcome is ok or a #216 failure class; anything else is unknown", () => {
  assert.deepEqual([...OUTCOMES], ["ok", ...FAILURE_CLASSES]);
  assert.deepEqual([...COST_SOURCES], ["reported", "estimate", "unknown"]);
  assert.ok(Object.isFrozen(OUTCOMES) && Object.isFrozen(COST_SOURCES));
  assert.equal(normalizeAttempt({ outcome: "exploded" }).outcome, "unknown");
  assert.equal(normalizeAttempt({ outcome: "timeout" }).outcome, "timeout");
});

test("normalizeAttempt keeps no raw text: model ids are allowlisted, numbers must be finite", () => {
  const a = normalizeAttempt({
    lens: "security", lensName: "Security Review", reviewer: "pi", requestedModel: "x/y", servedModel: "<img src=x onerror=alert(1)> RAW_PROVIDER_SENTINEL",
    provider: "openrouter\n| injected |", elapsedMs: "NaN", cost: { usd: -1, source: "reported" }, body: "RAW_PROVIDER_SENTINEL", errorMessage: "RAW_PROVIDER_SENTINEL",
  });
  assert.equal(a.servedModel, null);
  assert.equal(a.provider, null);
  assert.equal(a.elapsedMs, null);
  assert.deepEqual(a.cost, { usd: null, source: "unknown" }, "an invalid reported cost is unknown, not 0");
  assert.doesNotMatch(JSON.stringify(a), /SENTINEL|injected|onerror/);
  assert.equal(normalizeAttempt({ lens: "../../etc", lensName: "x" }).lens, null);
});

// ── where the ledger appears ──

test("the summary shows the ledger as a collapsed table, with mismatch and unknown cost visible", () => {
  const ledger = createLedger();
  ledger.record({ lens: "security", lensName: "Security Review", reviewer: "pi", requestedModel: REQUESTED, elapsedMs: 3210, outcome: "ok",
    usage: usageFromPiSession(jsonl(header, assistant({ responseModel: "other/fallback-model" }))) });
  ledger.record({ lens: "red_team", lensName: "Red Team", reviewer: "pi", requestedModel: REQUESTED, elapsedMs: 15, outcome: "quota" });
  const report = buildReport([{ name: "Security Review", verdict: "PASS", findings: [] }, { name: "Red Team", verdict: "FAILED", failure: { class: "quota" } }],
    { verdict: "INCOMPLETE", ledger: ledger.attempts() });
  assert.equal(report.ledger.length, 2);
  assert.equal(report.ledgerTotals.mismatches, 1);
  assert.equal(report.ledgerTotals.cost.source, "unknown", "one unknown cost makes the total unknown");
  const md = renderReport(report);
  assert.match(md, /<details>\n<summary>Attempt ledger: 2 attempt\(s\)/);
  assert.match(md, /<\/details>/);
  assert.match(md, /Served model differs from the requested model in 1 attempt/, "a mismatch is visible outside the collapsed table");
  assert.match(md, /\*\*MISMATCH\*\*/);
  assert.match(md, /\| unknown \|/);
  assert.doesNotMatch(md, /\$0[.]0+ \(unknown|\| 0 \| unknown/);
  assert.match(md, /quota/);
});

test("ledger cells are allowlisted, then go through the summary's escaping", () => {
  const report = buildReport([{ name: "Security Review", verdict: "PASS", findings: [] }],
    { verdict: "PASS", ledger: [{ lens: "security", lensName: "Security <b>| Review", requestedModel: "a/b-c.d", elapsedMs: 1, outcome: "ok" }] });
  const md = renderReport(report);
  assert.doesNotMatch(md, /<b>|Security <b>/, "a hostile lens name is dropped, not rendered");
  assert.match(md, /\| security \|/, "the lens key stands in for a rejected name");
  assert.match(md, /a\/b&#45;c&#46;d/, "allowlisted ids are still escaped");
});

test("no ledger means no ledger section", () => {
  assert.doesNotMatch(renderReport(buildReport([{ name: "A", verdict: "PASS", findings: [] }], { verdict: "PASS" })), /Attempt ledger/);
});

// ── local runners ──

function gitRepo(t) {
  const repo = mkdtempSync(join(tmpdir(), "bpr-ledger-local-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "--initial-branch", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "source.js"), "before\n"); git("add", "."); git("commit", "-m", "base");
  writeFileSync(join(repo, "source.js"), "after\n");
  return repo;
}

// A stub pi that writes a session file where --session-dir says, then prints the review.
// With `record`, it also writes { dir, mode } of its --session-dir there; with
// `unreadable`, the session file it writes cannot be read back.
function stubPi(path, session, review, { exit = 0, record = null, unreadable = false } = {}) {
  writeFileSync(path, `#!/usr/bin/env node
const fs = require("node:fs"), p = require("node:path");
const a = process.argv.slice(2), i = a.indexOf("--session-dir");
process.stdin.resume();
process.stdin.on("end", () => {
  if (${JSON.stringify(record)}) fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(i === -1 ? null : { dir: a[i + 1], mode: fs.statSync(a[i + 1]).mode & 0o777 }));
  if (i !== -1 && ${JSON.stringify(session)}) {
    const f = p.join(a[i + 1], "2026-12-26T00-00-00-000Z_0000.jsonl");
    fs.writeFileSync(f, ${JSON.stringify(session)});
    if (${unreadable}) fs.chmodSync(f, 0);
  }
  if (${exit}) { process.stderr.write("RAW_PROVIDER_SENTINEL 429 Too Many Requests"); process.exit(${exit}); }
  process.stdout.write(${JSON.stringify(review)});
});
`, { mode: 0o755 });
}

test("run-local: the ledger is in review-summary.json/.md with served model, latency, cost and outcome", (t) => {
  const repo = gitRepo(t);
  const stub = join(repo, "stub-pi");
  stubPi(stub, jsonl(header, user, assistant({ responseModel: "other/fallback-model" })), JSON.stringify({ lens: "Security Review", summary: "s", findings: [] }));
  const runner = fileURLToPath(new URL("./run-local.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [runner, "--lens", "security", "--model", REQUESTED], { cwd: repo, encoding: "utf8", env: { ...process.env, PI_BIN: stub }, timeout: 10_000 });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const dir = join(repo, ".blind-peer-review/out");
  const report = JSON.parse(readFileSync(join(dir, "review-summary.json"), "utf8"));
  assert.equal(report.ledger.length, 1);
  const [a] = report.ledger;
  assert.equal(a.requestedModel, REQUESTED);
  assert.equal(a.servedModel, "other/fallback-model");
  assert.equal(a.mismatch, true);
  assert.equal(a.outcome, "ok");
  assert.equal(a.cost.source, "reported");
  assert.equal(typeof a.elapsedMs, "number");
  assert.match(readFileSync(join(dir, "review-summary.md"), "utf8"), /Attempt ledger/);
  assert.match(run.stdout, /served other\/fallback-model, requested deepseek\/deepseek-v4-flash/);
  assert.doesNotMatch(JSON.stringify(report), /RAW_MODEL_TEXT_SENTINEL/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith(".pi-session")), [], "the private session dir is removed");
});

test("run-local: a failed attempt is in the ledger with its class, unknown cost, and no provider text", (t) => {
  const repo = gitRepo(t);
  const stub = join(repo, "stub-pi");
  stubPi(stub, "", "", { exit: 1 });
  const runner = fileURLToPath(new URL("./run-local.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [runner, "--lens", "security"], { cwd: repo, encoding: "utf8", env: { ...process.env, PI_BIN: stub }, timeout: 10_000 });
  assert.equal(run.status, 1);
  const text = readFileSync(join(repo, ".blind-peer-review/out/review-summary.json"), "utf8");
  const [a] = JSON.parse(text).ledger;
  assert.equal(a.outcome, "rate_limit");
  assert.deepEqual(a.cost, { usd: null, source: "unknown" });
  assert.doesNotMatch(text, /SENTINEL/);
});

test("dispatch: the ledger is in review-summary.json for a pi reviewer", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "bpr-ledger-dispatch-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, "bin"));
  writeFileSync(join(repo, "diff.patch"), "diff --git a/x b/x\n");
  stubPi(join(repo, "bin", "pi"), jsonl(header, user, assistant({ u: usage({ fromProvider: false, total: 0.002 }) })), JSON.stringify({ lens: "Security Review", summary: "s", findings: [] }));
  const cli = fileURLToPath(new URL("./dispatch.mjs", import.meta.url));
  const env = { ...process.env, XDG_CONFIG_HOME: join(repo, "xdg"), PATH: `${join(repo, "bin")}:${process.env.PATH}` };
  for (const k of ["BPR_REVIEWER", "BPR_MODEL", "BPR_REVIEWER_CMD"]) delete env[k];
  const run = spawnSync(process.execPath, [cli, "--repo", repo, "--diff", "diff.patch", "--lens", "security", "--reviewer", "pi", "--model", REQUESTED], { encoding: "utf8", env, timeout: 10_000 });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const report = JSON.parse(readFileSync(join(repo, ".blind-peer-review/out/review-summary.json"), "utf8"));
  const [a] = report.ledger;
  assert.equal(a.lens, "security");
  assert.equal(a.reviewer, "pi");
  assert.equal(a.servedModel, REQUESTED);
  assert.equal(a.mismatch, false);
  assert.deepEqual(a.cost, { usd: 0.002, source: "estimate" });
  assert.equal(a.outcome, "ok");
});

// ── CI: lens job → artifact → gate ──

function lensStep(t, { session, postOutcome = "success", piOutcome = "success", lens = "red_team", name = "Red Team", sha = HEAD_SHA, duration = "12.5" } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "bpr-ledger-ci-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const sessionPath = join(tmp, "session.jsonl");
  if (session != null) writeFileSync(sessionPath, session);
  const core = makeCore();
  let summary = "";
  core.summary = { addRaw: (v) => { summary += v; return core.summary; }, write: async () => {} };
  const ledgerDir = join(tmp, "ledger");
  return { core, ledgerDir, tmp, get summary() { return summary; }, run: () => ledgerTools.run({ core, github: {}, context: makeContext(), env: {
    LENS_KEY: lens, LENS_NAME: name, MODEL: REQUESTED, SESSION_JSONL_PATH: session == null ? "" : sessionPath, POST_OUTCOME: postOutcome, PI_OUTCOME: piOutcome,
    DURATION_SECONDS: duration, HEAD_SHA: sha, LEDGER_DIR: ledgerDir } }) };
}

test("CI lens step writes a sanitized ledger file and a collapsed table to the job summary", async (t) => {
  const step = lensStep(t, { session: jsonl(header, user, assistant({ responseModel: "other/fallback-model" })) });
  await step.run();
  assert.equal(step.core.failed, null, "the ledger step never fails the lens job");
  const file = JSON.parse(readFileSync(join(step.ledgerDir, "red_team.json"), "utf8"));
  assert.equal(file.version, 1);
  assert.equal(file.headSha, HEAD_SHA);
  const [a] = file.attempts;
  assert.equal(a.outcome, "ok");
  assert.equal(a.elapsedMs, 12500);
  assert.equal(a.mismatch, true);
  assert.match(step.summary, /<details>/);
  assert.doesNotMatch(JSON.stringify(file) + step.summary, /RAW_MODEL_TEXT_SENTINEL/);
});

test("CI lens step classifies a failed lens from the session, never quoting it", async (t) => {
  const err = assistant({ stopReason: "error", errorMessage: "401 RAW_PROVIDER_SENTINEL invalid api key", u: usage({ fromProvider: false, total: 0, input: 0, output: 0 }) });
  const step = lensStep(t, { session: jsonl(header, user, err), postOutcome: "failure", piOutcome: "failure" });
  await step.run();
  const text = readFileSync(join(step.ledgerDir, "red_team.json"), "utf8");
  assert.equal(JSON.parse(text).attempts[0].outcome, "auth");
  assert.doesNotMatch(text + step.summary, /SENTINEL/);
  // The agent ran cleanly but the post step rejected its output.
  const bad = lensStep(t, { session: jsonl(header, user, assistant()), postOutcome: "failure" });
  await bad.run();
  assert.equal(JSON.parse(readFileSync(join(bad.ledgerDir, "red_team.json"), "utf8")).attempts[0].outcome, "invalid_output");
  // No session at all: unknown.
  const none = lensStep(t, { postOutcome: "failure", piOutcome: "failure" });
  await none.run();
  const [a] = JSON.parse(readFileSync(join(none.ledgerDir, "red_team.json"), "utf8")).attempts;
  assert.equal(a.outcome, "unknown");
  assert.deepEqual(a.cost, { usd: null, source: "unknown" });
});

test("gate: a ledger artifact names why a missing lens failed, and shows the ledger; the gate still fails closed", async (t) => {
  const err = assistant({ stopReason: "error", errorMessage: "429 rate limited", u: usage({ fromProvider: false, total: 0, input: 0, output: 0 }) });
  const step = lensStep(t, { session: jsonl(header, user, err), postOutcome: "failure", piOutcome: "failure" });
  await step.run();
  // The gate downloads each artifact into its own directory, named for its lens.
  const downloaded = join(step.tmp, "downloaded");
  artifact(downloaded, "red_team", readFileSync(join(step.ledgerDir, "red_team.json"), "utf8"));
  // A stale artifact for another commit, and a hostile file, are both ignored.
  artifact(downloaded, "security", JSON.stringify({ version: 1, headSha: "0".repeat(40), attempts: [{ lens: "security", lensName: "Security Review", outcome: "quota" }] }));
  writeFileSync(join(downloaded, "junk.json"), "{not json");
  const core = makeCore();
  let summary = "";
  core.summary = { addRaw: (v) => { summary += v; return core.summary; }, write: async () => {} };
  const review = botReview({ lens: "Security Review", body: renderReview("Security Review", "s", []) });
  await gate.run({ core, github: makeGithub({ reviews: [review] }), context: makeContext(), env: { EXPECTED: "Security Review|Red Team", PR_NUMBER: "42", LEDGER_DIR: downloaded } });
  assert.match(core.failed, /Missing well-formed review from: Red Team/, "the ledger is display-only; the gate still fails");
  assert.match(summary, /\| Red Team \| rate\\_limit \|/);
  assert.match(summary, /Attempt ledger: 1 attempt/);
  assert.doesNotMatch(summary, /quota/);
});

// One downloaded artifact: <dir>/bpr-attempt-ledger-<artifactLens>/<file>.json.
function artifact(dir, artifactLens, body, file = artifactLens) {
  mkdirSync(join(dir, `bpr-attempt-ledger-${artifactLens}`), { recursive: true });
  writeFileSync(join(dir, `bpr-attempt-ledger-${artifactLens}`, `${file}.json`), body);
}

test("gate: a ledger artifact counts only for its own lens", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bpr-ledger-bind-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const doc = (attempts) => JSON.stringify({ version: 1, headSha: HEAD_SHA, attempts });
  // Red Team's artifact claims an attempt for Security Review: dropped.
  artifact(dir, "red_team", doc([{ lens: "security", lensName: "Security Review", outcome: "quota" }, { lens: "red_team", lensName: "Security Review", outcome: "auth" }]));
  // An artifact under another name carrying a lens's file: ignored.
  artifact(dir, "evil", doc([{ lens: "cold_read", lensName: "Cold Read", outcome: "timeout" }]), "cold_read");
  // An artifact whose file does not match its artifact name: ignored.
  artifact(dir, "edge_case", doc([{ lens: "cold_read", lensName: "Cold Read", outcome: "timeout" }]), "cold_read");
  const lenses = new Map([["red_team", "Red Team"], ["security", "Security Review"], ["cold_read", "Cold Read"], ["edge_case", "Edge Cases"]]);
  const rows = readLedgerDir(dir, { headSha: HEAD_SHA, lenses });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].lens, "red_team");
  assert.equal(rows[0].lensName, "Red Team", "the lens name comes from the trusted lens list, not the artifact");
  assert.equal(rows[0].outcome, "auth");
  assert.deepEqual(readLedgerDir(dir, { headSha: HEAD_SHA }), [], "with no lens list nothing is trusted");

  const core = makeCore();
  let summary = "";
  core.summary = { addRaw: (v) => { summary += v; return core.summary; }, write: async () => {} };
  await gate.run({ core, github: makeGithub({ reviews: [] }), context: makeContext(), env: { EXPECTED: "Security Review|Red Team|Cold Read", PR_NUMBER: "42", LEDGER_DIR: dir } });
  assert.match(summary, /\| Red Team \| auth \|/);
  assert.match(summary, /\| Security Review \| unknown \|/);
  assert.match(summary, /\| Cold Read \| unknown \|/);
  assert.doesNotMatch(summary, /quota|timeout \|/);
});

test("gate: no ledger directory changes nothing", async () => {
  const core = makeCore();
  let summary = "";
  core.summary = { addRaw: (v) => { summary += v; return core.summary; }, write: async () => {} };
  await gate.run({ core, github: makeGithub({ reviews: [] }), context: makeContext(), env: { EXPECTED: "Red Team", PR_NUMBER: "42", LEDGER_DIR: "/nonexistent/bpr" } });
  assert.match(summary, /Red Team \| unknown/);
  assert.doesNotMatch(summary, /Attempt ledger/);
  assert.equal(readLedgerDir("/nonexistent/bpr", { headSha: HEAD_SHA }).length, 0);
});

// Shape captured from one live pi 1.10.0 call (openrouter, deepseek/deepseek-v4-flash)
// whose account routing settings excluded every endpoint. Only the structure is
// kept: ids, timestamps, cwd and the account-specific routing funnel are redacted.
// It shows a real failed session: stopReason "error", an errorMessage carrying
// the provider body, and a zero catalogue cost with no totalFromProvider.
const LIVE_404_SESSION = jsonl(
  header,
  { type: "model_change", id: "a0000001", parentId: null, timestamp: "2026-12-26T00:00:00.000Z", provider: "openrouter", modelId: REQUESTED },
  { type: "thinking_level_change", id: "a0000002", parentId: "a0000001", timestamp: "2026-12-26T00:00:00.000Z", thinkingLevel: "off" },
  user,
  { type: "message", id: "a0000004", parentId: "a0000003", timestamp: "2026-12-26T00:00:01.000Z", message: {
    role: "assistant", content: [], api: "openai-completions", provider: "openrouter", model: REQUESTED, thinkingLevel: "off", durationMs: 412,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error", timestamp: 1798243201000,
    errorMessage: '404: {"message":"All providers have been ignored. To change your default ignored providers, visit: https://openrouter.ai/settings/privacy","code":404,"metadata":{"routing_funnel":"[REDACTED]"}}' } },
);

test("live-shaped failed session: provider_error, cost unknown (not 0), no provider text", () => {
  assert.equal(outcomeFromPiSession(LIVE_404_SESSION), "provider_error");
  const u = usageFromPiSession(LIVE_404_SESSION);
  assert.deepEqual(u.cost, { usd: null, source: "unknown" });
  assert.equal(u.servedModel, null, "an error before any token was served by no model");
  assert.doesNotMatch(JSON.stringify(u), /providers have been ignored|settings\/privacy/);
});

test("dispatch's pi argv persists the session only into the private dir it is given", async () => {
  const { reviewerArgv } = await import("./dispatch.mjs");
  const [, withDir] = reviewerArgv({ reviewer: "pi", model: "m" }, { sessionDir: "/private/session" });
  assert.equal(withDir[withDir.indexOf("--session-dir") + 1], "/private/session");
  assert.ok(!withDir.includes("--no-session"));
  const [, without] = reviewerArgv({ reviewer: "pi", model: "m" }, {});
  assert.ok(without.includes("--no-session") && !without.includes("--session-dir"));
});

// ── review findings on #235 ──

test("a blank or missing pi duration is unknown, never 0 ms", async (t) => {
  for (const duration of ["", "  ", null]) {
    const step = lensStep(t, { session: jsonl(header, user, assistant()), duration });
    await step.run();
    const [a] = JSON.parse(readFileSync(join(step.ledgerDir, "red_team.json"), "utf8")).attempts;
    assert.equal(a.elapsedMs, null, `duration ${JSON.stringify(duration)}`);
    assert.match(step.summary, /\| unknown \| [^|]+ \| reported \|/);
    assert.doesNotMatch(step.summary, /\b0 ms/);
  }
});

test("a provider-prefixed, thinking-suffixed or partial model is not a served-model mismatch", () => {
  const served = "z-ai/glm-5.2";
  const same = (requestedModel, extra = {}) => normalizeAttempt({ requestedModel, servedModel: served, provider: "openrouter", ...extra }).mismatch;
  assert.equal(same("z-ai/glm-5.2"), false);
  assert.equal(same("openrouter/z-ai/glm-5.2"), false, "provider prefix");
  assert.equal(same("z-ai/glm-5.2:high"), false, "thinking suffix");
  assert.equal(same("openrouter/z-ai/glm-5.2:medium"), false, "both");
  assert.equal(same("Z-AI/GLM-5.2"), false, "case");
  assert.equal(same("glm-5.2"), false, "a partial pattern pi resolved");
  // Real routing is still flagged.
  assert.equal(same("deepseek/deepseek-v4-flash"), true);
  assert.equal(same("openrouter/deepseek/deepseek-v4-flash"), true);
  assert.equal(same("deepseek"), true, "a partial that the served model does not contain");
  // A different provider's prefix is not stripped.
  assert.equal(same("anthropic/z-ai/glm-5.2"), true);
  // A glob cannot be judged.
  assert.equal(same("*glm*"), null);
});

test("readPiSessionDir degrades to null when the session cannot be read", { skip: process.getuid?.() === 0 && "root can read mode-0 files" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bpr-ledger-unreadable-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = join(dir, "s.jsonl");
  writeFileSync(f, jsonl(header, user, assistant()));
  chmodSync(f, 0);
  assert.equal(readPiSessionDir(dir), null);
  assert.equal(readPiSessionDir(join(dir, "missing")), null);
});

test("privateSessionDir is a 0700 temp dir outside the repo, and refuses one inside it", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "bpr-ledger-repo-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const dir = privateSessionDir(repo);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.ok(dir && !isInside(realpathSync(repo), realpathSync(dir)), dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  // A TMPDIR inside the reviewed repo would put the session where lenses can read it.
  assert.equal(privateSessionDir(repo, { tmp: join(repo, "tmp") }), null);
  assert.equal(privateSessionDir(repo, { tmp: repo }), null);
});

function isInside(root, p) {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function dispatchPi(t, { session = jsonl(header, user, assistant()), unreadable = false } = {}) {
  const repo = mkdtempSync(join(tmpdir(), "bpr-ledger-dispatch-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, "bin"));
  writeFileSync(join(repo, "diff.patch"), "diff --git a/x b/x\n");
  const record = join(repo, "session-dir.json");
  stubPi(join(repo, "bin", "pi"), session, JSON.stringify({ lens: "Security Review", summary: "s", findings: [] }), { record, unreadable });
  const cli = fileURLToPath(new URL("./dispatch.mjs", import.meta.url));
  const env = { ...process.env, XDG_CONFIG_HOME: join(repo, "xdg"), PATH: `${join(repo, "bin")}:${process.env.PATH}` };
  for (const k of ["BPR_REVIEWER", "BPR_MODEL", "BPR_REVIEWER_CMD"]) delete env[k];
  const run = spawnSync(process.execPath, [cli, "--repo", repo, "--diff", "diff.patch", "--lens", "security", "--reviewer", "pi", "--model", REQUESTED], { encoding: "utf8", env, timeout: 10_000 });
  return { repo, run, recorded: JSON.parse(readFileSync(record, "utf8")) };
}

test("dispatch: each pi lens's session dir is a private temp dir outside the reviewed repo, removed after", (t) => {
  const { repo, run, recorded } = dispatchPi(t);
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.ok(recorded, "pi was given a --session-dir");
  assert.ok(!isInside(realpathSync(repo), recorded.dir), `${recorded.dir} is inside ${repo}: another lens could read it`);
  assert.equal(recorded.mode, 0o700);
  assert.equal(existsSync(recorded.dir), false, "the session dir is removed");
});

test("dispatch: an unreadable session degrades to unknown ledger fields and is still removed", { skip: process.getuid?.() === 0 && "root can read mode-0 files" }, (t) => {
  const { repo, run, recorded } = dispatchPi(t, { unreadable: true });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const [a] = JSON.parse(readFileSync(join(repo, ".blind-peer-review/out/review-summary.json"), "utf8")).ledger;
  assert.equal(a.outcome, "ok");
  assert.equal(a.servedModel, null);
  assert.deepEqual(a.cost, { usd: null, source: "unknown" });
  assert.equal(existsSync(recorded.dir), false);
});

test("run-local: the session dir is outside the repo, 0700, and removed even when it cannot be read", { skip: process.getuid?.() === 0 && "root can read mode-0 files" }, (t) => {
  for (const unreadable of [false, true]) {
    const repo = gitRepo(t);
    const stub = join(repo, "stub-pi"), record = join(repo, "..", `bpr-record-${process.pid}-${unreadable}.json`);
    t.after(() => rmSync(record, { force: true }));
    stubPi(stub, jsonl(header, user, assistant()), JSON.stringify({ lens: "Security Review", summary: "s", findings: [] }), { record, unreadable });
    const runner = fileURLToPath(new URL("./run-local.mjs", import.meta.url));
    const run = spawnSync(process.execPath, [runner, "--lens", "security", "--model", REQUESTED], { cwd: repo, encoding: "utf8", env: { ...process.env, PI_BIN: stub }, timeout: 10_000 });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    const recorded = JSON.parse(readFileSync(record, "utf8"));
    assert.ok(!isInside(realpathSync(repo), recorded.dir), recorded.dir);
    assert.equal(recorded.mode, 0o700);
    assert.equal(existsSync(recorded.dir), false);
    const [a] = JSON.parse(readFileSync(join(repo, ".blind-peer-review/out/review-summary.json"), "utf8")).ledger;
    assert.equal(a.cost.source, unreadable ? "unknown" : "reported");
  }
});

// ── a verdict from a fallback attempt is labelled (decision 2 of #254) ───────

const fbRows = (...spec) => spec.map(([requestedModel, outcome], i) => normalizeAttempt({ lens: "cold_read", lensName: "Cold Read", attempt: i + 1, requestedModel, outcome, planned: 3 }));

test("fallbackLabel names the model, the attempt of the planned attempts, and what failed before it", () => {
  assert.equal(fallbackLabel(fbRows(["m/one", "provider_error"], ["m/two", "ok"])), "fallback: m/two, attempt 2 of 3, after provider_error on m/one");
  assert.equal(fallbackLabel(fbRows(["m/one", "provider_error"], ["m/two", "timeout"], ["m/three", "ok"])),
    "fallback: m/three, attempt 3 of 3, after provider_error on m/one, then timeout on m/two");
  assert.equal(fallbackLabel(fbRows(["m/one", "ok"])), "", "the first model's verdict is not a fallback");
  assert.equal(fallbackLabel(fbRows(["m/one", "provider_error"], ["m/two", "invalid_output"])), "", "no valid review: no fallback verdict");
  assert.equal(fallbackLabel([]), "");
  // No planned count recorded: the attempt itself is the bound.
  const bare = [{ attempt: 1, requestedModel: "m/one", outcome: "rate_limit" }, { attempt: 2, requestedModel: "m/two", outcome: "ok" }].map(normalizeAttempt);
  assert.equal(fallbackLabel(bare), "fallback: m/two, attempt 2 of 2, after rate_limit on m/one");
  assert.equal(normalizeAttempt({ planned: 3 }).planned, 3);
  // A BLOCK carried from an earlier attempt is credited to the attempt and model that raised it.
  const carried = [{ attempt: 1, requestedModel: "m/one", outcome: "invalid_output", mustFix: 1, planned: 3 }, { attempt: 2, requestedModel: "m/two", outcome: "ok", mustFix: 0, planned: 3 }].map(normalizeAttempt);
  assert.equal(fallbackLabel(carried), "carried MUST FIX from attempt 1: m/one; attempt 2 m/two passed");
  // The fallback found its own MUST FIX too: both are named.
  const both = [{ ...carried[0] }, { ...carried[1], mustFix: 2 }].map(normalizeAttempt);
  assert.equal(fallbackLabel(both), "fallback: m/two, attempt 2 of 3, after invalid_output on m/one; carried MUST FIX from attempt 1: m/one");
  assert.equal(normalizeAttempt({ mustFix: "2" }).mustFix, null);
  assert.equal(normalizeAttempt({ planned: "3; rm" }).planned, null, "allowlisted: a small integer or nothing");
});

test("the combined report labels a fallback verdict, matched by lens key or, at the gate, by name", () => {
  const ledger = fbRows(["m/one", "provider_error"], ["m/two", "ok"]);
  for (const entry of [{ key: "cold_read", name: "Cold Read", verdict: "PASS", findings: [] }, { name: "Cold Read", verdict: "PASS", state: "COMMENTED", findings: [] }]) {
    const report = buildReport([entry, { key: "security", name: "Security Review", verdict: "PASS", findings: [] }], { verdict: "PASS", ledger });
    assert.equal(report.lenses[0].fallback, "fallback: m/two, attempt 2 of 3, after provider_error on m/one");
    assert.equal(report.lenses[1].fallback, undefined);
    const md = renderReport(report);
    assert.match(md, /\| Cold Read \| PASS \(fallback: m\/two, attempt 2 of 3, after provider\\_error on m\/one\) \|/);
    assert.match(md, /\| Security Review \| PASS \|/);
  }
  // A lens that did not complete is never labelled as a fallback verdict.
  const failed = buildReport([{ key: "cold_read", name: "Cold Read", verdict: "FAILED", note: "x", failure: { class: "unknown" }, findings: [] }], { verdict: "INCOMPLETE", ledger });
  assert.equal(failed.lenses[0].fallback, undefined);
});

test("CI: the lens job's ledger and the gate summary say a PASS came from a fallback", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "bpr-ledger-fallback-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const chainDir = join(tmp, "chain"), ledgerDir = join(tmp, "ledger");
  writeChainAttempt(chainDir, { attempt: 1, model: "m/one", class: "provider_error", ledger: { requestedModel: "m/one", outcome: "provider_error" } });
  writeChainAttempt(chainDir, { attempt: 2, model: "m/two", class: "ok", ledger: { requestedModel: "m/two", outcome: "ok" } });
  const lensCore = makeCore();
  let lensSummary = "";
  lensCore.summary = { addRaw: (v) => { lensSummary += v; return lensCore.summary; }, write: async () => {} };
  await ledgerTools.run({ core: lensCore, env: { LENS_KEY: "cold_read", LENS_NAME: "Cold Read", CHAIN_DIR: chainDir, LEDGER_DIR: ledgerDir, LIMIT: "3", HEAD_SHA, POST_OUTCOME: "success" } });
  assert.match(lensSummary, /Cold Read: fallback: m\/two, attempt 2 of 3, after provider\\_error on m\/one/);
  const downloaded = join(tmp, "downloaded");
  artifact(downloaded, "cold_read", readFileSync(join(ledgerDir, "cold_read.json"), "utf8"));
  const core = makeCore();
  let summary = "";
  core.summary = { addRaw: (v) => { summary += v; return core.summary; }, write: async () => {} };
  const review = botReview({ lens: "Cold Read", body: renderReview("Cold Read", "s", []) });
  await gate.run({ core, github: makeGithub({ reviews: [review] }), context: makeContext(), env: { EXPECTED: "Cold Read", PR_NUMBER: "42", LEDGER_DIR: downloaded } });
  assert.equal(core.failed, null, core.failed);
  assert.match(summary, /\| Cold Read \| PASS \(fallback: m\/two, attempt 2 of 3, after provider\\_error on m\/one\) \|/);
  assert.ok(core.infos.some((m) => /## Cold Read \(fallback: m\/two, attempt 2 of 3, after provider_error on m\/one\)/.test(m)), core.infos.join("\n"));
});

test("CI: a BLOCK carried from a failed attempt is credited to that attempt at the gate, not to the model that passed", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "bpr-ledger-carried-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const chainDir = join(tmp, "chain"), ledgerDir = join(tmp, "ledger");
  writeChainAttempt(chainDir, { attempt: 1, model: "m/one", class: "invalid_output", ledger: { requestedModel: "m/one", outcome: "invalid_output", mustFix: 1 } });
  writeChainAttempt(chainDir, { attempt: 2, model: "m/two", class: "ok", ledger: { requestedModel: "m/two", outcome: "ok", mustFix: 0 } });
  await ledgerTools.run({ core: makeCore(), env: { LENS_KEY: "cold_read", LENS_NAME: "Cold Read", CHAIN_DIR: chainDir, LEDGER_DIR: ledgerDir, LIMIT: "3", HEAD_SHA, POST_OUTCOME: "success" } });
  const downloaded = join(tmp, "downloaded");
  artifact(downloaded, "cold_read", readFileSync(join(ledgerDir, "cold_read.json"), "utf8"));
  const core = makeCore();
  let summary = "";
  core.summary = { addRaw: (v) => { summary += v; return core.summary; }, write: async () => {} };
  const finding = { severity: "MUST FIX", location: "a.js:1", detail: "d", recommendation: "r" };
  const review = botReview({ lens: "Cold Read", state: "CHANGES_REQUESTED", body: renderReview("Cold Read", "s", [finding]) });
  await gate.run({ core, github: makeGithub({ reviews: [review] }), context: makeContext(), env: { EXPECTED: "Cold Read", PR_NUMBER: "42", LEDGER_DIR: downloaded } });
  assert.match(summary, /\| Cold Read \| BLOCK \(carried MUST FIX from attempt 1: m\/one; attempt 2 m\/two passed\) \|/);
});
