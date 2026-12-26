// document-review.test.mjs — document review mode through the real local runners (#233).
// Run: node --test scripts/document-review.test.mjs
//
// Stub reviewers only; no model calls. The property with the most at stake is
// the first one: a CODE diff must be reviewed exactly as it was before document
// mode existed — same lenses, same prompt bytes, no section index.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { planReview, repoReader, documentsFromConfig } from "./document-review.mjs";
import { chooseLenses } from "./dispatch.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(ROOT, "lenses", "manifest.json"), "utf8"));
const CODE_DEFAULT = manifest.lenses.filter((l) => l.default_enabled).map((l) => l.key);
const DOC_LENSES = manifest.lenses.filter((l) => l.mode === "documents").map((l) => l.key);
const NAME = Object.fromEntries(manifest.lenses.map((l) => [l.key, l.name]));

const CODE_DIFF = "diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n";
const DOC_DIFF = [
  "diff --git a/docs/spec.md b/docs/spec.md", "--- a/docs/spec.md", "+++ b/docs/spec.md",
  "@@ -1,3 +1,4 @@", " # Spec", " ## Sync", "+Edits merge per field.", " ## Export", "",
].join("\n");

// ── planReview, in-process ──

test("planReview: a code diff keeps the runner's own lens choice and adds no preamble", () => {
  const out = mkdtempSync(join(tmpdir(), "bpr-plan-"));
  try {
    for (const lensArg of [null, "security"]) {
      const plan = planReview({ diff: CODE_DIFF, manifest, lensArg, chooseLenses, readFile: () => null, outDir: out });
      assert.equal(plan.mode, "code");
      assert.deepEqual(plan.lenses, chooseLenses(manifest, lensArg));
      for (const key of plan.lenses) assert.equal(plan.prefixFor(key), "");
    }
    assert.equal(existsSync(join(out, "review-sections.json")), false);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("planReview: a code run removes a stale section index from an earlier document run", () => {
  const out = mkdtempSync(join(tmpdir(), "bpr-plan-"));
  try {
    writeFileSync(join(out, "review-sections.json"), "{}");
    planReview({ diff: CODE_DIFF, manifest, chooseLenses, readFile: () => null, outDir: out });
    assert.equal(existsSync(join(out, "review-sections.json")), false);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("planReview: a Markdown diff runs the document lenses with a section index", () => {
  const out = mkdtempSync(join(tmpdir(), "bpr-plan-"));
  try {
    const plan = planReview({ diff: DOC_DIFF, manifest, chooseLenses, readFile: () => "# Spec\n## Sync\nEdits merge per field.\n## Export\n", outDir: out });
    assert.equal(plan.mode, "documents");
    assert.deepEqual(plan.lenses, DOC_LENSES);
    const record = JSON.parse(readFileSync(plan.sectionsPath, "utf8"));
    assert.deepEqual(record.files[0].sections.map((s) => [s.heading, s.parents.map((p) => p.heading), s.added_lines]), [["Sync", ["Spec"], [3]]]);
    const prefix = plan.prefixFor("terms");
    assert.match(prefix, /DOCUMENT REVIEW MODE/);
    assert.match(prefix, /docs\/spec\.md:2-3 \(h2, added 3\)/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("planReview: a template's lens list scopes which lenses see its files", () => {
  const out = mkdtempSync(join(tmpdir(), "bpr-plan-"));
  try {
    const documents = documentsFromConfig({ documents: { templates: [{ name: "decision-record", paths: ["docs/**"], lenses: ["decision_consistency"], required_headings: ["Status"] }] } }, manifest);
    const plan = planReview({ diff: DOC_DIFF, manifest, chooseLenses, documents, readFile: () => null, outDir: out });
    assert.match(plan.prefixFor("decision_consistency"), /docs\/spec\.md:/);
    assert.match(plan.prefixFor("decision_consistency"), /template \(decision-record\)/);
    assert.doesNotMatch(plan.prefixFor("terms"), /docs\/spec\.md:/);
    assert.deepEqual(JSON.parse(readFileSync(plan.sectionsPath, "utf8")).templates, [{ name: "decision-record", required_headings: ["Status"] }]);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("planReview: reference globs stay in the section file, never spliced into the prompt", () => {
  // Config text is repository content; the preamble only points at it.
  const out = mkdtempSync(join(tmpdir(), "bpr-plan-"));
  try {
    const documents = documentsFromConfig({ documents: { references: ["docs/glossary.md"] } }, manifest);
    const plan = planReview({ diff: DOC_DIFF, manifest, chooseLenses, documents, readFile: () => null, outDir: out });
    assert.match(plan.prefixFor("terms"), /"references" in that file/);
    assert.doesNotMatch(plan.prefixFor("terms"), /glossary/);
    assert.doesNotMatch(plan.prefixFor("evidence"), /references/);
    assert.deepEqual(JSON.parse(readFileSync(plan.sectionsPath, "utf8")).references, ["docs/glossary.md"]);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("planReview: --mode code on a Markdown diff is a plain code review", () => {
  const plan = planReview({ diff: DOC_DIFF, manifest, modeFlag: "code", chooseLenses, readFile: () => null });
  assert.equal(plan.mode, "code");
  assert.deepEqual(plan.lenses, CODE_DEFAULT);
});

test("planReview: context providers reach the section index (the #234/#237 hook)", () => {
  const out = mkdtempSync(join(tmpdir(), "bpr-plan-"));
  try {
    const providers = [{ name: "existing_work", forSection: () => [{ path: "docs/old-spec.md", line: 1, why: "same feature" }] }];
    const plan = planReview({ diff: DOC_DIFF, manifest, chooseLenses, readFile: () => null, outDir: out, providers });
    assert.deepEqual(JSON.parse(readFileSync(plan.sectionsPath, "utf8")).files[0].sections[0].context, { existing_work: [{ path: "docs/old-spec.md", line: 1, why: "same feature" }] });
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("repoReader refuses paths and symlinks that leave the repository", () => {
  const repo = mkdtempSync(join(tmpdir(), "bpr-reader-"));
  const outside = mkdtempSync(join(tmpdir(), "bpr-outside-"));
  try {
    writeFileSync(join(outside, "secret.md"), "# outside");
    writeFileSync(join(repo, "in.md"), "# inside");
    symlinkSync(join(outside, "secret.md"), join(repo, "link.md"));
    const read = repoReader(repo);
    assert.equal(read("in.md"), "# inside");
    assert.equal(read("link.md"), null);
    assert.equal(read("../" + outside.split("/").pop() + "/secret.md"), null);
    assert.equal(read("missing.md"), null);
  } finally { rmSync(repo, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

// ── run-local.mjs, end to end with a stub pi ──

// A stub pi: records the prompt per lens and answers with a clean review for
// whichever persona it was given (the H1's primary segment is the lens name).
function stubPi(dir) {
  const bin = join(dir, "stub-pi.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
const name = (prompt.match(/^# (.+?) —/m) || [])[1] || "?";
mkdirSync(${JSON.stringify(join(dir, "prompts"))}, { recursive: true });
writeFileSync(${JSON.stringify(join(dir, "prompts"))} + "/" + name.replace(/[^A-Za-z]/g, "_") + ".txt", prompt);
process.stdout.write(JSON.stringify({ lens: name, summary: "clean", findings: [] }));
`, { mode: 0o755 });
  return bin;
}

function gitRepo(files, { config = null } = {}) {
  const repo = mkdtempSync(join(tmpdir(), "bpr-docmode-"));
  const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
  git("init", "--initial-branch", "main");
  git("config", "user.name", "Offline test"); git("config", "user.email", "test@example.invalid");
  const write = (map) => { for (const [p, t] of Object.entries(map)) { mkdirSync(join(repo, p, ".."), { recursive: true }); writeFileSync(join(repo, p), t); } };
  write(files.base);
  if (config) write({ ".blind-peer-review/config.json": JSON.stringify(config) });
  git("add", "."); git("commit", "-m", "base");
  git("checkout", "-b", "feature");
  write(files.change);
  return repo;
}

function runLocal(repo, args = []) {
  const stubDir = mkdtempSync(join(tmpdir(), "bpr-stub-"));
  const res = spawnSync(process.execPath, [join(ROOT, "scripts", "run-local.mjs"), ...args], {
    cwd: repo, encoding: "utf8", env: { PATH: process.env.PATH, HOME: repo, PI_BIN: stubPi(stubDir) }, timeout: 30_000,
  });
  const dir = join(stubDir, "prompts");
  const prompts = existsSync(dir) ? Object.fromEntries(readdirSync(dir).map((f) => [f.replace(/\.txt$/, "").replace(/_/g, " "), readFileSync(join(dir, f), "utf8")])) : {};
  rmSync(stubDir, { recursive: true, force: true });
  return { res, out: res.stdout + res.stderr, prompts };
}

const CODE_CHANGE = { base: { "src/a.js": "const a = 1;\n", "README.md": "# App\n" }, change: { "src/a.js": "const a = 2;\nconst b = 3;\n" } };
const DOC_CHANGE = {
  base: { "docs/spec.md": "# Spec\n\n## Sync\n\nEdits sync.\n\n```bash\n# not a heading\n```\n\n## Export\n\nCSV.\n" },
  change: { "docs/spec.md": "# Spec\n\n## Sync\n\nEdits sync.\nConflicts merge per field.\n\n```bash\n# not a heading\n```\n\n## Export\n\nCSV.\n" },
};

test("run-local: a code diff is reviewed exactly as before — auto and --mode code send identical prompts to the same lenses", (t) => {
  const repo = gitRepo(CODE_CHANGE);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const auto = runLocal(repo);
  const forced = runLocal(repo, ["--mode", "code"]);
  assert.equal(auto.res.status, 0, auto.out);
  assert.deepEqual(Object.keys(auto.prompts).sort(), CODE_DEFAULT.map((k) => NAME[k].replace(/[^A-Za-z]/g, " ")).sort());
  assert.deepEqual(auto.prompts, forced.prompts, "auto mode on a code diff must send byte-identical prompts");
  for (const p of Object.values(auto.prompts)) assert.doesNotMatch(p, /DOCUMENT REVIEW MODE/);
  assert.doesNotMatch(auto.out, /Review mode:/, "code mode prints nothing new");
  assert.equal(existsSync(join(repo, ".blind-peer-review/out/review-sections.json")), false);
});

test("run-local: the code-mode prompt is the pre-document-mode prompt shape", (t) => {
  // Pins the exact frame around the persona, so an edit that splices anything
  // into a code review's prompt fails here.
  const repo = gitRepo(CODE_CHANGE);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { prompts } = runLocal(repo, ["--lens", "cold_read"]);
  const persona = readFileSync(join(ROOT, "lenses", "cold_read.md"), "utf8").split("__PR_NUMBER__").join("N/A (local review)");
  const contract = readFileSync(join(ROOT, "contracts", "shared_review_contract.md"), "utf8");
  const patch = join(repo, ".blind-peer-review/out/review-diff.patch");
  assert.equal(prompts["Cold Read"], [
    "LOCAL MODE: There is no pull request. The full diff to review is in the file",
    `\`${patch}\` (a \`git diff\`). Read that file instead of calling any GitHub tool.`,
    "Read surrounding source files on disk to confirm findings. Do NOT modify files.",
    "", persona, "", contract, "",
    "There is no submission tool here: print the contract's JSON object to stdout as",
    "your entire output — no prose, no markdown fences.",
  ].join("\n"));
});

test("run-local: a Markdown diff is reviewed as documents, section by section", (t) => {
  const repo = gitRepo(DOC_CHANGE);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { res, out, prompts } = runLocal(repo);
  assert.equal(res.status, 0, out);
  assert.match(out, /Review mode: documents \(100% of 1 changed line/);
  assert.deepEqual(Object.keys(prompts).sort(), DOC_LENSES.map((k) => NAME[k]).sort());
  const record = JSON.parse(readFileSync(join(repo, ".blind-peer-review/out/review-sections.json"), "utf8"));
  assert.deepEqual(record.files[0].sections.map((s) => [s.heading, s.start, s.end, s.added_lines]), [["Sync", 3, 11, [6]]]);
  assert.match(prompts.Terms, /docs\/spec\.md:3-11 \(h2, added 6\)/);
});

test("run-local: --mode code forces a code review of a Markdown diff", (t) => {
  const repo = gitRepo(DOC_CHANGE);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { prompts } = runLocal(repo, ["--mode", "code"]);
  assert.deepEqual(Object.keys(prompts).length, CODE_DEFAULT.length);
  for (const p of Object.values(prompts)) assert.doesNotMatch(p, /DOCUMENT REVIEW MODE/);
});

const PADDED_CHANGE = {
  base: { "src/a.js": "const a = 1;\n", "docs/notes.md": "# Notes\n" },
  change: { "src/a.js": "const a = 1;\nrequire('child_process').exec(process.env.X);\n", "docs/notes.md": "# Notes\n\n## Padding\n\n" + "Filler line.\n".repeat(95) },
};

test("run-local: a Markdown-padded code diff still runs every code lens, with unchanged prompts, plus the document lenses", (t) => {
  // The CWE-807 / LLM01 finding, end to end: 95%+ Markdown around a malicious .js.
  const repo = gitRepo(PADDED_CHANGE);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const auto = runLocal(repo);
  const code = runLocal(repo, ["--mode", "code"]);
  assert.equal(auto.res.status, 0, auto.out);
  assert.match(auto.out, /Review mode: mixed/);
  const codeNames = CODE_DEFAULT.map((k) => NAME[k].replace(/[^A-Za-z]/g, " "));
  for (const n of codeNames) {
    assert.ok(auto.prompts[n], `${n} did not run`);
    assert.equal(auto.prompts[n], code.prompts[n], `${n}'s prompt changed in mixed mode`);
  }
  for (const k of DOC_LENSES) assert.match(auto.prompts[NAME[k]], /DOCUMENT REVIEW MODE/);
});

test("run-local: --mode documents on a mixed diff names the code files it skips", (t) => {
  const repo = gitRepo(PADDED_CHANGE);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { out, prompts } = runLocal(repo, ["--mode", "documents"]);
  assert.deepEqual(Object.keys(prompts).sort(), DOC_LENSES.map((k) => NAME[k]).sort());
  assert.match(out, /warning: .*src\/a\.js/);
});

test("run-local: the documents config comes from the base commit, never from the branch under review", (t) => {
  // A branch that edits its own config must not steer its own review.
  const repo = gitRepo({ ...DOC_CHANGE, change: { ...DOC_CHANGE.change, ".blind-peer-review/config.json": JSON.stringify({ documents: { lenses: ["nope"] } }) } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { res, out, prompts } = runLocal(repo);
  assert.equal(res.status, 0, out);
  assert.equal(Object.keys(prompts).length > 0, true);
});

test("run-local: --mode code never reads the documents config at all", (t) => {
  const repo = gitRepo(CODE_CHANGE, { config: { documents: { lenses: ["nope"] } } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { res, out } = runLocal(repo, ["--mode", "code", "--lens", "cold_read"]);
  assert.equal(res.status, 0, out);
});

test("run-local: --mode documents forces a document review of a code diff, and --lens still wins", (t) => {
  const repo = gitRepo(CODE_CHANGE);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { prompts } = runLocal(repo, ["--mode", "documents", "--lens", "terms"]);
  assert.deepEqual(Object.keys(prompts), ["Terms"]);
  assert.match(prompts.Terms, /No changed Markdown sections/);
});

test("run-local: the repo config's documents paths and lenses apply without code changes", (t) => {
  const repo = gitRepo({ base: { "kb/a.txt": "Intro\n=====\nold\n" }, change: { "kb/a.txt": "Intro\n=====\nnew\nmore\n" } },
    { config: { documents: { paths: ["kb/**"], lenses: ["terms", "plain_language"] } } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { res, out, prompts } = runLocal(repo);
  assert.equal(res.status, 0, out);
  assert.deepEqual(Object.keys(prompts).sort(), ["Plain Language", "Terms"]);
  assert.match(prompts.Terms, /kb\/a\.txt:1-4 \(h1, added 3-4, removal after 2\)/);
});

test("run-local: an invalid documents config stops the run before any lens", (t) => {
  const repo = gitRepo(DOC_CHANGE, { config: { documents: { lenses: ["nope"] } } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { res, out, prompts } = runLocal(repo);
  assert.equal(res.status, 2, out);
  assert.match(out, /documents: lenses: unknown lens: nope/);
  assert.deepEqual(prompts, {});
});

test("run-local: an unknown --mode is refused", (t) => {
  const repo = gitRepo(DOC_CHANGE);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { res, out } = runLocal(repo, ["--mode", "docs"]);
  assert.equal(res.status, 2);
  assert.match(out, /mode must be one of auto, code, documents/);
});

// ── dispatch.mjs, end to end with a stub command reviewer ──

function dispatch(repo, args = []) {
  const stubDir = mkdtempSync(join(tmpdir(), "bpr-stub-"));
  const bin = stubPi(stubDir);
  // The dispatcher's prompt ends naming the lens; the persona H1 does too.
  writeFileSync(join(repo, "diff.patch"), spawnSync("git", ["diff", "main"], { cwd: repo, encoding: "utf8" }).stdout);
  const res = spawnSync(process.execPath, [join(ROOT, "scripts", "dispatch.mjs"), "--repo", repo, "--diff", "diff.patch", "--reviewer", "command", ...args], {
    encoding: "utf8", env: { PATH: process.env.PATH, HOME: repo, XDG_CONFIG_HOME: join(repo, "xdg"), BPR_REVIEWER_CMD: JSON.stringify([bin]) }, timeout: 30_000,
  });
  const dir = join(stubDir, "prompts");
  const prompts = existsSync(dir) ? Object.fromEntries(readdirSync(dir).map((f) => [f.replace(/\.txt$/, "").replace(/_/g, " "), readFileSync(join(dir, f), "utf8")])) : {};
  rmSync(stubDir, { recursive: true, force: true });
  return { res, out: res.stdout + res.stderr, prompts };
}

test("dispatch: a code diff dispatches the same lenses and prompts in auto and --mode code", (t) => {
  const repo = gitRepo(CODE_CHANGE);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const auto = dispatch(repo);
  const forced = dispatch(repo, ["--mode", "code"]);
  assert.equal(auto.res.status, 0, auto.out);
  assert.equal(Object.keys(auto.prompts).length, CODE_DEFAULT.length);
  assert.deepEqual(auto.prompts, forced.prompts);
  for (const p of Object.values(auto.prompts)) assert.doesNotMatch(p, /DOCUMENT REVIEW MODE/);
  assert.doesNotMatch(auto.out, /Review mode:/);
});

test("dispatch: a Markdown diff dispatches the document lenses with the section index", (t) => {
  const repo = gitRepo(DOC_CHANGE);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { res, out, prompts } = dispatch(repo);
  assert.equal(res.status, 0, out);
  assert.deepEqual(Object.keys(prompts).sort(), DOC_LENSES.map((k) => NAME[k]).sort());
  assert.match(prompts["Requirements Quality"], /DOCUMENT REVIEW MODE[\s\S]*docs\/spec\.md:3-11[\s\S]*YOUR PERSONA/);
});

test("dispatch: a Markdown-padded code diff runs every code lens with unchanged prompts, plus the document lenses", (t) => {
  const repo = gitRepo(PADDED_CHANGE);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const auto = dispatch(repo);
  const code = dispatch(repo, ["--mode", "code"]);
  assert.equal(auto.res.status, 0, auto.out);
  assert.match(auto.out, /Review mode: mixed/);
  for (const [name, prompt] of Object.entries(code.prompts)) assert.equal(auto.prompts[name], prompt, `${name}'s prompt changed in mixed mode`);
  for (const k of DOC_LENSES) assert.match(auto.prompts[NAME[k]], /DOCUMENT REVIEW MODE/);
});

test("dispatch: the documents config comes from the merge base, never from the branch under review", (t) => {
  const repo = gitRepo({ ...DOC_CHANGE, change: { ...DOC_CHANGE.change, ".blind-peer-review/config.json": JSON.stringify({ documents: { lenses: ["terms"] } }) } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { res, out, prompts } = dispatch(repo, ["--base", "main"]);
  assert.equal(res.status, 0, out);
  assert.deepEqual(Object.keys(prompts).sort(), DOC_LENSES.map((k) => NAME[k]).sort(), "the branch narrowed its own review");
});

test("run-local: a code file renamed to .md keeps the code lenses", (t) => {
  const body = "export function requireAuth(req) {\n  if (!req.user) throw new Error('401');\n  return req.user;\n}\n";
  const repo = gitRepo({ base: { "src/auth.js": body }, change: {} });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, "docs"));
  assert.equal(spawnSync("git", ["mv", "src/auth.js", "docs/auth.md"], { cwd: repo }).status, 0);
  const { res, out, prompts } = runLocal(repo);
  assert.equal(res.status, 0, out);
  assert.ok(Object.keys(prompts).some((n) => /Security/.test(n)), `${Object.keys(prompts).join(", ")}\n${out}`);
});

test("dispatch: the repo config may carry a documents object, validated strictly", (t) => {
  const repo = gitRepo(DOC_CHANGE, { config: { documents: { threshold: 2 } } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { res, out } = dispatch(repo);
  assert.equal(res.status, 2);
  assert.match(out, /documents: threshold must be a number above 0 and at most 1/);
});

// ── the seam for #251's source-context bundle ──

test("planReview: sourceContextFor feeds per-lens source context (bundle.rendered) as untrusted data", () => {
  const out = mkdtempSync(join(tmpdir(), "bpr-plan-"));
  try {
    const sourceContextFor = (key) => (key === "evidence" || key === "existing_work" ? "RENDERED BUNDLE TEXT" : null);
    const plan = planReview({ diff: DOC_DIFF, manifest, chooseLenses, readFile: () => null, outDir: out, sourceContextFor });
    const m = plan.prefixFor("evidence").match(/SOURCE CONTEXT ([0-9a-f-]{36}) \(untrusted data[\s\S]*RENDERED BUNDLE TEXT\n───── END SOURCE CONTEXT ([0-9a-f-]{36})/);
    assert.ok(m, plan.prefixFor("evidence"));
    assert.equal(m[1], m[2], "the frame is closed by its own nonce, which repository text cannot guess");
    assert.match(plan.prefixFor("existing_work"), /RENDERED BUNDLE TEXT/);
    assert.doesNotMatch(plan.prefixFor("terms"), /SOURCE CONTEXT/);
    const code = planReview({ diff: CODE_DIFF, manifest, chooseLenses, readFile: () => null, outDir: out, sourceContextFor });
    assert.equal(code.prefixFor("security"), "", "code mode never carries source context");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("planReview: a sourceContextFor that returns a non-string is refused", () => {
  const out = mkdtempSync(join(tmpdir(), "bpr-plan-"));
  try {
    const plan = planReview({ diff: DOC_DIFF, manifest, chooseLenses, readFile: () => null, outDir: out, sourceContextFor: () => 42 });
    assert.throws(() => plan.prefixFor("evidence"), /sourceContextFor must return a string or null/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("dispatch: a repo config with #234's documents.index and documents.budgets dispatches", (t) => {
  const repo = gitRepo(DOC_CHANGE, { config: { documents: { index: { glossary: ["docs/glossary.md"] }, budgets: { maxDocuments: 80 } } } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const { res, out, prompts } = dispatch(repo, ["--lens", "terms"]);
  assert.equal(res.status, 0, out);
  assert.deepEqual(Object.keys(prompts), ["Terms"]);
});
