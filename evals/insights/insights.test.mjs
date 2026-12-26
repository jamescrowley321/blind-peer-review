import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actedOn, harvestRun, lensRuns, parseEnvelope, parseLocation } from "./harvest-local.mjs";
import { canonicalLens, oldRanges, outcomeFor, parseFooter, parseInline, parseRendered, roundFindings, snapshotRows } from "./ledger-github.mjs";
import { findingId, isAcPass } from "./lib/ledger.mjs";
import { metrics } from "./analyze.mjs";

test("parseEnvelope reads bare, fenced and prose-wrapped envelopes, and rejects non-envelopes", () => {
  const env = { lens: "Cold Read", summary: "s", findings: [] };
  assert.deepEqual(parseEnvelope(JSON.stringify(env)), env);
  assert.deepEqual(parseEnvelope("Here:\n```json\n" + JSON.stringify(env) + "\n```"), env);
  assert.deepEqual(parseEnvelope("Result " + JSON.stringify(env) + " done"), env);
  assert.equal(parseEnvelope('{"lens":"x"}'), null);
  assert.equal(parseEnvelope("no json"), null);
  assert.equal(parseEnvelope(""), null);
});

test("parseLocation splits file and line, tolerating ranges and bare files", () => {
  assert.deepEqual(parseLocation("src/a.ts:42"), { file: "src/a.ts", line: 42 });
  assert.deepEqual(parseLocation("src/a.ts:42-50"), { file: "src/a.ts", line: 42 });
  assert.deepEqual(parseLocation("README.md"), { file: "README.md", line: null });
  assert.deepEqual(parseLocation(null), { file: null, line: null });
});

test("actedOn only counts edits to the finding's file after the lens finished", () => {
  const f = { location: "app/x.py:3" };
  assert.equal(actedOn(f, [{ path: "/r/app/x.py", at: "2026-01-02" }], "2026-01-01"), true);
  assert.equal(actedOn(f, [{ path: "/r/app/x.py", at: "2025-12-31" }], "2026-01-01"), false);
  assert.equal(actedOn(f, [{ path: "/r/app/y.py", at: "2026-01-02" }], "2026-01-01"), false);
  assert.equal(actedOn({ location: "" }, [], "2026-01-01"), null);
});

test("lensRuns + harvestRun read a lens subagent transcript and its meta", () => {
  const root = mkdtempSync(join(tmpdir(), "insights-"));
  const sub = join(root, "proj", "sess", "subagents");
  mkdirSync(sub, { recursive: true });
  const env = { lens: "Edge Cases", summary: "s", findings: [{ severity: "MUST FIX", location: "a.js:1", detail: "d", recommendation: "r" }] };
  writeFileSync(join(sub, "agent-1.meta.json"), JSON.stringify({ agentType: "blind-peer-review:edge_case" }));
  writeFileSync(join(sub, "agent-1.jsonl"), [
    { type: "user", timestamp: "2026-01-01T00:00:00Z", message: { content: "review" } },
    { type: "assistant", timestamp: "2026-01-01T00:01:00Z", message: { model: "m", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: JSON.stringify(env) }] } },
  ].map((l) => JSON.stringify(l)).join("\n"));
  writeFileSync(join(sub, "agent-2.meta.json"), JSON.stringify({ agentType: "general-purpose" }));
  writeFileSync(join(sub, "agent-2.jsonl"), "");
  const found = [...lensRuns(root)];
  assert.equal(found.length, 1);
  const run = harvestRun(found[0].agentFile, found[0].meta, { edits: [{ path: "/w/a.js", at: "2026-01-01T00:02:00Z" }], cwd: "/w", branch: "b" });
  assert.equal(run.lens, "edge_case");
  assert.equal(run.parsed, true);
  assert.equal(run.durationMs, 60_000);
  assert.equal(run.findings[0].acted, true);
});

test("canonicalLens folds historical names", () => {
  assert.equal(canonicalLens("Blind Hunter"), "cold_read");
  assert.equal(canonicalLens("Sentinel — Security Review Agent"), "security");
  assert.equal(canonicalLens("Viper"), "red_team");
  assert.equal(canonicalLens("Compliance Auditor"), "policy");
  assert.equal(canonicalLens("OWASP GenAI/LLM Top 10"), "owasp_llm");
  assert.equal(canonicalLens("Acceptance Auditor"), "acceptance");
  assert.equal(canonicalLens(null), null);
});

test("parseInline, parseRendered and parseFooter read CI output", () => {
  assert.deepEqual(parseInline("[SHOULD FIX] it breaks\n\nFix: do x"), { severity: "SHOULD FIX", detail: "it breaks", recommendation: "do x" });
  assert.equal(parseInline("See the review summary."), null);
  assert.deepEqual(parseRendered("## X\n- [NITPICK] <code>a&#46;js:3</code> — AC&#45;1 &#91;PASS&#93;: ok"), [{ severity: "NITPICK", location: "a.js:3", detail: "AC-1 [PASS]: ok", recommendation: "" }]);
  assert.deepEqual(parseFooter("Model: openrouter/x (thinking: medium) | Time: 37s | Tokens: 15.5K | Cost: $0.03 | Pi"), { model: "openrouter/x (thinking: medium)", seconds: 37, tokens: 15500, costUsd: 0.03 });
});

test("outcomeFor distinguishes changed lines, same file and untouched", () => {
  const compare = [{ filename: "src/a.js", patch: "@@ -10,3 +10,4 @@\n-x\n+y" }];
  assert.equal(outcomeFor({ location: "src/a.js:12" }, compare), "changed");
  assert.equal(outcomeFor({ location: "src/a.js:40" }, compare), "file_only");
  assert.equal(outcomeFor({ location: "src/b.js:1" }, compare), "untouched");
  assert.equal(outcomeFor({ location: "src/a.js:12" }, null), "unknown");
  assert.deepEqual(oldRanges("@@ -5 +5 @@\n@@ -20,0 +21,2 @@"), [[5, 5], [20, 20]]);
});

test("roundFindings dedupes the same finding across inline, JSON and rendered copies", () => {
  const round = { outputs: [
    { kind: "inline", lens: "Cold Read", path: "a.js", line: 3, body: "[MUST FIX] null deref on empty list\n\nFix: guard" },
    { kind: "review", lens: "Cold Read", body: "## Cold Read\n- [MUST FIX] <code>a.js:3</code> — null deref on empty list" },
  ] };
  const rows = roundFindings(round);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].via, "inline");
  assert.equal(rows[0].lens, "cold_read");
});

test("snapshotRows marks findings repeated in a later round as reraised and final-round ones as final_unaddressed", () => {
  const out = (body) => ({ kind: "inline", lens: "Edge Cases", path: "a.js", line: 1, body });
  const snapshot = { number: 1, state: "MERGED", mergedAt: "x", commits: ["h1", "h2"], rounds: [
    { headSha: "h1", reviewedAt: "1", outputs: [out("[SHOULD FIX] empty_input crashes parser_function badly")] },
    { headSha: "h2", reviewedAt: "2", outputs: [out("[SHOULD FIX] empty_input crashes parser_function again")] },
  ] };
  const { rows } = snapshotRows(snapshot, { repo: "o/r", compare: () => [] });
  assert.equal(rows[0].outcome, "reraised");
  assert.equal(rows[1].outcome, "final_unaddressed");
});

test("isAcPass and findingId", () => {
  assert.equal(isAcPass({ lens: "acceptance", detail: "AC-2 [PASS]: fine" }), true);
  assert.equal(isAcPass({ lens: "acceptance", detail: "AC-2 is not tested" }), false);
  assert.equal(isAcPass({ lens: "cold_read", detail: "AC-2 [PASS]" }), false);
  const f = { source: "github", scope: "o/r#1", round: 0, lens: "x", severity: "NITPICK", location: "a:1", detail: "d" };
  assert.equal(findingId(f), findingId({ ...f }));
  assert.notEqual(findingId(f), findingId({ ...f, round: 1 }));
});

test("metrics computes addressed/ignored rates and the last blocking lens", () => {
  const rows = [
    { id: "1", source: "github", lens: "policy", severity: "MUST FIX", outcome: "final_unaddressed", project: "p", acPass: false, detail: "" },
    { id: "2", source: "github", lens: "cold_read", severity: "MUST FIX", outcome: "changed", project: "p", acPass: false, detail: "" },
  ];
  const prs = [{ repo: "p", pr: 1, state: "merged", rounds: [{ verdicts: { policy: "BLOCK", cold_read: "PASS" } }] }];
  const m = metrics({ rows, labels: [], localRuns: [], githubRuns: [], prs });
  assert.equal(m.lenses.find((l) => l.lens === "cold_read").github.mustFixAddressedPct, 100);
  assert.equal(m.lenses.find((l) => l.lens === "policy").github.ignoredPct, 100);
  assert.deepEqual(m.process.lastBlocker, { policy: 1 });
  assert.equal(m.process.mergedWhileBlocked.length, 1);
});

test("parseMarkdownFindings reads heading-scoped bullets, bold-tagged bullets and triage items", async () => {
  const { parseMarkdownFindings } = await import("./ledger-github.mjs");
  const ralph = "## Review: Blind Hunter\n\n### MUST FIX\n- [`src/a.py:23`] int() of env var has no error handling\n- [`src/b.py:101`] size check skipped\n\n### SHOULD FIX\n- nothing tests the retry";
  assert.deepEqual(parseMarkdownFindings(ralph).map((f) => [f.severity, f.location]), [["MUST FIX", "src/a.py:23"], ["MUST FIX", "src/b.py:101"], ["SHOULD FIX", null]]);
  const perLens = "### Blind peer review — Cold Read\n\n- **SHOULD FIX** `py/fapi.py:881` — validator ignores signed requests.  \n  → Extend the validator.";
  assert.deepEqual(parseMarkdownFindings(perLens), [{ lens: "Cold Read", severity: "SHOULD FIX", location: "py/fapi.py:881", detail: "validator ignores signed requests.", recommendation: "Extend the validator." }]);
  const triage = "#### MUST FIX\n\n**[M1] state check crashes on None** (Blind #1)\n- **File**: `src/s.py:41`\n- **Issue**: compare_digest raises TypeError.\n- **Fix**: guard None.\n";
  const [m1] = parseMarkdownFindings(triage);
  assert.equal(m1.severity, "MUST FIX");
  assert.equal(m1.location, "src/s.py:41");
  assert.match(m1.detail, /compare_digest raises/);
  assert.equal(m1.recommendation, "guard None.");
  assert.deepEqual(parseMarkdownFindings("| Lens | Result | MUST FIX |\n|---|---|---|\n| Cold Read | PASS | 0 |"), []);
});

test("findingLens attributes summary findings; codeLoc ignores dotted identifiers", async () => {
  const { findingLens, parseMarkdownFindings } = await import("./ledger-github.mjs");
  assert.equal(findingLens("**Acceptance Criteria**: no test for wss"), "Acceptance Criteria");
  assert.equal(findingLens("**`_caught`** (Edge Cases, `t.py:374`), misses attrs"), "Edge Cases");
  assert.equal(findingLens("plain text (see above)"), null);
  assert.equal(findingLens("**Waits on lock(PUSH) forever.** `a.py:1` (Edge Cases)."), "Edge Cases");
  assert.equal(findingLens("**OWASP Web Top 10**, `a.go:43`: fails open"), "OWASP Web Top 10");
  const [f] = parseMarkdownFindings("### SHOULD FIX\n- **`_caught` collects only `ast.Name`** (Edge Cases, `tests/t.py:374`)\n- Fix: do it");
  assert.equal(f.location, "tests/t.py:374");
  assert.equal(parseMarkdownFindings("### MUST FIX\n- Fix: add a guard").length, 0);
});

test("triageQueue keeps merged, unaddressed MUST FIX findings only", async () => {
  const { triageQueue } = await import("./analyze.mjs");
  const base = { id: "x", source: "github", scope: "o/r#1", prState: "merged", severity: "MUST FIX", outcome: "untouched", acPass: false, lens: "cold_read", location: "a:1", detail: "d" };
  assert.equal(triageQueue([base]).length, 1);
  assert.equal(triageQueue([{ ...base, outcome: "changed" }]).length, 0);
  assert.equal(triageQueue([{ ...base, prState: "open" }]).length, 0);
  assert.equal(triageQueue([{ ...base, severity: "SHOULD FIX" }]).length, 0);
  assert.equal(triageQueue([{ ...base, source: "local" }]).length, 0);
});

test("decode unescapes entities once, never twice", async () => {
  const { decode } = await import("./ledger-github.mjs");
  assert.equal(decode("a&#46;js &#91;PASS&#93; &lt;b&gt; &quot;q&quot; &amp;"), 'a.js [PASS] <b> "q" &');
  assert.equal(decode("&#38;lt;"), "&lt;");
  assert.equal(decode("&amp;lt;"), "&lt;");
  assert.equal(decode("&#x3c;"), "<");
  assert.equal(decode("&#99999999;"), "&#99999999;");
  assert.equal(decode(null), "");
});

test("roundVerdicts folds aliases from structured verdicts and summary tables", async () => {
  const { roundVerdicts } = await import("./ledger-github.mjs");
  const round = { outputs: [
    { kind: "review", lens: "Blind Hunter", verdict: "BLOCK" },
    { kind: "inline", lens: "Viper", verdict: "BLOCK" },
    { kind: "comment", lens: null, verdict: "PASS", lensVerdicts: [{ lens: "Edge Cases", verdict: "PASS" }, { lens: "Cold Read", verdict: "PASS" }] },
  ] };
  assert.deepEqual(roundVerdicts(round), { cold_read: "BLOCK", edge_case: "PASS" });
});

test("blocked matches whole verdicts only", async () => {
  const { blocked } = await import("./analyze.mjs");
  assert.equal(blocked("BLOCK"), true);
  assert.equal(blocked(" block "), true);
  assert.equal(blocked("CHANGES_REQUESTED"), true);
  assert.equal(blocked("NON-BLOCKING"), false);
  assert.equal(blocked("UNBLOCKED"), false);
  assert.equal(blocked("PASS"), false);
  assert.equal(blocked(null), false);
});

test("report renders totals, per-lens rows and the triage count", async () => {
  const { metrics, report } = await import("./analyze.mjs");
  const rows = [{ id: "1", source: "github", lens: "edge_case", severity: "MUST FIX", outcome: "changed", project: "p", acPass: false, detail: "d", at: "2026-01-02" }];
  const m = metrics({ rows, labels: [], localRuns: [], githubRuns: [], prs: [] });
  const md = report(m);
  assert.match(md, /\*\*1\*\* findings/);
  assert.match(md, /\| edge_case \| 1 \| 1\/0\/0 \|/);
  assert.match(md, /Triage queue .*: 0 findings/);
});

test("mergeArchive creates the archive on a first empty run, dedupes, and replaces runs that finished later", async () => {
  const { mergeArchive } = await import("./run.mjs");
  const { readJsonl } = await import("./lib/ledger.mjs");
  const dir = mkdtempSync(join(tmpdir(), "archive-"));
  const archive = join(dir, "local-runs.jsonl"), fresh = join(dir, "fresh.jsonl");
  writeFileSync(fresh, "\n");
  assert.equal(mergeArchive(archive, fresh), 0);
  assert.deepEqual(readJsonl(archive), []);
  writeFileSync(fresh, JSON.stringify({ runId: "a", finishedAt: "1" }) + "\n");
  assert.equal(mergeArchive(archive, fresh), 1);
  assert.equal(mergeArchive(archive, fresh), 0);
  writeFileSync(fresh, JSON.stringify({ runId: "a", finishedAt: "2", findings: [1] }) + "\n");
  assert.equal(mergeArchive(archive, fresh), 1);
  assert.deepEqual(readJsonl(archive), [{ runId: "a", finishedAt: "2", findings: [1] }]);
});

test("readJsonl skips a torn line instead of throwing", async () => {
  const { readJsonl } = await import("./lib/ledger.mjs");
  const dir = mkdtempSync(join(tmpdir(), "jsonl-"));
  writeFileSync(join(dir, "x.jsonl"), '{"a":1}\n{"b":\n{"c":3}\n');
  assert.deepEqual(readJsonl(join(dir, "x.jsonl")), [{ a: 1 }, { c: 3 }]);
});

test("validLabels drops foreign ids, duplicates, out-of-enum values and extra fields", async () => {
  const { validLabels } = await import("./classify.mjs");
  const ok = { id: "a", category: "logic", quality: "actionable", severity_fit: "right" };
  assert.deepEqual(validLabels([ok, { ...ok }, { ...ok, id: "zz" }, { ...ok, id: "b", quality: "great" }, { id: "c", category: "logic", quality: "vague", severity_fit: "right", extra: "<script>" }], ["a", "b", "c"]),
    [ok, { id: "c", category: "logic", quality: "vague", severity_fit: "right" }]);
  assert.deepEqual(validLabels(null, ["a"]), []);
});

test("outcome edge cases: range locations, rounds without a SHA, basename-only edits", async () => {
  const { outcomeFor, snapshotRows } = await import("./ledger-github.mjs");
  assert.equal(outcomeFor({ location: "src/a.js:12-15" }, [{ filename: "src/a.js", patch: "@@ -10,3 +10,4 @@" }]), "changed");
  const snapshot = { number: 1, state: "MERGED", mergedAt: "x", commits: [], rounds: [{ headSha: null, reviewedAt: "1", outputs: [{ kind: "inline", lens: "Cold Read", path: "a.js", line: 1, body: "[MUST FIX] bad" }] }] };
  assert.equal(snapshotRows(snapshot, { repo: "o/r" }).rows[0].outcome, "unknown");
  assert.equal(actedOn({ location: "src/a/index.ts:1" }, [{ path: "/r/other/index.ts", at: "2" }], "1"), false);
  assert.equal(actedOn({ location: "src/a/index.ts:1" }, [{ path: "/r/src/a/index.ts", at: "2" }], "1"), true);
  assert.equal(actedOn({ location: "a.ts:1" }, [{ path: "/r/a.ts", at: "2" }], null), null);
});

test("lensRuns yields nothing when the projects directory does not exist", () => {
  assert.deepEqual([...lensRuns(join(tmpdir(), "no-such-projects-dir-" + Date.now()))], []);
});

test("sample is deterministic per seed, caps at n, and promptSha256 is stable", async () => {
  const { sample, promptSha256 } = await import("./classify.mjs");
  const rows = Array.from({ length: 50 }, (_, i) => ({ id: `id${i}` }));
  const ids = (r) => r.map((x) => x.id);
  assert.deepEqual(ids(sample(rows, 10, "1")), ids(sample([...rows].reverse(), 10, "1")));
  assert.notDeepEqual(ids(sample(rows, 50, "1")), ids(sample(rows, 50, "2")));
  assert.equal(sample(rows, 10, "1").length, 10);
  assert.equal(sample(rows, 500, "1").length, 50);
  assert.match(promptSha256(), /^[0-9a-f]{64}$/);
  assert.equal(promptSha256(), promptSha256());
});

test("positiveInt rejects zero, negatives and non-numbers", async () => {
  const { positiveInt } = await import("./classify.mjs");
  assert.equal(positiveInt("40", "--batch"), 40);
  for (const bad of ["0", "-3", "abc", "1.5", ""]) assert.throws(() => positiveInt(bad, "--batch"), /--batch/);
});

test("runBatches counts failures, sums cost and stops at the cost ceiling", async () => {
  const { runBatches } = await import("./classify.mjs");
  const todo = Array.from({ length: 5 }, (_, i) => ({ id: `id${i}` }));
  const appended = [];
  let n = 0;
  const call = (batch) => { if (n++ === 1) throw new Error("auth expired"); return { labels: batch.map((f) => ({ id: f.id })), costUsd: 0.5 }; };
  const r = runBatches(todo, 2, { call, append: (ls) => appended.push(...ls), log: () => {} });
  assert.deepEqual(r, { batches: 3, failed: 1, labelled: 3, costUsd: 1, stoppedAtCap: false });
  assert.deepEqual(appended.map((l) => l.id), ["id0", "id1", "id4"]);
  const capped = runBatches(todo, 2, { call: (b) => ({ labels: b.map((f) => ({ id: f.id })), costUsd: 1 }), append: () => {}, log: () => {}, maxCostUsd: 1.5 });
  assert.equal(capped.batches, 2);
  assert.equal(capped.stoppedAtCap, true);
});

test("publicSource validates the corpus config before any harvest", async () => {
  const { publicSource } = await import("./run.mjs");
  assert.throws(() => publicSource({}), /sources/);
  assert.throws(() => publicSource({ sources: [{ visibility: "private", name: "p" }] }), /exactly one public source/);
  assert.throws(() => publicSource({ sources: [{ visibility: "public", name: "a" }, { visibility: "public", name: "b" }] }), /exactly one public source/);
  assert.deepEqual(publicSource({ sources: [{ visibility: "public", name: "a", owner: "o" }, { visibility: "private", name: "p" }] }), { visibility: "public", name: "a", owner: "o" });
});

test("snapshotRows does not trust the last commit of a truncated commit list as the final head", () => {
  const snapshot = { number: 1, state: "MERGED", mergedAt: "x", flags: ["commits_truncated"], commits: ["h1"], rounds: [
    { headSha: "h1", reviewedAt: "1", outputs: [{ kind: "inline", lens: "Cold Read", path: "a.js", line: 1, body: "[MUST FIX] bad thing" }] },
  ] };
  assert.equal(snapshotRows(snapshot, { repo: "o/r", compare: () => [] }).rows[0].outcome, "unknown");
});

test("parseMarkdownFindings drops the lens at a heading that names no lens", async () => {
  const { parseMarkdownFindings } = await import("./ledger-github.mjs");
  const body = "## Cold Read\n### MUST FIX\n- `a.js:1` null deref\n## Other notes\n### SHOULD FIX\n- `b.js:2` stale doc";
  assert.deepEqual(parseMarkdownFindings(body).map((f) => f.lens ?? null), ["Cold Read", null]);
});

test("roundFindings reads JSON-envelope findings and keeps the inline copy of a duplicate", () => {
  const round = { outputs: [
    { kind: "inline", lens: "Edge Cases", path: "a.js", line: 3, body: "[MUST FIX] crash on empty list\n\nFix: guard" },
    { kind: "comment", lens: "Edge Cases", author: "someone", body: "{}", findings: [
      { severity: "MUST FIX", location: "a.js:3", detail: "crash on empty list", recommendation: "guard" },
      { severity: "SHOULD FIX", location: "b.js:9", detail: "retry has no cap &amp; no backoff", recommendation: "cap it" },
    ] },
  ] };
  const rows = roundFindings(round);
  assert.deepEqual(rows.map((r) => [r.via, r.severity, r.location]), [["inline", "MUST FIX", "a.js:3"], ["json", "SHOULD FIX", "b.js:9"]]);
  assert.equal(rows[1].detail, "retry has no cap & no backoff");
  assert.equal(rows[1].lens, "edge_case");
  assert.equal(rows[1].author, "someone");
});

test("snapshotRows flags rounds whose compare range includes a merge commit", () => {
  const snapshot = { number: 1, state: "MERGED", mergedAt: "x", commits: ["h1", "h2"], rounds: [
    { headSha: "h1", reviewedAt: "1", flags: [], outputs: [{ kind: "inline", lens: "Cold Read", path: "a.js", line: 1, body: "[MUST FIX] bad thing" }] },
  ] };
  const merged = snapshotRows(snapshot, { repo: "o/r", compare: () => ({ files: [{ filename: "a.js", patch: "@@ -1,2 +1,2 @@" }], merged: true }) }).rows[0];
  assert.equal(merged.outcome, "changed");
  assert.ok(merged.flags.includes("merge_in_range"));
  const plain = snapshotRows(snapshot, { repo: "o/r", compare: () => [{ filename: "a.js", patch: "@@ -1,2 +1,2 @@" }] }).rows[0];
  assert.equal(plain.outcome, "changed");
  assert.ok(!plain.flags.includes("merge_in_range"));
});

// ---- #246 follow-ups ----

const tmp = (p) => mkdtempSync(join(tmpdir(), p));

test("compareFiles writes the cache atomically and reuses it (AC-3)", async () => {
  const { compareFiles } = await import("./ledger-github.mjs");
  const { readdirSync } = await import("node:fs");
  const cache = tmp("cmp-");
  let calls = 0;
  const run = () => { calls++; return JSON.stringify({ files: [{ filename: "a.js", patch: "@@ -1 +1 @@" }], merged: false, commits: 1, totalCommits: 1 }); };
  const first = compareFiles("o/r", "a".repeat(40), "b".repeat(40), cache, { run });
  assert.deepEqual(first.files.map((f) => f.filename), ["a.js"]);
  assert.deepEqual(compareFiles("o/r", "a".repeat(40), "b".repeat(40), cache, { run }), first);
  assert.equal(calls, 1, "second call is served from the cache");
  assert.deepEqual(readdirSync(cache).filter((f) => !f.endsWith(".json")), [], "no temp file left behind");
});

test("compareFiles never caches a failure (AC-3)", async () => {
  const { compareFiles } = await import("./ledger-github.mjs");
  const { readdirSync } = await import("node:fs");
  const cache = tmp("cmp-");
  let calls = 0;
  const failing = () => { calls++; throw new Error("rate limited"); };
  assert.equal(compareFiles("o/r", "a".repeat(40), "b".repeat(40), cache, { run: failing }), null);
  assert.equal(compareFiles("o/r", "a".repeat(40), "b".repeat(40), cache, { run: failing }), null);
  assert.equal(calls, 2);
  assert.deepEqual(readdirSync(cache), []);
});

test("compareFiles treats a torn or empty cache entry as a miss and refetches", async () => {
  const { compareFiles } = await import("./ledger-github.mjs");
  const cache = tmp("cmp-");
  const base = "a".repeat(40), head = "b".repeat(40);
  const path = join(cache, `o__r__${base.slice(0, 12)}__${head.slice(0, 12)}.json`);
  const run = () => JSON.stringify({ files: [], merged: false, commits: 1, totalCommits: 1 });
  for (const torn of ['{"files": [', "", "null"]) {
    writeFileSync(path, torn);
    assert.deepEqual(compareFiles("o/r", base, head, cache, { run }).files, []);
  }
  const { readFileSync } = await import("node:fs");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).files, [], "the torn entry was replaced");
});

test("compareTruncated detects the 300-file and commit caps", async () => {
  const { compareTruncated } = await import("./ledger-github.mjs");
  const files = (n) => Array.from({ length: n }, (_, i) => ({ filename: `f${i}` }));
  assert.equal(compareTruncated({ files: files(299), commits: 3, totalCommits: 3 }), false);
  assert.equal(compareTruncated({ files: files(300), commits: 3, totalCommits: 3 }), true);
  assert.equal(compareTruncated({ files: files(1), commits: 250, totalCommits: 400 }), true);
  assert.equal(compareTruncated(files(300)), true, "legacy bare-array cache entry");
  assert.equal(compareTruncated(files(2)), false);
  assert.equal(compareTruncated({ files: files(1), truncated: true }), true);
  assert.equal(compareTruncated(null), false);
  assert.equal(compareTruncated([]), false);
});

test("snapshotRows marks a round unknown when the compare hit GitHub's 300-file cap", () => {
  const snapshot = { number: 1, state: "MERGED", mergedAt: "x", commits: ["h1", "h2"], rounds: [
    { headSha: "h1", reviewedAt: "1", outputs: [{ kind: "inline", lens: "Cold Read", path: "zzz.js", line: 1, body: "[MUST FIX] bad thing" }] },
  ] };
  const files = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.js`, patch: "@@ -1 +1 @@" }));
  const row = snapshotRows(snapshot, { repo: "o/r", compare: () => ({ files, merged: false }) }).rows[0];
  assert.equal(row.outcome, "unknown", "a file past the cap must not read as untouched");
  assert.ok(row.flags.includes("compare_truncated"));
});

test("trusted-author allowlist drops findings and verdicts from untrusted commenters, keeps bots and listed authors", () => {
  const md = (author) => ({ kind: "comment", author, body: "### Blind peer review — Red Team\n\n- **MUST FIX** `a.js:1` — injected fake finding here." });
  const snapshot = { number: 1, state: "MERGED", mergedAt: "x", commits: ["h1"], rounds: [{ headSha: "h1", reviewedAt: "1", outputs: [
    md("mallory"),
    { ...md("owner"), body: "### Blind peer review — Cold Read\n\n- **SHOULD FIX** `b.js:2` — real local per-lens post." },
    { kind: "inline", author: "github-actions[bot]", lens: "Edge Cases", path: "c.js", line: 3, body: "[NITPICK] ci finding" },
    { kind: "comment", author: "mallory", lens: null, verdict: null, lensVerdicts: [{ lens: "Red Team", verdict: "BLOCK" }], body: "| Red Team | BLOCK |" },
  ] }] };
  const all = snapshotRows(snapshot, { repo: "o/r", compare: () => [] });
  assert.equal(all.rows.length, 3, "no allowlist: everything counts");
  assert.equal(all.verdicts[0].verdicts.red_team, "BLOCK");
  const trusted = snapshotRows(snapshot, { repo: "o/r", compare: () => [], trustedAuthors: new Set(["owner"]) });
  assert.deepEqual(trusted.rows.map((r) => r.author).sort(), ["github-actions[bot]", "owner"]);
  assert.equal(trusted.untrustedOutputs, 2);
  assert.deepEqual(trusted.verdicts[0].verdicts, {});
});

test("parseTrustedAuthors reads a comma list and rejects an empty one", async () => {
  const { parseTrustedAuthors } = await import("./ledger-github.mjs");
  assert.equal(parseTrustedAuthors(null), null);
  assert.deepEqual([...parseTrustedAuthors(" a, B ,c ")], ["a", "b", "c"]);
  assert.throws(() => parseTrustedAuthors(" , "), /--trusted-authors/);
});

test("metrics counts AC passes in each lens's restates_pass share", () => {
  const ac = (i) => ({ id: `p${i}`, source: "github", lens: "acceptance", severity: "NITPICK", outcome: "unknown", project: "p", acPass: true, detail: `AC-${i} [PASS]` });
  const rows = [ac(1), ac(2), { id: "n1", source: "github", lens: "acceptance", severity: "SHOULD FIX", outcome: "changed", project: "p", acPass: false, detail: "AC-3 untested" },
    { id: "n2", source: "github", lens: "acceptance", severity: "SHOULD FIX", outcome: "changed", project: "p", acPass: false, detail: "AC-4 fine" }];
  const labels = [{ id: "n1", category: "test_gap", quality: "actionable", severity_fit: "right" }, { id: "n2", category: "ac_traceability", quality: "restates_pass", severity_fit: "too_high" }];
  const fresh = rows.map((r) => ({ ...r })); // metrics() writes labels onto rows
  const lens = metrics({ rows, labels, localRuns: [], githubRuns: [], prs: [] }).lenses[0];
  // 2 deterministic passes + half of the 2 unlabelled-pass findings = 3 of 4.
  assert.equal(lens.restatesPassPct, 75);
  assert.equal(lens.actionablePct, 50, "AC passes do not dilute the labelled sample");
  const unlabelled = metrics({ rows: fresh, labels: [], localRuns: [], githubRuns: [], prs: [] }).lenses[0];
  assert.equal(unlabelled.restatesPassPct, 50, "with no labels, AC passes alone");
});

test("selectRows drops labelled ids and AC passes before sampling (AC-4)", async () => {
  const { selectRows, sample } = await import("./classify.mjs");
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: `id${i}`, acPass: i % 10 === 0 }));
  const first = selectRows(rows, { sample: 10, seed: "1" });
  assert.equal(first.length, 10);
  assert.ok(first.every((r) => !r.acPass), "AC passes skipped by default");
  const second = selectRows(rows, { sample: 10, seed: "1", done: new Set(first.map((r) => r.id)) });
  assert.equal(second.length, 10, "a later cycle labels a full sample of new findings");
  assert.ok(second.every((r) => !first.some((f) => f.id === r.id)));
  assert.ok(selectRows(rows, { all: true, includeAcPass: true }).some((r) => r.acPass));
  assert.equal(selectRows(rows, { all: true }).length, 27);
  assert.throws(() => selectRows(rows, {}), /--sample <N> or --all/);
  assert.deepEqual(selectRows(rows, { sample: 5, seed: "1" }), sample(rows.filter((r) => !r.acPass), 5, "1"));
});

test("claudeArgs pins the model and disables tools, MCP, settings and persistence (AC-4)", async () => {
  const { claudeArgs, SCHEMA } = await import("./classify.mjs");
  const args = claudeArgs("claude-sonnet-5-5");
  const flag = (k) => args[args.indexOf(k) + 1];
  assert.equal(args[0], "-p");
  assert.equal(flag("--model"), "claude-sonnet-5-5");
  assert.equal(flag("--tools"), "");
  assert.equal(flag("--setting-sources"), "");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(args.includes("--no-session-persistence"));
  assert.deepEqual(JSON.parse(flag("--json-schema")), SCHEMA);
  assert.ok(!args.some((a) => /Findings:/.test(a)), "finding text goes on stdin, never argv");
});

test("runBatches counts a batch that returns 0 labels as a failure", async () => {
  const { runBatches } = await import("./classify.mjs");
  const todo = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const r = runBatches(todo, 1, { call: (b) => ({ labels: b[0].id === "b" ? [] : [{ id: b[0].id }], costUsd: 0.1 }), append: () => {}, log: () => {} });
  assert.equal(r.failed, 1);
  assert.equal(r.labelled, 2);
});

test("maxCostUsd has a finite default and accepts an explicit ceiling", async () => {
  const { maxCostUsd, DEFAULT_MAX_COST_USD } = await import("./classify.mjs");
  assert.ok(Number.isFinite(DEFAULT_MAX_COST_USD) && DEFAULT_MAX_COST_USD > 0);
  assert.equal(maxCostUsd(null), DEFAULT_MAX_COST_USD);
  assert.equal(maxCostUsd("2.5"), 2.5);
  for (const bad of ["0", "-1", "abc", "Infinity"]) assert.throws(() => maxCostUsd(bad), /--max-cost-usd/);
});

test("harvestRun skips and counts malformed findings instead of aborting", () => {
  const root = tmp("insights-");
  const sub = join(root, "proj", "sess", "subagents");
  mkdirSync(sub, { recursive: true });
  const env = { lens: "x", summary: "s", findings: [null, 7, "str", { severity: "NITPICK", location: "a.js:1", detail: 42 }, { severity: "MUST FIX", location: "b.js:2", detail: "ok" }] };
  writeFileSync(join(sub, "agent-1.jsonl"), JSON.stringify({ type: "assistant", timestamp: "2026-01-01T00:00:00Z", message: { content: [{ type: "text", text: JSON.stringify(env) }] } }));
  const run = harvestRun(join(sub, "agent-1.jsonl"), { agentType: "blind-peer-review:cold_read" }, { edits: [], cwd: null, branch: null });
  assert.equal(run.skippedFindings, 3);
  assert.deepEqual(run.findings.map((f) => f.detail), ["42", "ok"]);
});

test("loadLedger skips and counts malformed archived findings", async () => {
  const { loadLedger } = await import("./lib/ledger.mjs");
  const dir = tmp("ledger-");
  writeFileSync(join(dir, "local-runs.jsonl"), [
    { project: "p", session: "s", runId: "r1", lens: "cold_read", findings: [null, { severity: "MUST FIX", location: "a:1", detail: "d" }, { severity: "NITPICK", detail: null }] },
    { project: "p", session: "s", runId: "r2", lens: "cold_read", findings: null },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const errs = [];
  const orig = console.error;
  console.error = (m) => errs.push(m);
  try {
    const rows = loadLedger({ local: dir });
    assert.deepEqual(rows.map((r) => r.detail), ["d"]);
  } finally { console.error = orig; }
  assert.ok(errs.some((e) => /skipped 2 malformed/.test(e)), errs.join("\n"));
});

test("harvest-local main records model and usage, and refuses to overwrite its output (AC-1)", async () => {
  const { main } = await import("./harvest-local.mjs");
  const { readFileSync } = await import("node:fs");
  const root = tmp("insights-");
  const sub = join(root, "proj", "sess", "subagents");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(root, "proj", "sess.jsonl"), JSON.stringify({ type: "user", cwd: "/w", gitBranch: "b", timestamp: "2026-01-01T00:00:00Z" }) + "\n");
  writeFileSync(join(sub, "agent-1.meta.json"), JSON.stringify({ agentType: "blind-peer-review:edge_case" }));
  writeFileSync(join(sub, "agent-1.jsonl"), [
    { type: "user", timestamp: "2026-01-01T00:00:00Z", message: { content: "review" } },
    { type: "assistant", timestamp: "2026-01-01T00:00:30Z", message: { model: "claude-x", usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, output_tokens: 3 }, content: [{ type: "tool_use", name: "Read", input: {} }] } },
    { type: "assistant", timestamp: "2026-01-01T00:01:00Z", message: { model: "claude-x", usage: { input_tokens: 4, output_tokens: 2 }, content: [{ type: "text", text: JSON.stringify({ lens: "Edge Cases", summary: "s", findings: [{ severity: "SHOULD FIX", location: "a.js:1", detail: "d" }] }) }] } },
  ].map((l) => JSON.stringify(l)).join("\n"));
  const out = join(tmp("out-"), "h");
  const summary = main(["--out", out, "--projects", root]);
  assert.equal(summary.runs, 1);
  assert.equal(summary.findings, 1);
  const [run] = readFileSync(join(out, "local-runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(run.model, "claude-x");
  assert.deepEqual(run.usage, { input: 20, output: 5 });
  assert.equal(run.toolCalls, 1);
  assert.equal(run.durationMs, 60_000);
  assert.equal(run.cwd, "/w");
  assert.deepEqual(run.findings.map((f) => [f.severity, f.location, f.detail]), [["SHOULD FIX", "a.js:1", "d"]]);
  assert.throws(() => main(["--out", out, "--projects", root]), /Refusing to overwrite/);
});
