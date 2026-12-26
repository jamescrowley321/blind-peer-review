// review-mode.test.mjs — code vs document review selection and the documents config (#233).
// Run: node --test scripts/review-mode.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  DEFAULT_THRESHOLD, globToRegExp, isDocumentPath, fileStats, selectReviewMode,
  validateDocumentsConfig, documentLensKeys, lensesForMode, parseModeFlag, run,
} = require("./review-mode.cjs");

const manifest = JSON.parse(readFileSync(new URL("../lenses/manifest.json", import.meta.url), "utf8"));
const DOC_LENSES = ["decision_consistency", "terms", "requirements_quality", "evidence", "plain_language", "existing_work"];

// ── globs ──

test("globs: * stays inside a segment, ** crosses them, ? is one character", () => {
  assert.ok(globToRegExp("docs/*.txt").test("docs/a.txt"));
  assert.ok(!globToRegExp("docs/*.txt").test("docs/x/a.txt"));
  assert.ok(globToRegExp("docs/**").test("docs/x/y/a.txt"));
  assert.ok(globToRegExp("**/*.rst").test("a/b/c.rst"));
  assert.ok(globToRegExp("**/*.rst").test("c.rst"), "**/ also matches zero directories");
  assert.ok(globToRegExp("kb/?.adoc").test("kb/a.adoc"));
  assert.ok(!globToRegExp("kb/?.adoc").test("kb/ab.adoc"));
});

test("globs: regex metacharacters in a pattern are literal", () => {
  assert.ok(globToRegExp("notes (old)/a+b.txt").test("notes (old)/a+b.txt"));
  assert.ok(!globToRegExp("a.txt").test("abtxt"));
});

test("globs: malformed patterns are refused", () => {
  for (const bad of ["", "/abs/path", "../up", "a/../b", "x\ny", "a\\b", "[abc]", "{a,b}", "!neg"]) {
    assert.throws(() => globToRegExp(bad), /glob/, `accepted ${JSON.stringify(bad)}`);
  }
});

// ── which paths are documents ──

test(".md and .markdown are documents; nothing else is by default", () => {
  for (const p of ["README.md", "docs/spec.MD", "kb/a/b.markdown"]) assert.ok(isDocumentPath(p), p);
  for (const p of ["src/app.js", "docs/spec.txt", "README", "md", "notes.mdx", "x.md.js"]) assert.ok(!isDocumentPath(p), p);
});

test("configured paths add documents, and exclude removes them", () => {
  const cfg = { paths: ["specs/**/*.txt"], exclude: ["CHANGELOG.md", "vendor/**"] };
  assert.ok(isDocumentPath("specs/a/b.txt", cfg));
  assert.ok(!isDocumentPath("CHANGELOG.md", cfg));
  assert.ok(!isDocumentPath("vendor/x/README.md", cfg));
  assert.ok(isDocumentPath("docs/README.md", cfg));
});

// ── selecting the mode ──

const diffFor = (files) => files.map(([path, add, del = 0]) => [
  `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
  `@@ -1,${del} +1,${add} @@`, ...Array(del).fill("-old"), ...Array(add).fill("+new"),
].join("\n")).join("\n") + "\n";

test(`the documented threshold is ${DEFAULT_THRESHOLD * 100}% of changed lines`, () => {
  assert.equal(DEFAULT_THRESHOLD, 0.8);
});

test("a diff that is mostly Markdown selects document review", () => {
  const r = selectReviewMode({ files: fileStats(diffFor([["docs/spec.md", 80], ["src/a.js", 20]])) });
  assert.equal(r.mode, "documents");
  assert.equal(r.source, "auto");
  assert.equal(r.share, 0.8);
  assert.deepEqual(r.nonDocumentFiles, ["src/a.js"]);
});

test("just under the threshold stays code review", () => {
  const r = selectReviewMode({ files: fileStats(diffFor([["docs/spec.md", 79], ["src/a.js", 21]])) });
  assert.equal(r.mode, "code");
});

test("removed lines count as changed lines", () => {
  const r = selectReviewMode({ files: fileStats(diffFor([["docs/spec.md", 0, 90], ["src/a.js", 10]])) });
  assert.equal(r.mode, "documents");
});

test("a code PR that touches the README stays code review", () => {
  const r = selectReviewMode({ files: fileStats(diffFor([["README.md", 5], ["src/a.js", 200], ["src/b.js", 40]])) });
  assert.equal(r.mode, "code");
});

test("a pure code diff is code review, with no document lines counted", () => {
  const r = selectReviewMode({ files: fileStats(diffFor([["src/a.js", 3, 1]])) });
  assert.deepEqual([r.mode, r.documentLines, r.totalLines], ["code", 0, 4]);
});

test("an empty diff is code review (nothing to flip)", () => {
  assert.equal(selectReviewMode({ files: [] }).mode, "code");
});

test("binary files carry no lines and never make a diff a document diff", () => {
  const diff = "diff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ\n";
  assert.equal(selectReviewMode({ files: fileStats(diff) }).mode, "code");
});

test("configured document paths count toward the threshold", () => {
  const files = fileStats(diffFor([["specs/a.txt", 90], ["src/a.js", 10]]));
  assert.equal(selectReviewMode({ files }).mode, "code");
  assert.equal(selectReviewMode({ files, documents: { paths: ["specs/**"] } }).mode, "documents");
});

test("a configured threshold replaces the default", () => {
  const files = fileStats(diffFor([["docs/a.md", 60], ["src/a.js", 40]]));
  assert.equal(selectReviewMode({ files }).mode, "code");
  assert.equal(selectReviewMode({ files, documents: { threshold: 0.6 } }).mode, "documents");
});

test("an explicit mode wins over the diff, both ways", () => {
  const docs = fileStats(diffFor([["docs/a.md", 100]]));
  const code = fileStats(diffFor([["src/a.js", 100]]));
  assert.deepEqual([selectReviewMode({ files: docs, override: "code" }).mode, selectReviewMode({ files: docs, override: "code" }).source], ["code", "override"]);
  assert.equal(selectReviewMode({ files: code, override: "documents" }).mode, "documents");
  assert.equal(selectReviewMode({ files: code, override: "auto" }).mode, "code");
});

test("an unknown mode is refused", () => {
  assert.throws(() => selectReviewMode({ files: [], override: "docs" }), /mode must be one of auto, code, documents/);
  assert.throws(() => parseModeFlag("Documents"), /mode must be one of/);
  assert.equal(parseModeFlag(" documents "), "documents");
  assert.equal(parseModeFlag(undefined), "auto");
});

// ── which lenses run in each mode ──

test("the manifest ships the six document lenses, none of them on by default", () => {
  assert.deepEqual(documentLensKeys(manifest), DOC_LENSES);
  for (const key of DOC_LENSES) {
    const l = manifest.lenses.find((x) => x.key === key);
    assert.equal(l.default_enabled, false, `${key} must not run in a code review`);
    assert.equal(l.mode, "documents");
  }
});

test("code mode runs exactly the manifest's default set, unchanged", () => {
  const today = manifest.lenses.filter((l) => l.default_enabled).map((l) => l.key);
  assert.deepEqual(lensesForMode({ manifest, mode: "code" }), today);
  for (const key of DOC_LENSES) assert.ok(!today.includes(key));
});

test("documents mode runs the document lenses, or the configured set", () => {
  assert.deepEqual(lensesForMode({ manifest, mode: "documents" }), DOC_LENSES);
  assert.deepEqual(lensesForMode({ manifest, mode: "documents", documents: { lenses: ["terms", "policy"] } }), ["terms", "policy"]);
});

test("the configured document lens set does not leak into code mode", () => {
  assert.deepEqual(lensesForMode({ manifest, mode: "code", documents: { lenses: ["terms"] } }), lensesForMode({ manifest, mode: "code" }));
});

// ── the documents config ──

const known = manifest.lenses.map((l) => l.key);
const valid = (raw) => validateDocumentsConfig(raw, { knownLenses: known, source: "config.json" });

test("a full documents config validates and is normalised", () => {
  const cfg = valid({
    paths: ["specs/**"], exclude: ["CHANGELOG.md"], threshold: 0.7,
    lenses: ["terms", "evidence"],
    references: ["docs/glossary.md", "decisions/**"],
    templates: [{ name: "decision-record", paths: ["decisions/**"], lenses: ["evidence"], required_headings: ["Status", "Decision"] }],
  });
  assert.equal(cfg.threshold, 0.7);
  assert.deepEqual(cfg.templates[0].required_headings, ["Status", "Decision"]);
});

test("an empty documents object is valid and means the defaults", () => {
  assert.deepEqual(valid({}), { paths: [], exclude: [], references: [], templates: [] });
});

test("the documents config is strict: every wrong shape is refused by name", () => {
  const cases = [
    [[], /must be a JSON object/],
    [{ path: ["x"] }, /unknown key\(s\): path/],
    [{ paths: "docs/**" }, /paths must be an array/],
    [{ paths: [""] }, /glob/],
    [{ paths: ["../x"] }, /glob/],
    [{ threshold: 0 }, /threshold must be a number above 0 and at most 1/],
    [{ threshold: 1.5 }, /threshold/],
    [{ threshold: "0.8" }, /threshold/],
    [{ lenses: [] }, /lenses must name at least one lens/],
    [{ lenses: ["nope"] }, /unknown lens: nope/],
    [{ lenses: ["evidence", "evidence"] }, /more than once: evidence/],
    [{ templates: {} }, /templates must be an array/],
    [{ templates: [{ paths: ["a/**"] }] }, /templates\[0\]\.name/],
    [{ templates: [{ name: "Bad Name", paths: ["a/**"] }] }, /templates\[0\]\.name/],
    [{ templates: [{ name: "adr" }] }, /templates\[0\]\.paths/],
    [{ templates: [{ name: "adr", paths: ["a/**"], extra: 1 }] }, /templates\[0\]: unknown key\(s\): extra/],
    [{ templates: [{ name: "adr", paths: ["a/**"], lenses: ["nope"] }] }, /unknown lens: nope/],
    [{ templates: [{ name: "adr", paths: ["a/**"], required_headings: [""] }] }, /required_headings/],
    [{ templates: [{ name: "adr", paths: ["a/**"] }, { name: "adr", paths: ["b/**"] }] }, /template name used twice: adr/],
    [{ references: [1] }, /references/],
  ];
  for (const [raw, re] of cases) assert.throws(() => valid(raw), re, JSON.stringify(raw));
});

// #234 (PR #251) shares the same top-level `documents` object: `index` holds
// catalog/glossary/decisions/plans globs and `budgets` the source-context
// limits. Both are accepted and validated by the same rules #251 applies, so a
// repo that sets them does not break local dispatch.
test("the #234 index and budgets sub-keys are accepted and kept", () => {
  const cfg = valid({ paths: ["kb/**"], index: { glossary: ["docs/glossary.md"], decisions: ["docs/decisions/**"] }, budgets: { maxDocuments: 80, maxTerms: 20 } });
  assert.deepEqual(cfg.index, { glossary: ["docs/glossary.md"], decisions: ["docs/decisions/**"] });
  assert.deepEqual(cfg.budgets, { maxDocuments: 80, maxTerms: 20 });
});

test("the #234 index and budgets sub-keys are validated strictly", () => {
  const cases = [
    [{ index: [] }, /index must be an object/],
    [{ index: { notes: ["a/**"] } }, /index: unknown key\(s\): notes \(known: catalog, glossary, decisions, plans\)/],
    [{ index: { glossary: "docs/glossary.md" } }, /index\.glossary must be an array of globs/],
    [{ index: { plans: ["../x"] } }, /index\.plans: .*glob/],
    [{ index: { plans: Array(51).fill("a/**") } }, /index\.plans has more than 50 globs/],
    [{ budgets: { maxHitsPerTerm: 201 } }, /above its ceiling of 200/],
    [{ budgets: 5 }, /budgets must be an object/],
    [{ budgets: { maxWidgets: 1 } }, /budgets: unknown key\(s\): maxWidgets/],
    [{ budgets: { maxDocuments: 0 } }, /budgets\.maxDocuments must be a positive integer/],
    [{ budgets: { maxDocuments: 1.5 } }, /budgets\.maxDocuments must be a positive integer/],
    [{ budgets: { maxDocuments: 1001 } }, /budgets\.maxDocuments is 1001, above its ceiling of 1000/],
  ];
  for (const [raw, re] of cases) assert.throws(() => valid(raw), re, JSON.stringify(raw));
});

test("errors name the file they came from", () => {
  assert.throws(() => valid({ nope: 1 }), /^Error: config\.json: documents: /);
});

test("a template's lenses must be among the lenses that run in documents mode", () => {
  assert.throws(() => valid({ lenses: ["terms"], templates: [{ name: "adr", paths: ["a/**"], lenses: ["evidence"] }] }),
    /templates\[0\]\.lenses names evidence, which documents\.lenses does not run/);
});

// ── the CI step (github-script), mode=config ──

function ciRun(t, { reviewMode, files = [], pr = "7", enabled = "cold_read\nsecurity", documentPaths = "", documentLenses = "" }) {
  const dir = mkdtempSync(join(tmpdir(), "bpr-review-mode-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outputs = {}, logs = [];
  const core = { setOutput: (k, v) => { outputs[k] = v; }, info: (m) => logs.push(m), warning: (m) => logs.push(`warning: ${m}`) };
  const github = { rest: { pulls: { listFiles: "listFiles" } }, paginate: async (fn, args) => { assert.equal(fn, "listFiles"); assert.equal(args.pull_number, Number(pr)); return files; } };
  const context = { repo: { owner: "o", repo: "r" } };
  const env = { REVIEW_MODE: reviewMode, PR_NUMBER: pr, ENABLED: enabled, DOCUMENT_PATHS: documentPaths, DOCUMENT_LENSES: documentLenses, ACTION_PATH: new URL("..", import.meta.url).pathname };
  return run({ core, github, context, env }).then(() => ({ outputs, logs }));
}

test("CI: review_mode code passes the enabled set through untouched", async (t) => {
  const { outputs } = await ciRun(t, { reviewMode: "code" });
  assert.deepEqual(outputs, { review_mode: "code", enabled: "cold_read\nsecurity" });
});

test("CI: review_mode documents uses the document lenses", async (t) => {
  const { outputs } = await ciRun(t, { reviewMode: "documents" });
  assert.equal(outputs.review_mode, "documents");
  assert.deepEqual(outputs.enabled.split("\n"), DOC_LENSES);
});

test("CI: document_lenses narrows the document set", async (t) => {
  const { outputs } = await ciRun(t, { reviewMode: "documents", documentLenses: "terms\n# comment\nevidence" });
  assert.deepEqual(outputs.enabled.split("\n"), ["terms", "evidence"]);
});

test("CI: auto reads the PR's file list and applies the threshold", async (t) => {
  const docs = await ciRun(t, { reviewMode: "auto", files: [{ filename: "docs/a.md", additions: 90, deletions: 0 }, { filename: "src/a.js", additions: 10, deletions: 0 }] });
  assert.equal(docs.outputs.review_mode, "documents");
  const code = await ciRun(t, { reviewMode: "auto", files: [{ filename: "docs/a.md", additions: 10, deletions: 0 }, { filename: "src/a.js", additions: 90, deletions: 0 }] });
  assert.deepEqual(code.outputs, { review_mode: "code", enabled: "cold_read\nsecurity" });
});

test("CI: auto counts document_paths from the workflow, never from the PR's own config", async (t) => {
  const files = [{ filename: "specs/a.txt", additions: 90, deletions: 0 }, { filename: "src/a.js", additions: 10, deletions: 0 }];
  assert.equal((await ciRun(t, { reviewMode: "auto", files })).outputs.review_mode, "code");
  assert.equal((await ciRun(t, { reviewMode: "auto", files, documentPaths: "specs/**" })).outputs.review_mode, "documents");
});

test("CI: auto warns when non-document files will get only document lenses", async (t) => {
  const { logs } = await ciRun(t, { reviewMode: "auto", files: [{ filename: "docs/a.md", additions: 90, deletions: 0 }, { filename: "src/a.js", additions: 10, deletions: 0 }] });
  assert.ok(logs.some((l) => /warning: .*src\/a\.js/.test(l)), logs.join("\n"));
});

test("CI: auto with no PR number falls back to code review, loudly", async (t) => {
  const { outputs, logs } = await ciRun(t, { reviewMode: "auto", pr: "" });
  assert.equal(outputs.review_mode, "code");
  assert.ok(logs.some((l) => /warning: .*no pull request/i.test(l)));
});

test("CI: an unknown review_mode or document lens fails the step", async (t) => {
  await assert.rejects(() => ciRun(t, { reviewMode: "docs" }), /mode must be one of/);
  await assert.rejects(() => ciRun(t, { reviewMode: "documents", documentLenses: "nope" }), /unknown lens: nope/);
  await assert.rejects(() => ciRun(t, { reviewMode: "auto", documentPaths: "../x" }), /glob/);
});

// ── action.yml wiring ──
// The step is only half the guarantee: the other half is that the default
// review_mode never runs it, so a code review's matrix input is untouched.

const actionYml = readFileSync(new URL("../action.yml", import.meta.url), "utf8");

test("action.yml: review_mode defaults to code", () => {
  assert.match(actionYml, /\n  review_mode:\n    description: \|[\s\S]*?\n    default: 'code'\n/);
});

test("action.yml: the review-mode step never runs for review_mode code", () => {
  const step = actionYml.match(/- name: Select the review mode\n([\s\S]*?)\n\n/);
  assert.ok(step, "no 'Select the review mode' step");
  assert.match(step[1], /if: inputs\.mode == 'config' && inputs\.review_mode != 'code'/);
  assert.match(step[1], /require\("\$\{\{ github\.action_path \}\}\/scripts\/review-mode\.cjs"\)/);
  assert.doesNotMatch(step[1], /config\.json/, "CI must not read the PR's own config");
});

test("action.yml: the matrix falls back to `enabled` when the step did not run", () => {
  const step = actionYml.match(/- name: Resolve the lens matrix\n([\s\S]*?)\n\n/);
  assert.match(step[1], /ENABLED: \$\{\{ steps\.review_mode\.outputs\.enabled \|\| inputs\.enabled \}\}/);
});
