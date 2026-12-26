import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeCore, makeGithub, makeContext, botReview, HEAD_SHA, runParseStep } from "../evals/lib/harness.mjs";
const require = createRequire(import.meta.url);
const { buildReport, renderReport, parseReview, renderReview, MAX_REPORT_BYTES } = require("./findings-report.cjs");
const gate = require("./gate.cjs");
const finding = (overrides = {}) => ({ severity: "SHOULD FIX", location: "src/x.js:2", detail: "problem", recommendation: "repair", ...overrides });
const entry = (name, findings, verdict = "PASS") => ({ name, verdict, findings });

test("grouping deduplicates exact issues with every lens attribution and retains distinct issues/severity", () => {
  const issue = finding();
  const report = buildReport([
    entry("Security Review", [issue, issue, finding({ detail: "distinct" })]),
    entry("Cold Read", [issue, finding({ severity: "MUST FIX" })], "BLOCK"),
    entry("Edge Cases", [finding({ location: "a.js:1" })]),
    { name: "Red Team", verdict: "FAILED", note: "not JSON" },
  ], { verdict: "BLOCK" });
  assert.deepEqual(report.lenses.map((l) => l.verdict), ["PASS", "BLOCK", "PASS", "FAILED"]);
  assert.deepEqual(report.groups.map((g) => g.location), ["a.js:1", "src/x.js:2"]);
  assert.equal(report.groups[1].issues.length, 3);
  const shared = report.groups[1].issues.find((f) => f.severity === "SHOULD FIX" && f.detail === "problem");
  assert.deepEqual(shared.attributions, [{ lens: "Cold Read", count: 1 }, { lens: "Security Review", count: 2 }]);
  assert.equal(report.groups[1].issues[0].severity, "MUST FIX");
  assert.match(renderReport(report), /FAILED/);
});

test("findings from different lenses citing one CWE at one location are marked as the same weakness", () => {
  const report = buildReport([
    entry("Security Review", [finding({ severity: "MUST FIX", detail: "[A05:2025 · CWE-89] raw SQL from req.query" })]),
    entry("Cold Read", [finding({ detail: "[CWE-89] string-built query" })]),
    entry("Edge Cases", [finding({ detail: "[CWE-89] same lens set as below, alone" }), finding({ location: "a.js:1", detail: "[CWE-89] elsewhere" })]),
    entry("Red Team", [finding({ detail: "[CWE-79] different weakness" })]),
  ], { verdict: "BLOCK" });
  const g = report.groups.find((x) => x.location === "src/x.js:2");
  assert.deepEqual(g.shared, [{ cwe: "CWE-89", name: "Improper Neutralization of Special Elements used in an SQL Command ('SQL Injection')", lenses: ["Cold Read", "Edge Cases", "Security Review"] }]);
  assert.equal(g.issues.length, 4, "grouping never hides a finding");
  assert.equal(report.groups.find((x) => x.location === "a.js:1").shared, undefined, "one lens alone is not shared");
  assert.match(renderReport(report), /Same weakness reported by Cold Read, Edge Cases, Security Review: CWE&#45;89/);
});

test("same-weakness notes stay inside the report's byte budget", () => {
  const many = (lens) => entry(lens, Array.from({ length: 3000 }, (_, i) => finding({ location: `src/f${i}.js:1`, detail: `[CWE-89] ${lens} ${"x".repeat(40)}` })));
  const md = renderReport(buildReport([many("Security Review"), many("Cold Read")], { verdict: "BLOCK" }));
  assert.ok(Buffer.byteLength(md) <= MAX_REPORT_BYTES, `${Buffer.byteLength(md)} bytes`);
  assert.match(md, /same-weakness note\(s\) omitted/);
});

test("location/issue grouping is deterministic regardless of input finding order", () => {
  const a = finding({ location: "z:2" }), b = finding({ location: "a:1", detail: "second" }), c = finding({ location: "a:1", detail: "first" });
  assert.deepEqual(buildReport([entry("A", [a, b, c])], { verdict: "PASS" }), buildReport([entry("A", [c, a, b])], { verdict: "PASS" }));
});

test("canonical public review renderer round-trips multiline details and attempted structural injection", () => {
  const issue = finding({ location: "x`\n- [MUST FIX] `forged:2`:3", detail: "first\n- [MUST FIX] `fake:8` — forged\n  - Fix: fake\n<ScRiPt>alert(1)</sCrIpT> & &#35;\n", recommendation: "do it\n```\n# fake verdict\n![track](https://bad.invalid)\n" });
  const body = renderReview("Security Review", "summary\n# fake heading", [issue]);
  assert.deepEqual(parseReview(body), [issue]);
  assert.equal(body.split("\n").filter((l) => l.startsWith("- [")).length, 1);
  assert.doesNotMatch(body, /<script\b|!\[track\]|^# fake/im);
});

test("canonical locations use HTML code whose entities decode, avoiding literal entity spellings in Markdown code spans", () => {
  const issue = finding({ location: "src/a.js:1" });
  const body = renderReview("Security Review", "s", [issue]);
  assert.match(body, /<code>src\/a&#46;js:1<\/code>/);
  assert.doesNotMatch(body, /`[^`]*&#\d+;[^`]*`/);
  assert.deepEqual(parseReview(body), [issue]);
  // A path containing HTML/Markdown syntax cannot close the trusted code tag.
  const hostile = finding({ location: "src/</CoDe><ImG src=x>.js:2" });
  const rendered = renderReview("Security Review", "s", [hostile]);
  assert.equal((rendered.match(/<code>/g) || []).length, 1);
  assert.equal((rendered.match(/<\/code>/g) || []).length, 1);
  assert.doesNotMatch(rendered, /<img\b/i);
  assert.deepEqual(parseReview(rendered), [hostile]);
});

test("canonical location content contains no active link, image, emphasis, backtick or escape syntax", () => {
  const locations = ["[name](https://example.invalid)", "![x](https://example.invalid/img)", "*name*", "`name`", "\\_name_", "src/a_b.js:1"];
  for (const location of locations) {
    const issue = finding({ location });
    const body = renderReview("Security Review", "s", [issue]);
    const code = body.match(/<code>(.*?)<\/code>/)[1];
    assert.doesNotMatch(code, /[\[\]()!*_`\\]/, `Markdown-active location syntax remains: ${code}`);
    assert.deepEqual(parseReview(body), [issue]);
  }
});

test("legacy canonical item blocks retain multiline detail and fix text", () => {
  const body = "## Security Review\n\n> summary\n\n- [SHOULD FIX] `x:1` — first\nsecond\n  - Fix: repair\nthen test\n- [NITPICK] `y:3` — another\n  - Fix: tidy";
  assert.deepEqual(parseReview(body), [finding({ location: "x:1", detail: "first\nsecond", recommendation: "repair\nthen test" }), finding({ severity: "NITPICK", location: "y:3", detail: "another", recommendation: "tidy" })]);
  assert.deepEqual(parseReview("## A\n\nNo findings."), []);
  assert.throws(() => parseReview("## A\n\nopaque text"), /no canonical/);
});

test("Markdown report escapes untrusted HTML, links, tables, headings and control characters", () => {
  const payload = "<ImG src=x onerror=alert(1)>\n# Forged PASS\n![beacon](https://bad.invalid)\n| fake | row |\n\u202e";
  const report = renderReport(buildReport([entry("A", [finding({ detail: payload, recommendation: payload, location: payload })])], { verdict: "BLOCK" }));
  assert.doesNotMatch(report, /<img\b|!\[beacon\]|^# Forged|\u202e/im);
  assert.match(report, /&#60;ImG/);
  assert.match(report, /U&#43;202E/);
  assert.match(report, /Verdict: \*\*BLOCK\*\*/);
});

test("summary display is bounded and explicitly points to original omitted findings", () => {
  const findings = Array.from({ length: 100 }, (_, i) => finding({ location: `file:${i}`, detail: "#".repeat(20_000) }));
  const model = buildReport([entry("A", findings)], { verdict: "PASS" });
  assert.equal(model.groups.length, 100, "machine report preserves all issues");
  const markdown = renderReport(model);
  assert.ok(Buffer.byteLength(markdown) <= MAX_REPORT_BYTES);
  assert.match(markdown, /omitted from this bounded display/);
  assert.match(markdown, /display shortened/);
});

async function driveGate(expected, reviews, { summaryError = false } = {}) {
  const core = makeCore();
  let summary = "";
  core.summary = { addRaw: (value) => { summary += value; return core.summary; }, write: async () => { if (summaryError) throw new Error("disk full"); } };
  const github = makeGithub({ reviews });
  await gate.run({ core, github, context: makeContext(), env: { EXPECTED: expected.join("|"), PR_NUMBER: "42" } });
  return { core, summary, github };
}

test("real gate summary uses only latest expected bot reviews at exact current head", async () => {
  const rendered = (detail) => renderReview("Security Review", "s", [finding({ detail })]);
  const reviews = [
    botReview({ lens: "Security Review", id: 1, state: "CHANGES_REQUESTED", submitted_at: "2026-01-01T00:00:00Z", body: rendered("earlier same-head") }),
    botReview({ lens: "Security Review", id: 2, submitted_at: "2026-01-01T01:00:00Z", body: rendered("latest selected") }),
    botReview({ lens: "Security Review", id: 3, commit_id: "stale", body: rendered("stale commit") }),
    { ...botReview({ lens: "Security Review", id: 4, body: rendered("human output"), submitted_at: "2026-01-01T02:00:00Z" }), user: { login: "a-person" } },
    botReview({ lens: "Unexpected Lens", id: 5, body: renderReview("Unexpected Lens", "s", [finding({ detail: "unexpected lens" })]) }),
  ];
  const { core, summary } = await driveGate(["Security Review"], reviews);
  assert.equal(core.failed, null);
  assert.match(summary, /latest selected/);
  assert.doesNotMatch(summary, /earlier same|stale commit|human output|unexpected lens/);
  assert.match(summary, /COMMENTED/);
  assert.match(summary, new RegExp(HEAD_SHA));
});

test("real gate reports BLOCK, FAILED missing lens and every original MUST FIX", async () => {
  const review = botReview({ lens: "Security Review", state: "CHANGES_REQUESTED", body: renderReview("Security Review", "s", [finding({ severity: "MUST FIX", detail: "blocking issue" })]) });
  const { core, summary } = await driveGate(["Security Review", "Red Team"], [review]);
  assert.match(core.failed, /Missing well-formed review/);
  assert.match(summary, /Verdict: \*\*BLOCK\*\*/);
  assert.match(summary, /Security Review \| BLOCK \| CHANGES\\_REQUESTED/);
  assert.match(summary, /Red Team \| FAILED \| MISSING/);
  assert.match(summary, /blocking issue/);
});

test("dismissed reviews retain existing nonblocking adjudication and display their actual state", async () => {
  const { core, summary } = await driveGate(["Security Review"], [botReview({ lens: "Security Review", state: "DISMISSED", body: renderReview("Security Review", "s", [finding({ severity: "MUST FIX" })]) })]);
  assert.equal(core.failed, null);
  assert.match(summary, /Verdict: \*\*PASS\*\*/);
  assert.match(summary, /PASS \| DISMISSED/);
  assert.match(summary, /\*\*MUST FIX\*\*/);
});

test("unreadable body and summary write errors never modify the authoritative gate decision", async () => {
  for (const state of ["COMMENTED", "CHANGES_REQUESTED"]) {
    const reviews = [botReview({ lens: "Security Review", state, body: "## Security Review\n\nlegacy opaque body" })];
    const normal = await driveGate(["Security Review"], reviews);
    const failedWrite = await driveGate(["Security Review"], reviews, { summaryError: true });
    assert.equal(normal.core.failed, failedWrite.core.failed);
    assert.match(normal.summary, /Findings display unavailable/);
    assert.match(failedWrite.core.warnings.join("\n"), /could not be written/);
    assert.equal(normal.core.failed !== null, state === "CHANGES_REQUESTED");
  }
});

test("actual post renderer feeds real gate summary with multiline findings and unchanged blocking state", async () => {
  const issue = finding({ severity: "MUST FIX", detail: "first\nsecond", recommendation: "repair\nverify", location: "src/app.js:2" });
  const posted = await runParseStep({ lensName: "Security Review", agentResponse: JSON.stringify({ lens: "Security Review", summary: "s", findings: [issue] }) });
  assert.equal(posted.failed, null);
  assert.deepEqual(parseReview(posted.body), [issue]);
  const { core, summary } = await driveGate(["Security Review"], posted.github.state.reviews);
  assert.match(core.failed, /requested changes/);
  assert.match(summary, /> first\n> second/);
  assert.match(summary, /> repair\n> verify/);
});

test("executable pi local runner preserves originals and emits PASS/BLOCK/FAILED reports offline", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "bpr-report-local-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "--initial-branch", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "source.js"), "before\n"); git("add", "."); git("commit", "-m", "base");
  writeFileSync(join(repo, "source.js"), "after\n");
  const runner = fileURLToPath(new URL("./run-local.mjs", import.meta.url));
  const stub = join(repo, "stub-pi");
  for (const mode of ["PASS", "BLOCK", "FAILED"]) {
    const output = mode === "FAILED" ? "not JSON" : JSON.stringify({ lens: "Security Review", summary: "s", findings: mode === "BLOCK" ? [finding({ severity: "MUST FIX", location: "source.js:1" })] : [] });
    writeFileSync(stub, `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on("end",()=>process.stdout.write(${JSON.stringify(output)}));\n`, { mode: 0o755 });
    const run = spawnSync(process.execPath, [runner, "--lens", "security"], { cwd: repo, encoding: "utf8", env: { ...process.env, PI_BIN: stub }, timeout: 10_000 });
    assert.equal(run.status, mode === "PASS" ? 0 : 1, run.stderr);
    const dir = join(repo, ".blind-peer-review/out");
    assert.equal(readFileSync(join(dir, "security.json"), "utf8"), output);
    const report = JSON.parse(readFileSync(join(dir, "review-summary.json")));
    assert.equal(report.lenses[0].verdict, mode);
    assert.match(readFileSync(join(dir, "review-summary.md"), "utf8"), /Combined peer review/);
  }
});

test("nested pi invocations use root artifacts and root overrides without reviewing their own previous output", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "bpr-nested-local-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "--initial-branch", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  mkdirSync(join(repo, "nested")); mkdirSync(join(repo, ".blind-peer-review/lenses"), { recursive: true });
  writeFileSync(join(repo, ".blind-peer-review/lenses/security.md"), "ROOT OVERRIDE MARKER");
  writeFileSync(join(repo, "source.js"), "before\n"); git("add", "."); git("commit", "-m", "base");
  writeFileSync(join(repo, "source.js"), "after\n");
  const stub = join(repo, ".blind-peer-review/out/stub-pi");
  mkdirSync(join(repo, ".blind-peer-review/out"));
  writeFileSync(stub, `#!/usr/bin/env node\nlet prompt=""; process.stdin.setEncoding("utf8"); process.stdin.on("data", d=>prompt+=d); process.stdin.on("end",()=>{if (!prompt.includes("ROOT OVERRIDE MARKER") || process.cwd()!==${JSON.stringify(repo)}) process.exit(8); process.stdout.write(JSON.stringify({lens:"Security Review",summary:"s",findings:[]}));});\n`, { mode: 0o755 });
  const runner = fileURLToPath(new URL("./run-local.mjs", import.meta.url));
  let firstPatch;
  for (let i = 0; i < 2; i++) {
    const run = spawnSync(process.execPath, [runner, "--lens", "security"], { cwd: join(repo, "nested"), encoding: "utf8", env: { ...process.env, PI_BIN: stub }, timeout: 10_000 });
    assert.equal(run.status, 0, run.stderr);
    const patch = readFileSync(join(repo, ".blind-peer-review/out/review-diff.patch"), "utf8");
    assert.doesNotMatch(patch, /review-summary|security.json|stub-pi/);
    if (firstPatch) assert.equal(patch, firstPatch); else firstPatch = patch;
    assert.equal(existsSync(join(repo, "nested/.blind-peer-review")), false);
  }
});

test("local summary writes reject symlink destinations and preserve original targets", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "bpr-safe-summary-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const target = join(repo, "untouched.txt"); writeFileSync(target, "original");
  const out = join(repo, "out"); mkdirSync(out);
  const { writeLocalReport } = require("./findings-report.cjs");
  for (const name of ["review-summary.json", "review-summary.md"]) {
    symlinkSync(target, join(out, name));
    assert.throws(() => writeLocalReport(out, [entry("A", [])], "PASS"), /refusing symlink/);
    assert.equal(readFileSync(target, "utf8"), "original");
    rmSync(join(out, name));
  }
});

test("canonical escaping avoids multiplying long underscore sequences into numeric entities", () => {
  const issue = finding({ detail: "_".repeat(14_000) });
  const body = renderReview("Security Review", "s", [issue]);
  assert.ok(body.length < 30_000);
  assert.deepEqual(parseReview(body), [issue]);
});

test("single-pass canonical escaping keeps original backslashes distinct from generated underscore escapes", () => {
  const payloads = [
    "\\_", "\\\\__", "_\\_\\", "&#92;\\_&#95;", "\\*emphasis*\\[link](https://bad.invalid)",
    "\\<ScRiPt>alert(1)</sCrIpT>\\_<IMG src=x onerror=alert(1)>",
    Array.from({ length: 128 }, (_, n) => String.fromCharCode(n)).join(""),
  ];
  for (const payload of payloads) {
    const issue = finding({ location: payload, detail: payload, recommendation: payload });
    const body = renderReview("Security Review", payload, [issue]);
    assert.deepEqual(parseReview(body), [issue]);
    assert.doesNotMatch(body, /<(?:script|img)\b/i);
    // Every surviving backslash belongs to an underscore escape generated here.
    assert.doesNotMatch(body, /\\(?!_)/);
  }
  const body = renderReview("Security Review", "", [finding({ detail: "\\_" })]);
  assert.match(body, /&#92;\\_/);
});

// ── reviewer failures are reported apart from findings (#216) ──

const RAW = "RAW_PROVIDER_SENTINEL_7f3a: 402 insufficient credits for key sk-or-v1-abc";
const { classifyFailure, combinedVerdict } = require("./reviewer-failure.cjs");

test("summary separates Tooling failures and Evidence gaps from findings", () => {
  const report = buildReport([
    entry("Security Review", [finding({ severity: "MUST FIX", detail: "real bug" })], "BLOCK"),
    entry("Acceptance Criteria", [finding({ severity: "NITPICK", location: "README.md:1", detail: "AC-3 [UNVERIFIED]: file not in the diff" })]),
    { name: "Red Team", verdict: "FAILED", note: RAW, failure: classifyFailure({ text: RAW }) },
    { name: "Cold Read", verdict: "FAILED", state: "MISSING", note: "No expected bot review at this head" },
  ], { verdict: "BLOCK" });
  assert.deepEqual(report.tooling.map((t) => [t.name, t.class]), [["Red Team", "quota"], ["Cold Read", "unknown"]]);
  assert.deepEqual(report.evidenceGaps, [{ lens: "Acceptance Criteria", location: "README.md:1", label: "UNVERIFIED" }]);
  const md = renderReport(report);
  const tooling = md.indexOf("## Tooling"), gap = md.indexOf("## Evidence gap"), findings = md.indexOf("## Findings");
  // Findings come before evidence gaps, so gap notes never spend the budget first.
  assert.ok(tooling > 0 && findings > tooling && gap > findings, md);
  assert.match(md.slice(tooling, findings), /Red Team \| quota/);
  assert.match(md.slice(tooling, findings), /Cold Read \| unknown/);
  assert.doesNotMatch(md.slice(tooling, findings), /real bug/);
  assert.match(md.slice(gap), /Acceptance Criteria/);
  assert.match(md.slice(findings, gap), /real bug/);
});

test("evidence-gap notes cannot crowd findings out of the bounded report", () => {
  const big = "x".repeat(1800);
  // Large gap notes, then small ones, so gap notes alone could fill the budget to the byte.
  const gaps = [
    ...Array.from({ length: 150 }, (_, i) => finding({ severity: "NITPICK", location: `gap/${i}/${big}`, detail: `[UNVERIFIED] ${i}` })),
    ...Array.from({ length: 3000 }, (_, i) => finding({ severity: "NITPICK", location: `g${i}`, detail: `[UNVERIFIED] small ${i}` })),
  ];
  const report = buildReport([
    entry("Acceptance Criteria", gaps),
    entry("Security Review", [finding({ severity: "MUST FIX", location: "a.js:1", detail: "the real must fix" })], "BLOCK"),
  ], { verdict: "BLOCK" });
  const md = renderReport(report);
  assert.match(md, /## Findings/);
  assert.match(md, /the real must fix/);
  assert.match(md, /evidence-gap note\(s\) omitted/);
});

test("a failed lane alone cannot produce a blocking verdict or a MUST FIX finding", () => {
  const lead = finding({ severity: "MUST FIX", detail: "claimed by a failed attempt" });
  const rows = [
    entry("Security Review", []),
    // Even a failed row that carries findings has them demoted to leads.
    { name: "Red Team", verdict: "FAILED", note: "invalid", failure: classifyFailure({ kind: "invalid_output" }), findings: [lead], leads: [lead] },
  ];
  const verdict = combinedVerdict(rows);
  assert.equal(verdict, "INCOMPLETE");
  const report = buildReport(rows, { verdict });
  assert.equal(report.groups.length, 0, "a failed attempt contributes no adjudicated finding");
  assert.equal(report.leads.length, 1);
  const md = renderReport(report);
  assert.match(md, /Verdict: \*\*INCOMPLETE\*\*/);
  assert.doesNotMatch(md, /BLOCK/);
  assert.doesNotMatch(md, /\*\*MUST FIX\*\*/);
  assert.match(md, /## Leads from failed reviews/);
  assert.match(md, /non&#45;blocking|non-blocking/);
  assert.match(md, /claimed by a failed attempt/);
});

test("raw provider text never reaches posted output, even through a note", () => {
  const report = buildReport([
    { name: "Red Team", verdict: "FAILED", note: RAW },
    { name: "Cold Read", verdict: "FAILED", note: RAW, failure: classifyFailure({ text: RAW }) },
  ], { verdict: "INCOMPLETE" });
  for (const text of [JSON.stringify(report), renderReport(report)]) {
    assert.ok(!text.includes("RAW_PROVIDER_SENTINEL"), text);
    assert.ok(!text.includes("sk-or-v1"), text);
  }
});

test("gate: a missing lens alone is INCOMPLETE in the summary and the gate still fails closed", async () => {
  const review = botReview({ lens: "Security Review", body: renderReview("Security Review", "s", []) });
  const { core, summary } = await driveGate(["Security Review", "Red Team"], [review]);
  assert.match(core.failed, /Missing well-formed review/, "a failed lens must never let the gate pass");
  assert.match(summary, /Verdict: \*\*INCOMPLETE\*\*/);
  assert.doesNotMatch(summary, /BLOCK/);
  assert.match(summary, /## Tooling/);
  assert.match(summary, /Red Team \| unknown/);
});

test("local runner: provider stderr stays out of report files; --private-diagnostics prints it to the terminal only", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "bpr-report-diag-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "--initial-branch", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "source.js"), "before\n"); git("add", "."); git("commit", "-m", "base");
  writeFileSync(join(repo, "source.js"), "after\n");
  const runner = fileURLToPath(new URL("./run-local.mjs", import.meta.url));
  const stub = join(repo, "stub-pi");
  writeFileSync(stub, `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on("end",()=>{process.stderr.write(${JSON.stringify(RAW)});process.exit(1);});\n`, { mode: 0o755 });
  for (const diag of [false, true]) {
    const run = spawnSync(process.execPath, [runner, "--lens", "security", ...(diag ? ["--private-diagnostics"] : [])], { cwd: repo, encoding: "utf8", env: { ...process.env, PI_BIN: stub }, timeout: 10_000 });
    assert.equal(run.status, 1, run.stderr);
    const dir = join(repo, ".blind-peer-review/out");
    const json = readFileSync(join(dir, "review-summary.json"), "utf8"), md = readFileSync(join(dir, "review-summary.md"), "utf8");
    assert.ok(!json.includes("RAW_PROVIDER_SENTINEL") && !md.includes("RAW_PROVIDER_SENTINEL"));
    assert.equal(JSON.parse(json).verdict, "INCOMPLETE");
    assert.equal(JSON.parse(json).tooling[0].class, "quota");
    assert.equal((run.stdout + run.stderr).includes("RAW_PROVIDER_SENTINEL"), diag);
  }
});
