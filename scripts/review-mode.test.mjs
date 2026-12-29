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
// Kept for every documents-only review (#256 review): Markdown can be imported
// as agent instructions or executed by site tooling.
const SECURITY_LENSES = ["security", "red_team", "owasp_llm"];
const DOC_SET = [...DOC_LENSES, ...SECURITY_LENSES];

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

test("a mostly-Markdown diff with code in it is MIXED: code lenses keep the code, document lenses are added", () => {
  const r = selectReviewMode({ files: fileStats(diffFor([["docs/spec.md", 80], ["src/a.js", 20]])) });
  assert.equal(r.mode, "mixed");
  assert.equal(r.source, "auto");
  assert.equal(r.share, 0.8);
  assert.deepEqual(r.nonDocumentFiles, ["src/a.js"]);
});

test("padding a code PR with Markdown never drops code review of the code (CWE-807)", () => {
  // The attack the review found: 95% Markdown padding around a malicious .js.
  // The PR controls the ratio, so the ratio may only ADD reviewers.
  const files = fileStats(diffFor([["docs/padding.md", 950], ["scripts/backdoor.js", 50]]));
  const r = selectReviewMode({ files });
  assert.equal(r.mode, "mixed");
  const lenses = lensesForMode({ manifest, mode: r.mode });
  for (const key of manifest.lenses.filter((l) => l.default_enabled).map((l) => l.key)) assert.ok(lenses.includes(key), `${key} dropped`);
  for (const key of DOC_LENSES) assert.ok(lenses.includes(key));
});

test("a pure-documents diff is reviewed by the document lenses plus the security lenses", () => {
  const r = selectReviewMode({ files: fileStats(diffFor([["docs/a.md", 10], ["kb/b.markdown", 3, 2]])) });
  assert.equal(r.mode, "documents");
  assert.deepEqual(lensesForMode({ manifest, mode: r.mode }), DOC_SET);
});

test("a binary non-document file keeps the code lenses (fail closed)", () => {
  const diff = diffFor([["docs/a.md", 10]]) + "diff --git a/bin/tool b/bin/tool\nBinary files a/bin/tool and b/bin/tool differ\n";
  assert.equal(selectReviewMode({ files: fileStats(diff) }).mode, "mixed");
});

test("instruction Markdown (agent prompts, skills, workflows) is code, not a document", () => {
  for (const p of ["CLAUDE.md", "AGENTS.md", "sub/CLAUDE.md", "skills/check/SKILL.md", ".github/pull_request_template.md", ".claude/agents/x.md",
    "agents/policy.md", "lenses/terms.md", "prompts/system.md", ".blind-peer-review/lenses/security.md", ".cursor/rules/a.md"]) {
    assert.ok(!isDocumentPath(p), p);
  }
  assert.equal(selectReviewMode({ files: fileStats(diffFor([["CLAUDE.md", 40]])) }).mode, "code");
  assert.equal(selectReviewMode({ files: fileStats(diffFor([["CLAUDE.md", 5], ["docs/a.md", 95]])) }).mode, "mixed");
});

test("configured document paths cannot turn code files into documents", () => {
  const cfg = { paths: ["**"] };
  for (const p of ["src/a.js", "scripts/x.mjs", "tool.py", "run.sh", "ci.yml", "data.json", "Makefile", "bin/tool"]) assert.ok(!isDocumentPath(p, cfg), p);
  for (const p of ["kb/a.txt", "specs/b.rst", "notes/c.adoc"]) assert.ok(isDocumentPath(p, cfg), p);
});

test("a rename is a document only if BOTH sides are documents", () => {
  const rename = (from, to) => `diff --git a/${from} b/${to}\nsimilarity index 100%\nrename from ${from}\nrename to ${to}\n`;
  for (const [from, to] of [["src/auth.js", "docs/auth.md"], ["lenses/security.md", "docs/security.md"], [".github/workflows/scan.yml", "docs/scan.md"]]) {
    const files = fileStats(rename(from, to));
    assert.notEqual(selectReviewMode({ files }).mode, "documents", `${from} -> ${to}`);
    assert.ok(selectReviewMode({ files }).nonDocumentFiles.length, `${from} -> ${to}`);
  }
  assert.equal(selectReviewMode({ files: fileStats(rename("docs/a.md", "docs/b.md")) }).mode, "documents");
});

test("MDX is executable, never prose", () => {
  assert.ok(!isDocumentPath("docs/page.mdx", { paths: ["docs/**"] }));
});

test("the instruction-path denylist covers agent instruction files, case-insensitively", () => {
  for (const p of ["contracts/shared_review_contract.md", "shared_instructions.md", "CLAUDE.local.md", "claude.md", "Agents.md", "AGENT.md", "CONVENTIONS.md",
    ".claude-plugin/plugin.md", "commands/check.md", "hooks/x.md", ".windsurf/rules.md", ".clinerules/a.md", ".gemini/a.md", ".roo/a.md", ".kiro/a.md",
    ".amazonq/a.md", ".junie/a.md", "docs/review.prompt.md", "docs/x.instructions.md", "LENSES/x.md", "Docs/.GitHub/x.md"]) {
    assert.ok(!isDocumentPath(p), p);
  }
  assert.ok(isDocumentPath("docs/commands-overview.md"));
});

test("the denylist covers more agent instruction files and directories, case-insensitively", () => {
  for (const p of ["AGENTS.override.md", "sub/agents.OVERRIDE.md", "CRUSH.md", "QWEN.md", "warp.md", "Warp.md",
    ".opencode/agent/x.md", ".opencode/command/y.md", ".continue/rules/a.md", ".trae/rules/a.md", ".augment/rules/a.md",
    ".openhands/microagents/repo.md", "memory-bank/activeContext.md", "Memory-Bank/x.md", "pkg/.OpenCode/x.md",
    ".agent/x.md", ".agents/x.md", ".kilocode/rules/x.md"]) {
    assert.ok(!isDocumentPath(p), p);
    assert.ok(!isDocumentPath(p, { paths: ["**"] }), `${p} with paths **`);
  }
  assert.equal(selectReviewMode({ files: fileStats(diffFor([["CRUSH.md", 40]])) }).mode, "code");
  for (const p of ["docs/crush-notes.md", "docs/memory-bank.md", "docs/warp-drive.md"]) assert.ok(isDocumentPath(p), p);
});

test("build and dependency .txt files never become documents through a paths glob", () => {
  const cfg = { paths: ["**"] };
  for (const p of ["requirements.txt", "requirements-dev.txt", "dev-requirements.txt", "requirements/base.txt", "py/Requirements_test.txt",
    "constraints.txt", "constraints-py312.txt", "CMakeLists.txt", "src/cmakelists.txt", "CMakeCache.txt", "runtime.txt", "packages.txt", "apt.txt"]) {
    assert.ok(!isDocumentPath(p, cfg), p);
  }
  assert.equal(selectReviewMode({ files: fileStats(diffFor([["requirements.txt", 40]])), documents: cfg }).mode, "code");
  for (const p of ["kb/requirements-overview.md", "kb/notes.txt", "specs/constraints.md"]) assert.ok(isDocumentPath(p, cfg), p);
});

test("just under the threshold stays code review", () => {
  const r = selectReviewMode({ files: fileStats(diffFor([["docs/spec.md", 79], ["src/a.js", 21]])) });
  assert.equal(r.mode, "code");
});

test("removed lines count as changed lines", () => {
  const r = selectReviewMode({ files: fileStats(diffFor([["docs/spec.md", 0, 90], ["src/a.js", 10]])) });
  assert.equal(r.mode, "mixed");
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
  assert.equal(selectReviewMode({ files, documents: { paths: ["specs/**"] } }).mode, "mixed");
});

test("a configured threshold replaces the default", () => {
  const files = fileStats(diffFor([["docs/a.md", 60], ["src/a.js", 40]]));
  assert.equal(selectReviewMode({ files }).mode, "code");
  assert.equal(selectReviewMode({ files, documents: { threshold: 0.6 } }).mode, "mixed");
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

test("documents mode runs the document lenses, or the configured set, and always keeps the security lenses", () => {
  assert.deepEqual(lensesForMode({ manifest, mode: "documents" }), DOC_SET);
  assert.deepEqual(lensesForMode({ manifest, mode: "documents", documents: { lenses: ["terms", "policy"] } }), ["terms", "policy", ...SECURITY_LENSES]);
  // A configured set that already names one is not given it twice.
  assert.deepEqual(lensesForMode({ manifest, mode: "documents", documents: { lenses: ["terms", "red_team"] } }), ["terms", "red_team", "security", "owasp_llm"]);
});

test("a lens library without the security lenses adds none it does not have", () => {
  const lib = { lenses: manifest.lenses.filter((l) => l.key !== "owasp_llm") };
  assert.deepEqual(lensesForMode({ manifest: lib, mode: "documents" }), [...DOC_LENSES, "security", "red_team"]);
});

test("mixed mode runs the code default set plus the document lenses, code first", () => {
  const code = lensesForMode({ manifest, mode: "code" });
  assert.deepEqual(lensesForMode({ manifest, mode: "mixed" }), [...code, ...DOC_LENSES]);
  assert.deepEqual(lensesForMode({ manifest, mode: "mixed", documents: { lenses: ["terms", "policy"] } }), [...code, "terms"]);
});

test("a lens library with no document lenses falls back to the code set rather than nothing", () => {
  const old = { lenses: manifest.lenses.filter((l) => l.mode !== "documents") };
  const code = lensesForMode({ manifest: old, mode: "code" });
  assert.deepEqual(lensesForMode({ manifest: old, mode: "documents" }), code);
  assert.deepEqual(lensesForMode({ manifest: old, mode: "mixed" }), code);
});

test("the configured document lens set does not leak into code mode", () => {
  assert.deepEqual(lensesForMode({ manifest, mode: "code", documents: { lenses: ["terms"] } }), lensesForMode({ manifest, mode: "code" }));
});

// ── the documents config ──

const known = manifest.lenses.map((l) => l.key);
const valid = (raw) => validateDocumentsConfig(raw, { knownLenses: known, documentLenses: DOC_LENSES, source: "config.json" });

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

test("budgets keys are checked as own keys: inherited names are refused", () => {
  for (const k of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    const raw = JSON.parse(`{"budgets": {${JSON.stringify(k)}: 5}}`);
    assert.throws(() => valid(raw), /budgets: unknown key\(s\)/, k);
  }
});

test("errors name the file they came from", () => {
  assert.throws(() => valid({ nope: 1 }), /^Error: config\.json: documents: /);
});

test("a template's lenses must be document lenses even when documents.lenses is unset", () => {
  // Otherwise the template's files silently get no section index.
  assert.throws(() => valid({ templates: [{ name: "adr", paths: ["a/**"], lenses: ["security"] }] }),
    /templates\[0\]\.lenses names security, which documents\.lenses does not run/);
  assert.doesNotThrow(() => valid({ templates: [{ name: "adr", paths: ["a/**"], lenses: ["evidence"] }] }));
});

test("a template's lenses must be among the lenses that run in documents mode", () => {
  assert.throws(() => valid({ lenses: ["terms"], templates: [{ name: "adr", paths: ["a/**"], lenses: ["evidence"] }] }),
    /templates\[0\]\.lenses names evidence, which documents\.lenses does not run/);
});

// ── the CI step (github-script), mode=config ──

function ciRun(t, { reviewMode, files = [], pr = "7", enabled = "cold_read\nsecurity", documentPaths = "", documentLenses = "", listed = null }) {
  const dir = mkdtempSync(join(tmpdir(), "bpr-review-mode-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outputs = {}, logs = [];
  const core = { setOutput: (k, v) => { outputs[k] = v; }, info: (m) => logs.push(m), warning: (m) => logs.push(`warning: ${m}`) };
  const github = { rest: { pulls: { listFiles: "listFiles" } }, paginate: async (fn, args) => { assert.equal(fn, "listFiles"); assert.equal(args.pull_number, Number(pr)); return listed ?? files; } };
  const context = { repo: { owner: "o", repo: "r" } };
  const env = { REVIEW_MODE: reviewMode, PR_NUMBER: pr, ENABLED: enabled, DOCUMENT_PATHS: documentPaths, DOCUMENT_LENSES: documentLenses, ACTION_PATH: new URL("..", import.meta.url).pathname };
  return run({ core, github, context, env }).then(() => ({ outputs, logs }));
}

test("CI: review_mode code passes the enabled set through untouched", async (t) => {
  const { outputs } = await ciRun(t, { reviewMode: "code" });
  assert.deepEqual(outputs, { review_mode: "code", enabled: "cold_read\nsecurity" });
});

test("CI: review_mode documents uses the document lenses plus the security lenses", async (t) => {
  const { outputs } = await ciRun(t, { reviewMode: "documents" });
  assert.equal(outputs.review_mode, "documents");
  assert.deepEqual(outputs.enabled.split("\n"), DOC_SET);
});

test("CI: document_lenses narrows the document set, never the security lenses", async (t) => {
  const { outputs } = await ciRun(t, { reviewMode: "documents", documentLenses: "terms\n# comment\nevidence" });
  assert.deepEqual(outputs.enabled.split("\n"), ["terms", "evidence", ...SECURITY_LENSES]);
});

test("CI: auto on a pure-documents PR runs the document lenses plus the security lenses", async (t) => {
  const { outputs } = await ciRun(t, { reviewMode: "auto", files: [{ filename: "docs/a.md", additions: 90, deletions: 0 }, { filename: "docs/b.md", additions: 10, deletions: 0 }] });
  assert.deepEqual(outputs, { review_mode: "documents", enabled: DOC_SET.join("\n") });
});

test("CI: auto on a Markdown-padded code PR keeps every enabled code lens and adds the document lenses", async (t) => {
  // The CWE-807 / LLM01 finding: 95% padding must not remove a single code lens.
  const files = [{ filename: "docs/padding.md", additions: 950, deletions: 0 }, { filename: "scripts/backdoor.js", additions: 50, deletions: 0 }];
  const { outputs, logs } = await ciRun(t, { reviewMode: "auto", files });
  assert.equal(outputs.review_mode, "mixed");
  assert.deepEqual(outputs.enabled.split("\n"), ["cold_read", "security", ...DOC_LENSES]);
  assert.ok(!logs.some((l) => /warning/.test(l)), "nothing is skipped, so nothing to warn about");
});

test("CI: auto never lets the PR's own line counts remove a code lens, at any ratio", async (t) => {
  for (const pad of [1, 100, 10_000, 1_000_000]) {
    const files = [{ filename: "docs/a.md", additions: pad, deletions: 0 }, { filename: "src/x.js", additions: 1, deletions: 0 }];
    const { outputs } = await ciRun(t, { reviewMode: "auto", files });
    assert.ok(outputs.enabled.split("\n").includes("security") && outputs.enabled.split("\n").includes("cold_read"), `pad ${pad}`);
  }
});

test("CI: a file list at the API's 3000-file cap fails closed to keep the code lenses", async (t) => {
  const listed = Array.from({ length: 3000 }, (_, i) => ({ filename: `docs/${i}.md`, additions: 1, deletions: 0 }));
  const { outputs, logs } = await ciRun(t, { reviewMode: "auto", listed });
  assert.equal(outputs.review_mode, "mixed");
  assert.ok(outputs.enabled.split("\n").includes("security"));
  assert.ok(logs.some((l) => /warning: .*3000/.test(l)), logs.join("\n"));
});

test("CI: explicit review_mode documents names the code files it will not code-review", async (t) => {
  const files = [{ filename: "docs/a.md", additions: 10, deletions: 0 }, { filename: "src/a.js", additions: 1, deletions: 0 }];
  const { outputs, logs } = await ciRun(t, { reviewMode: "documents", files });
  assert.deepEqual(outputs.enabled.split("\n"), DOC_SET);
  assert.ok(logs.some((l) => /warning: .*src\/a\.js/.test(l)), logs.join("\n"));
});

test("CI: auto reads the PR's file list and applies the threshold", async (t) => {
  const docs = await ciRun(t, { reviewMode: "auto", files: [{ filename: "docs/a.md", additions: 90, deletions: 0 }, { filename: "src/a.js", additions: 10, deletions: 0 }] });
  assert.equal(docs.outputs.review_mode, "mixed");
  const code = await ciRun(t, { reviewMode: "auto", files: [{ filename: "docs/a.md", additions: 10, deletions: 0 }, { filename: "src/a.js", additions: 90, deletions: 0 }] });
  assert.deepEqual(code.outputs, { review_mode: "code", enabled: "cold_read\nsecurity" });
});

test("CI: auto counts document_paths from the workflow, never from the PR's own config", async (t) => {
  const files = [{ filename: "specs/a.txt", additions: 90, deletions: 0 }, { filename: "src/a.js", additions: 10, deletions: 0 }];
  assert.equal((await ciRun(t, { reviewMode: "auto", files })).outputs.review_mode, "code");
  assert.equal((await ciRun(t, { reviewMode: "auto", files, documentPaths: "specs/**" })).outputs.review_mode, "mixed");
  assert.equal((await ciRun(t, { reviewMode: "auto", files: [files[0]], documentPaths: "specs/**" })).outputs.review_mode, "documents");
});

test("CI: a code file renamed to .md keeps the code lenses", async (t) => {
  const files = [{ filename: "docs/auth.md", previous_filename: "src/auth.js", status: "renamed", additions: 0, deletions: 0 }];
  const { outputs } = await ciRun(t, { reviewMode: "auto", files });
  assert.ok(outputs.enabled.split("\n").includes("security"), outputs.enabled);
});

test("CI: mixed mode refuses an empty enabled list rather than dropping every code lens", async (t) => {
  const files = [{ filename: "docs/a.md", additions: 90, deletions: 0 }, { filename: "src/a.js", additions: 10, deletions: 0 }];
  await assert.rejects(() => ciRun(t, { reviewMode: "auto", files, enabled: "" }), /enabled/);
});

test("CI: mixed mode keeps a duplicated enabled key for lens-matrix to reject", async (t) => {
  const files = [{ filename: "docs/a.md", additions: 90, deletions: 0 }, { filename: "src/a.js", additions: 10, deletions: 0 }];
  const { outputs } = await ciRun(t, { reviewMode: "auto", files, enabled: "security\nsecurity" });
  assert.deepEqual(outputs.enabled.split("\n").slice(0, 2), ["security", "security"]);
});

test("CI: document_paths cannot make a code file a document", async (t) => {
  const files = [{ filename: "kb/run.js", additions: 100, deletions: 0 }];
  const { outputs } = await ciRun(t, { reviewMode: "auto", files, documentPaths: "kb/**" });
  assert.deepEqual(outputs, { review_mode: "code", enabled: "cold_read\nsecurity" });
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

// ── the CLI the check skill calls, so the host model never classifies files itself ──

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, symlinkSync } from "node:fs";

function cliRepo(t, { base, change, commitChange = false }) {
  const repo = mkdtempSync(join(tmpdir(), "bpr-mode-cli-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
  const write = (map) => { for (const [p, text] of Object.entries(map)) { mkdirSync(join(repo, p, ".."), { recursive: true }); writeFileSync(join(repo, p), text); } };
  git("init", "--initial-branch", "main");
  git("config", "user.name", "Offline test"); git("config", "user.email", "test@example.invalid");
  write(base); git("add", "."); git("commit", "-m", "base");
  git("checkout", "-b", "feature");
  write(change);
  if (commitChange) { git("add", "."); git("commit", "-m", "change"); }
  const patch = join(repo, "review.patch");
  writeFileSync(patch, git("diff", "main").stdout + git("diff").stdout);
  return { repo, patch, mainSha: git("rev-parse", "main").stdout.trim() };
}

const cli = (args, cwd) => spawnSync(process.execPath, [new URL("./review-mode.cjs", import.meta.url).pathname, ...args], { cwd, encoding: "utf8" });

test("CLI: a documents-only patch prints the documents mode and its lens set, security lenses included", (t) => {
  const { repo, patch, mainSha } = cliRepo(t, { base: { "docs/a.md": "# A\n" }, change: { "docs/a.md": "# A\n\nMore.\n" }, commitChange: true });
  const r = cli(["--diff", patch, "--repo", repo], repo);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.mode, "documents");
  assert.deepEqual(out.lenses, DOC_SET);
  assert.deepEqual(out.document_files, ["docs/a.md"]);
  assert.equal(out.merge_base, mainSha);
});

test("CLI: claim_paths holds only shell-safe document paths, and claim_skipped the rest (#290)", (t) => {
  const { repo, patch } = cliRepo(t, {
    base: { "docs/a.md": "# A\n" },
    change: { "docs/a.md": "# A\n\nMore.\n", "docs/a b.md": "x\n", "docs/c++.md": "y\n", "docs/q'$(id).md": "z\n" },
    commitChange: true,
  });
  const r = cli(["--diff", patch, "--repo", repo], repo);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.claim_paths, ["docs/a.md"]);
  assert.deepEqual([...out.claim_skipped].sort(), ["docs/a b.md", "docs/c++.md", "docs/q'$(id).md"].sort());
  assert.ok(out.warnings.some((w) => w.includes("3 document path(s) are not shell-safe")), out.warnings.join("\n"));
});

test("CLI: code mode fills no claim paths and gives no claim warning (claim checks never run there)", (t) => {
  const { repo, patch } = cliRepo(t, { base: { "src/a.js": "1\n" }, change: { "src/a.js": "2\n3\n4\n5\n", "docs/c++.md": "x\n" }, commitChange: true });
  const out = JSON.parse(cli(["--diff", patch, "--repo", repo], repo).stdout);
  assert.equal(out.mode, "code");
  assert.deepEqual(out.claim_paths, []);
  assert.deepEqual(out.claim_skipped, []);
  assert.ok(!out.warnings.some((w) => w.includes("claim check")), out.warnings.join("\n"));
});

test("claimPaths: the shell-safe pattern", async () => {
  const { claimPaths, CLAIM_PATH } = await import("./review-mode.cjs");
  for (const ok of ["docs/adr/0003-x.md", "README.md", "a/b_c.d/e.markdown"]) assert.ok(CLAIM_PATH.test(ok), ok);
  for (const bad of ['docs/a"$(id>/tmp/p)".md', "docs/a b.md", "docs/a'b.md", "docs/a;b.md", "docs/a`b`.md", "docs/a\nb.md", "docs/$HOME.md", "x".repeat(301)]) assert.ok(!CLAIM_PATH.test(bad), bad);
  assert.deepEqual(claimPaths(["a.md", "b c.md"]), { safe: ["a.md"], skipped: ["b c.md"] });
});

test("CLI: a code patch is code mode with the manifest's default set", (t) => {
  const { repo, patch } = cliRepo(t, { base: { "src/a.js": "1\n" }, change: { "src/a.js": "2\n" } });
  const out = JSON.parse(cli(["--diff", patch, "--repo", repo], repo).stdout);
  assert.equal(out.mode, "code");
  assert.deepEqual(out.lenses, manifest.lenses.filter((l) => l.default_enabled).map((l) => l.key));
});

test("CLI: --mode documents keeps the security lenses and names the code files it leaves out", (t) => {
  const { repo, patch } = cliRepo(t, { base: { "src/a.js": "1\n", "docs/a.md": "# A\n" }, change: { "src/a.js": "2\n", "docs/a.md": "# A\nB\n" } });
  const r = cli(["--diff", patch, "--repo", repo, "--mode", "documents"], repo);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.lenses, DOC_SET);
  assert.match(out.warnings.join("\n"), /src\/a\.js/);
});

test("CLI: the documents config comes from the merge base; a hostile config committed on the branch is ignored", (t) => {
  const { repo, patch } = cliRepo(t, {
    base: { "docs/a.md": "# A\n", ".blind-peer-review/config.json": JSON.stringify({ documents: { lenses: ["terms"] } }) },
    change: { "docs/a.md": "# A\nB\n", ".blind-peer-review/config.json": JSON.stringify({ documents: { lenses: ["plain_language"], exclude: ["docs/**"] } }) },
    commitChange: true,
  });
  // The hostile config is COMMITTED on the branch, so HEAD differs from the
  // merge base: reading HEAD would pick it up.
  const out = JSON.parse(cli(["--diff", patch, "--repo", repo, "--mode", "documents"], repo).stdout);
  assert.deepEqual(out.lenses, ["terms", ...SECURITY_LENSES], "the branch's own lens set must not apply");
  assert.deepEqual(out.document_files, ["docs/a.md"], "the branch's own exclude must not apply");
  assert.match(out.config_source, /config\.json at [0-9a-f]{12}/);
});

test("CLI: it removes a stale source-context file so a host lens never reads one from an earlier run", (t) => {
  const { repo, patch } = cliRepo(t, { base: { "src/a.js": "1\n" }, change: { "src/a.js": "2\n" } });
  const out = join(repo, ".blind-peer-review/out");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "source-context.md"), "stale");
  writeFileSync(join(out, "review-sections.json"), "{}");
  assert.equal(cli(["--diff", patch, "--repo", repo, "--out", out], repo).status, 0);
  assert.equal(existsSync(join(out, "source-context.md")), false);
  assert.equal(existsSync(join(out, "review-sections.json")), false);
});

test("CLI: bad arguments exit 2", (t) => {
  const { repo, patch } = cliRepo(t, { base: { "a.md": "x\n" }, change: { "a.md": "y\n" } });
  assert.equal(cli(["--mode", "docs", "--diff", patch], repo).status, 2);
  assert.equal(cli([], repo).status, 2);
  assert.equal(cli(["--diff", patch, "--bogus"], repo).status, 2);
});

test("CLI: a symlinked output dir (or parent inside the repo) is refused; nothing outside is deleted", (t) => {
  const { repo, patch } = cliRepo(t, { base: { "src/a.js": "1\n" }, change: { "src/a.js": "2\n" } });
  const elsewhere = mkdtempSync(join(tmpdir(), "bpr-elsewhere-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  writeFileSync(join(elsewhere, "source-context.md"), "keep me");
  for (const link of [".blind-peer-review/out", ".blind-peer-review"]) {
    rmSync(join(repo, ".blind-peer-review"), { recursive: true, force: true });
    mkdirSync(join(repo, ".blind-peer-review"), { recursive: true });
    if (link === ".blind-peer-review") {
      rmSync(join(repo, ".blind-peer-review"), { recursive: true, force: true });
      mkdirSync(join(elsewhere, "out"), { recursive: true });
      writeFileSync(join(elsewhere, "out", "source-context.md"), "keep me");
    }
    symlinkSync(elsewhere, join(repo, link));
    const r = cli(["--diff", patch, "--repo", repo], repo);
    assert.equal(r.status, 2, `${link}: ${r.stdout}`);
    assert.match(r.stderr, /symlink/, link);
    assert.equal(readFileSync(join(elsewhere, link === ".blind-peer-review" ? "out/source-context.md" : "source-context.md"), "utf8"), "keep me", link);
  }
});
