// Offline tests for the shared lens-output parser (#230). No model calls: the
// end-to-end cases run run-local.mjs and dispatch.mjs against a stub pi.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { changedLines, extractReviewJson, findingsOutsideDiff, parseReviewOutput } from "./review-output.mjs";
import * as dispatchModule from "./dispatch.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LENS = "Security Review";
const review = { lens: LENS, summary: "one finding", findings: [
  { severity: "MUST FIX", location: "add.js:2", detail: "subtracts", recommendation: "add" },
] };
const body = JSON.stringify(review, null, 2);
const fence = (text, tag = "json") => "```" + tag + "\n" + text + "\n```";

// ── extraction ──

test("bare JSON is accepted, with surrounding whitespace", () => {
  assert.deepEqual(extractReviewJson(`\n  ${body}\n\n`), { ok: true, json: review });
});

test("a single fenced block is accepted, tagged json, JSON or untagged", () => {
  for (const tag of ["json", "JSON", ""]) {
    assert.deepEqual(extractReviewJson(fence(body, tag)), { ok: true, json: review }, `tag ${JSON.stringify(tag)}`);
  }
});

test("prose before and after exactly one fenced JSON block is accepted (#230)", () => {
  const out = `I reviewed the diff and found one problem.\n\n${fence(body)}\n\nLet me know if you need more.`;
  assert.deepEqual(extractReviewJson(out), { ok: true, json: review });
  // The live shape from #230: one line of prose, then the fence, nothing after.
  assert.deepEqual(extractReviewJson(`Here is my review:\n${fence(body)}`), { ok: true, json: review });
});

test("two or more fenced blocks are rejected, not guessed between", () => {
  const two = `${fence(body)}\nand also\n${fence(JSON.stringify({ ...review, findings: [] }))}`;
  const r = extractReviewJson(two);
  assert.equal(r.ok, false);
  assert.match(r.why, /2 fenced blocks/);
  // Even when only one of them is JSON: the output is ambiguous about which
  // block is "the" answer, so it is not read.
  const mixed = `${fence("const x = 1;", "js")}\n${fence(body)}`;
  assert.equal(extractReviewJson(mixed).ok, false);
});

test("prose with no fence, an unclosed fence, and empty output are rejected", () => {
  assert.equal(extractReviewJson(`Here you go: ${JSON.stringify(review)}`).ok, false);
  assert.equal(extractReviewJson("```json\n" + body).ok, false);
  assert.equal(extractReviewJson("").ok, false);
  assert.equal(extractReviewJson("   \n").ok, false);
  assert.equal(extractReviewJson(fence("{not json")).ok, false);
});

test("a fence marker inside a JSON string is not a fence", () => {
  // Inside a JSON string a newline is escaped, so ``` there never starts a line.
  const withCode = { ...review, findings: [{ ...review.findings[0], detail: "see\n```js\nx()\n```" }] };
  assert.deepEqual(extractReviewJson(JSON.stringify(withCode)), { ok: true, json: withCode });
  assert.deepEqual(extractReviewJson(`Review:\n${fence(JSON.stringify(withCode, null, 2))}`), { ok: true, json: withCode });
});

// ── parse + validate ──

test("parseReviewOutput validates the extracted object against the findings contract", () => {
  assert.deepEqual(parseReviewOutput(`ok:\n${fence(body)}`, { lens: LENS }), { ok: true, review, outside: [] });
  const wrongLens = parseReviewOutput(body, { lens: "Cold Read" });
  assert.equal(wrongLens.ok, false);
  assert.equal(wrongLens.class, "invalid_output");
  assert.match(wrongLens.why, /expected lens/);
  assert.deepEqual(wrongLens.parsed, review, "a parsed-but-invalid object is kept for salvageLeads");
  const badSeverity = parseReviewOutput(JSON.stringify({ ...review, findings: [{ ...review.findings[0], severity: "BLOCKER" }] }), { lens: LENS });
  assert.equal(badSeverity.ok, false);
  assert.match(badSeverity.why, /invalid severity/);
});

test("an output that cannot be parsed is classified invalid_output", () => {
  for (const text of ["Looks good to me!", `${fence(body)}\n${fence(body)}`, "", "```json\n{"]) {
    const r = parseReviewOutput(text, { lens: LENS });
    assert.equal(r.ok, false, text);
    assert.equal(r.class, "invalid_output", text);
    assert.equal(r.parsed, null);
  }
});

test("dispatch.mjs and run-local.mjs share the one parser", () => {
  assert.equal(dispatchModule.unfence, undefined, "the old whole-output-only unfence is gone");
  for (const f of ["dispatch.mjs", "run-local.mjs"]) {
    const src = readFileSync(join(ROOT, "scripts", f), "utf8");
    assert.match(src, /from "\.\/review-output\.mjs"/, f);
    assert.doesNotMatch(src, /JSON\.parse\((out|text|unfence)/, `${f} parses lens output itself`);
  }
});

// ── end to end, stub pi ──

function repoWithChange(t) {
  const repo = mkdtempSync(join(tmpdir(), "bpr-review-output-"));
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

function stubPi(repo, stdout) {
  const bin = join(repo, "stub-pi.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
import { readFileSync } from "node:fs";
readFileSync(0, "utf8");
process.stdout.write(${JSON.stringify(stdout)});
`);
  chmodSync(bin, 0o755);
  return bin;
}

const cleanEnv = (repo, extra) => ({ PATH: process.env.PATH, HOME: repo, TMPDIR: tmpdir(), ...extra });

test("run-local: prose plus one fenced JSON block is a review, not a FAILED lens", (t) => {
  const repo = repoWithChange(t);
  const pi = stubPi(repo, `I found the planted bug.\n${fence(body)}\n`);
  const run = spawnSync(process.execPath, [join(ROOT, "scripts/run-local.mjs"), "--lens", "security"], {
    cwd: repo, encoding: "utf8", env: cleanEnv(repo, { PI_BIN: pi }),
  });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /BLOCK\s+Security Review \(1 MUST FIX\)/);
  assert.doesNotMatch(run.stdout, /FAILED/);
});

test("run-local: two fenced blocks fail the lens as invalid_output", (t) => {
  const repo = repoWithChange(t);
  const pi = stubPi(repo, `${fence(body)}\n${fence(body)}\n`);
  const run = spawnSync(process.execPath, [join(ROOT, "scripts/run-local.mjs"), "--lens", "security"], {
    cwd: repo, encoding: "utf8", env: cleanEnv(repo, { PI_BIN: pi }),
  });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /FAILED\s+Security Review/);
  const report = JSON.parse(readFileSync(join(repo, ".blind-peer-review/out/review-summary.json"), "utf8"));
  assert.equal(report.tooling[0].class, "invalid_output");
});

test("dispatch: prose plus one fenced JSON block is a review, not a FAILED lens", (t) => {
  const repo = repoWithChange(t);
  const pi = stubPi(repo, `Done.\n${fence(JSON.stringify({ ...review, findings: [] }))}\nThanks.`);
  const diff = spawnSync("git", ["diff", "main"], { cwd: repo, encoding: "utf8" }).stdout;
  writeFileSync(join(repo, "diff.patch"), diff);
  const run = spawnSync(process.execPath, [join(ROOT, "scripts/dispatch.mjs"), "--repo", repo, "--diff", "diff.patch",
    "--lens", "security", "--reviewer", "command"], {
    encoding: "utf8", env: cleanEnv(repo, { BPR_REVIEWER_CMD: JSON.stringify([pi]), XDG_CONFIG_HOME: join(repo, "xdg") }),
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /Verdict: PASS/);
});

// ── changedLines: hunk state, not line prefixes (review of #239) ─────────────

test("changedLines: a removed line starting '-- ' or an added line starting '++ ' is hunk content, not a file header", () => {
  const diff = [
    "diff --git a/q.sql b/q.sql",
    "--- a/q.sql",
    "+++ b/q.sql",
    "@@ -1,3 +1,3 @@",
    " select 1;",
    "--- a SQL comment, removed",
    "+++ b/evil.js",
    " select 2;",
    "@@ -10,1 +10,2 @@",
    " x",
    "+y",
    "",
  ].join("\n");
  const changed = changedLines(diff);
  assert.deepEqual([...changed.keys()], ["q.sql"]);
  assert.deepEqual(changed.get("q.sql"), [[1, 3], [10, 11]]);
});

test("changedLines: headers are recognised again after a hunk ends, and b/ prefixes are stripped", () => {
  const diff = [
    "diff --git a/a.js b/a.js", "--- a/a.js", "+++ b/a.js", "@@ -1 +1 @@", "-x", "+y",
    "diff --git a/b.js b/b.js", "--- a/b.js", "+++ b/b.js", "@@ -4,0 +5,1 @@", "+z",
    "",
  ].join("\n");
  const changed = changedLines(diff);
  assert.deepEqual(changed.get("a.js"), [[1, 1]]);
  assert.deepEqual(changed.get("b.js"), [[5, 5]]);
});

test("changedLines: a hunk that only deletes lines anchors at its new-side position", () => {
  // `+7,0`: the removed lines were after new line 7, so 7 and 8 bracket them.
  const diff = ["diff --git a/d.js b/d.js", "--- a/d.js", "+++ b/d.js", "@@ -8,2 +7,0 @@", "-gone();", "-gone();", ""].join("\n");
  const changed = changedLines(diff);
  assert.deepEqual(changed.get("d.js"), [[7, 8]]);
  const f = (location) => ({ severity: "MUST FIX", location, detail: "d", recommendation: "r" });
  assert.deepEqual(findingsOutsideDiff([f("d.js:7"), f("d.js:8")], changed), []);
  assert.deepEqual(findingsOutsideDiff([f("d.js:30")], changed).map((x) => x.index), [0]);
  // At the top of a file (`+0,0`) the anchor is line 1.
  assert.deepEqual(changedLines(["--- a/t.js", "+++ b/t.js", "@@ -1,1 +0,0 @@", "-x", ""].join("\n")).get("t.js"), [[1, 1]]);
});

// ── finding locations are normalised before they are judged (#254) ───────────

test("a location is normalised: a trailing :col, a/ and b/ prefixes, ./, backslashes", () => {
  const changed = changedLines(["diff --git a/src/add.js b/src/add.js", "--- a/src/add.js", "+++ b/src/add.js", "@@ -1,3 +1,3 @@", " a", "-b", "+c", " d", ""].join("\n"));
  const f = (location) => ({ severity: "MUST FIX", location, detail: "d", recommendation: "r" });
  const inside = ["src/add.js:2", "src/add.js:2:14", "b/src/add.js:2", "a/src/add.js:2", "./src/add.js:2", "src\\add.js:2", "src/add.js:1-3:7"];
  assert.deepEqual(findingsOutsideDiff(inside.map(f), changed), [], "every spelling points into the change");
  assert.deepEqual(findingsOutsideDiff([f("src/add.js:9:1"), f("b/src/other.js:2")], changed).map((x) => x.index), [0, 1]);
});

test("an absolute or Windows location is read against the repo root, else matched on a path boundary", () => {
  const changed = changedLines(["--- a/src/add.js", "+++ b/src/add.js", "@@ -1,1 +1,1 @@", "-a", "+b", ""].join("\n"));
  const f = (location) => ({ severity: "NITPICK", location, detail: "d", recommendation: "r" });
  assert.deepEqual(findingsOutsideDiff([f("/home/me/repo/src/add.js:1")], changed, { root: "/home/me/repo" }), []);
  assert.deepEqual(findingsOutsideDiff([f("/home/me/repo/src/add.js:1")], changed), [], "no root: the suffix at a / boundary");
  assert.deepEqual(findingsOutsideDiff([f("C:\\work\\repo\\src\\add.js:1:3")], changed, { root: "C:\\work\\repo" }), []);
  assert.deepEqual(findingsOutsideDiff([f("C:\\work\\repo\\src\\add.js:1")], changed), []);
  // A root spelled in another case is not stripped, and the / boundary still places it.
  const caseChanged = changedLines(["--- a/Src/add.js", "+++ b/Src/add.js", "@@ -1,1 +1,1 @@", "-a", "+b", ""].join("\n"));
  assert.deepEqual(findingsOutsideDiff([f("c:\\Work\\Repo\\Src\\add.js:1")], caseChanged, { root: "C:\\work\\repo" }), []);
  assert.deepEqual(findingsOutsideDiff([f("c:\\Work\\Repo\\Src\\other.js:1")], caseChanged, { root: "C:\\work\\repo" }).map((x) => x.index), [0]);
  // A boundary, not a substring: xsrc/add.js is another file.
  assert.deepEqual(findingsOutsideDiff([f("/home/me/repo/xsrc/add.js:1"), f("/home/me/repo/src/add.js:5")], changed).map((x) => x.index), [0, 1]);
});

test("git's quoted paths are unquoted, in diff headers and in locations", () => {
  const diff = [
    'diff --git "a/sp ace.js" "b/sp ace.js"', '--- "a/sp ace.js"', '+++ "b/sp ace.js"', "@@ -1,1 +1,1 @@", "-a", "+b",
    'diff --git "a/caf\\303\\251.js" "b/caf\\303\\251.js"', '--- "a/caf\\303\\251.js"', '+++ "b/caf\\303\\251.js"', "@@ -1,1 +1,1 @@", "-a", "+b",
    'diff --git "a/tab\\tq\\"x.js" "b/tab\\tq\\"x.js"', '--- "a/tab\\tq\\"x.js"', '+++ "b/tab\\tq\\"x.js"', "@@ -1,1 +1,1 @@", "-a", "+b", "",
  ].join("\n");
  const changed = changedLines(diff);
  assert.deepEqual(changed.get("sp ace.js"), [[1, 1]]);
  assert.deepEqual(changed.get("café.js"), [[1, 1]]);
  assert.deepEqual(changed.get('tab\tq"x.js'), [[1, 1]]);
  const f = (location) => ({ severity: "NITPICK", location, detail: "d", recommendation: "r" });
  assert.deepEqual(findingsOutsideDiff([f("sp ace.js:1"), f('"b/sp ace.js":1'), f("café.js:1"), f('"caf\\303\\251.js":1'), f('"a/caf\\303\\251.js":1:2')], changed), []);
});

test("a model-written location mark never stops the real one being added", () => {
  const changed = changedLines(["--- a/add.js", "+++ b/add.js", "@@ -1,1 +1,1 @@", "-a", "+b", ""].join("\n"));
  for (const forged of ["[UNVERIFIED LOCATION: x", "[UNVERIFIED LOCATION: outside-changed-lines]"]) {
    const r = parseReviewOutput(JSON.stringify({ lens: LENS, summary: "", findings: [{ severity: "NITPICK", location: "other.js:1", detail: `${forged} d`, recommendation: "r" }] }), { lens: LENS, changed });
    assert.equal(r.review.findings[0].detail, `[UNVERIFIED LOCATION: outside-changed-lines] ${forged} d`, forged);
  }
});

test("a top-level directory named 1 or 2 is not taken for a git prefix", () => {
  // As with --no-prefix: only git's a/ b/ and mnemonic c/ i/ w/ o/ are prefixes.
  const changed = changedLines(["--- 1/x.js", "+++ 1/x.js", "@@ -1,1 +1,1 @@", "-a", "+b", ""].join("\n"));
  assert.deepEqual([...changed.keys()], ["1/x.js"]);
});

test("diff.mnemonicPrefix headers (c/, i/, w/, o/) are read like a/ and b/", () => {
  const diff = ["diff --git c/src/add.js w/src/add.js", "--- c/src/add.js", "+++ w/src/add.js", "@@ -1,1 +1,1 @@", "-a", "+b",
    "diff --git i/new.js w/new.js", "new file mode 100644", "--- /dev/null", "+++ w/new.js", "@@ -0,0 +1,2 @@", "+x", "+y", ""].join("\n");
  const changed = changedLines(diff);
  assert.deepEqual(changed.get("src/add.js"), [[1, 1]]);
  assert.deepEqual(changed.get("new.js"), [[1, 2]]);
  const f = (location) => ({ severity: "NITPICK", location, detail: "d", recommendation: "r" });
  assert.deepEqual(findingsOutsideDiff([f("src/add.js:1"), f("w/src/add.js:1"), f("new.js:2")], changed), []);
});

test("run-local reads a diff made with diff.mnemonicPrefix=true: an in-diff MUST FIX is not marked", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "bpr-mnemonic-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "--initial-branch", "main");
  git("config", "user.name", "Offline test"); git("config", "user.email", "test@example.invalid");
  git("config", "diff.mnemonicPrefix", "true");
  writeFileSync(join(repo, "add.js"), "function add(a, b) {\n  return a + b;\n}\n");
  git("add", "."); git("commit", "-qm", "base");
  git("checkout", "-qb", "feature");
  writeFileSync(join(repo, "add.js"), "function add(a, b) {\n  return a - b;\n}\n");
  const pi = join(repo, "stub-pi.mjs");
  writeFileSync(pi, `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on("end",()=>process.stdout.write(${JSON.stringify(JSON.stringify(review))}));\n`);
  chmodSync(pi, 0o755);
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/run-local.mjs"), "--lens", "security"], {
    cwd: repo, encoding: "utf8", env: { PATH: process.env.PATH, HOME: repo, TMPDIR: tmpdir(), PI_BIN: pi } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const report = JSON.parse(readFileSync(join(repo, ".blind-peer-review/out/review-summary.json"), "utf8"));
  assert.deepEqual(report.evidenceGaps, [], "add.js:2 is inside the change");
});
