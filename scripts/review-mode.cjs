// Code or document review? Mode selection and the `documents` config (#233).
//
// The rule is fail-closed: the pull request under review controls its own
// line counts, so the ratio may only ever ADD reviewers, never remove one.
//
//   auto, no document files            → code       (exactly today's review)
//   auto, only document files          → documents  (document lenses, plus the
//                                                     security lenses: SECURITY_LENSES)
//   auto, both, documents ≥ threshold  → mixed      (every code lens, unchanged,
//                                                     plus the document lenses)
//   auto, both, documents < threshold  → code
//   --mode code / documents            → as asked: the caller chose, not the PR
//
// Documents mode, auto or explicit, always keeps security, red_team and
// owasp_llm: Markdown can be imported as agent instructions (`@docs/x.md` from
// CLAUDE.md) or executed by site tooling (MDX-in-.md, Liquid, VitePress
// `<script setup>`, doctest globs). The surface-gated ones self-skip when the
// diff gives them nothing to look at.
//
// Padding a code PR with Markdown therefore cannot move its code out of the
// code lenses' sight (CWE-807 / LLM01, found in review of #256). The threshold
// (DEFAULT_THRESHOLD, 80% of changed lines, added plus removed, binary files
// carrying none) only decides whether a mixed diff is worth the extra document
// lenses: a code PR that also edits the README stays a plain code review.
//
// A document is a `.md` / `.markdown` file, or a file under a configured
// `paths` glob whose extension is a prose format (.txt, .rst, .adoc, …). Never
// a document, whatever the config says: instruction Markdown that agents
// execute (CLAUDE.md, AGENTS.md, SKILL.md, .github/, .claude/, agents/,
// lenses/, prompts/ …), build and dependency lists that happen to end in .txt
// (requirements*.txt, constraints*.txt, CMakeLists.txt …), and any file with a
// code or config extension.
//
// CommonJS so the CI config step (github-script) and the local runners share it.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseDiffFiles } = require("./doc-sections.cjs");

const MODES = ["auto", "code", "documents"];
// The in-host claim check (contracts/claim_check.md) names document paths in
// its prompts, and a Codex host passes those on a command line: only these
// shell-safe paths may appear there, enforced here and not by a model (#290).
const CLAIM_PATH = /^[A-Za-z0-9._/-]{1,300}$/;
function claimPaths(files) {
  return { safe: files.filter((p) => CLAIM_PATH.test(p)), skipped: files.filter((p) => !CLAIM_PATH.test(p)) };
}
const DEFAULT_THRESHOLD = 0.8;
const DOCUMENT_EXTENSIONS = /\.(md|markdown)$/i;
// The only extensions a configured `paths` glob can add: prose formats.
// Not .mdx: MDX runs imports, exports and JSX.
const PROSE_EXTENSIONS = /\.(txt|text|rst|adoc|asciidoc|asc|org|textile|wiki)$/i;
// Markdown that agents read as instructions is code surface, not a document.
// Matched case-insensitively (lower-cased path against these lower-case globs).
const INSTRUCTION_PATHS = [
  "**/claude.md", "**/claude.local.md", "**/agents.md", "**/agent.md", "**/gemini.md", "**/skill.md",
  "**/conventions.md", "**/shared_instructions.md", "**/.cursorrules", "**/.windsurfrules",
  "**/*.prompt.md", "**/*.instructions.md", "**/*.chatmode.md",
  "**/.github/**", "**/.claude/**", "**/.claude-plugin/**", "**/.cursor/**", "**/.codex/**", "**/.blind-peer-review/**",
  "**/.windsurf/**", "**/.clinerules/**", "**/.gemini/**", "**/.roo/**", "**/.kiro/**", "**/.amazonq/**", "**/.junie/**",
  "**/agents/**", "**/lenses/**", "**/prompts/**", "**/skills/**", "**/commands/**", "**/hooks/**", "**/contracts/**",
  "**/agents.override.md", "**/crush.md", "**/qwen.md", "**/warp.md",
  "**/.opencode/**", "**/.continue/**", "**/.trae/**", "**/.augment/**", "**/.openhands/**", "**/memory-bank/**",
  "**/.agent/**", "**/.agents/**", "**/.kilocode/**",
];
// Build inputs and dependency lists with a prose extension: a `paths` glob
// such as "**" must not turn them into documents. Lower-case, like the above.
const BUILD_PATHS = [
  "**/*requirements*.txt", "**/requirements/**/*.txt", "**/*constraints*.txt",
  "**/cmakelists.txt", "**/cmakecache.txt", "**/runtime.txt", "**/packages.txt", "**/apt.txt",
];
// Kept in every documents-mode review, whatever the configured lens set.
const SECURITY_LENSES = ["security", "red_team", "owasp_llm"];

/** "documents" | "code" | "auto"; undefined means auto. Anything else is an error. */
function parseModeFlag(raw) {
  if (raw === undefined || raw === null) return "auto";
  const v = String(raw).trim();
  if (!MODES.includes(v)) throw new Error(`mode must be one of ${MODES.join(", ")} (got ${JSON.stringify(raw)})`);
  return v;
}

// ───────────────────────────── globs ─────────────────────────────

/**
 * A deliberately small glob dialect: `*` (within a segment), `**` (any number
 * of segments, including none), `?` (one character), everything else literal.
 * Relative POSIX paths only. Brackets, braces, negation and backslashes are
 * refused rather than half-supported, so a pattern means what it reads as.
 */
function globToRegExp(glob) {
  if (typeof glob !== "string" || !glob.length || glob.length > 300) throw new Error(`invalid glob ${JSON.stringify(glob)}: must be a nonempty string of at most 300 characters`);
  if (/[\u0000-\u001f\\[\]{}!]/.test(glob)) throw new Error(`invalid glob ${JSON.stringify(glob)}: control characters, backslashes, [ ] { } and ! are not supported`);
  if (glob.startsWith("/") || glob.split("/").some((seg) => seg === ".." || seg === ".")) throw new Error(`invalid glob ${JSON.stringify(glob)}: must be a relative path without . or .. segments`);
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      re += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    // Every regex metacharacter, backslash included: the validator above
    // refuses several of these, but escaping must not depend on it.
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const matchesAny = (p, globs = []) => globs.some((g) => globToRegExp(g).test(p));

/**
 * Is `p` reviewed as a document? .md/.markdown, plus prose files under the
 * configured paths, minus exclude — and never instruction Markdown.
 */
function isDocumentPath(p, documents = {}) {
  if (typeof p !== "string" || !p) return false;
  const lower = p.toLowerCase();
  if (matchesAny(lower, INSTRUCTION_PATHS) || matchesAny(lower, BUILD_PATHS) || matchesAny(p, documents.exclude)) return false;
  return DOCUMENT_EXTENSIONS.test(p) || (PROSE_EXTENSIONS.test(p) && matchesAny(p, documents.paths));
}

// ───────────────────────────── selection ─────────────────────────────

/** Per-file changed-line counts from a unified diff. */
function fileStats(diff) {
  return parseDiffFiles(diff).map((f) => ({ path: f.path || f.oldPath, oldPath: f.oldPath && f.oldPath !== f.path ? f.oldPath : null, added: f.addedCount, removed: f.removedCount, binary: f.binary }));
}

/**
 * Decide the review mode.
 *   files      [{ path, added, removed, binary? }] — from fileStats or the PR's file list
 *   override   "auto" (default) | "code" | "documents"
 *   documents  the validated `documents` config (paths, exclude, threshold)
 * Returns { mode: "code"|"documents"|"mixed", source: "override"|"auto", share, documentLines, totalLines,
 * threshold, documentFiles, nonDocumentFiles, reason }.
 */
function selectReviewMode({ files, override = "auto", documents = {} }) {
  const wanted = parseModeFlag(override);
  const threshold = documents.threshold ?? DEFAULT_THRESHOLD;
  let documentLines = 0, totalLines = 0;
  const documentFiles = [], nonDocumentFiles = [];
  for (const f of files) {
    const lines = f.binary ? 0 : (f.added || 0) + (f.removed || 0);
    totalLines += lines;
    // A rename or copy is a document only if BOTH sides are: moving code (or
    // an instruction file) to docs/x.md removes it from the code tree.
    if (isDocumentPath(f.path, documents) && (!f.oldPath || isDocumentPath(f.oldPath, documents))) { documentLines += lines; documentFiles.push(f.path); }
    else nonDocumentFiles.push(f.oldPath ? `${f.oldPath} -> ${f.path}` : f.path);
  }
  const share = totalLines ? documentLines / totalLines : 0;
  const base = { share, documentLines, totalLines, threshold, documentFiles, nonDocumentFiles };
  if (wanted !== "auto") return { ...base, mode: wanted, source: "override", reason: `mode ${wanted} was requested` };
  const pct = `${Math.round(share * 100)}% of ${totalLines} changed line(s) are in documents (threshold ${Math.round(threshold * 100)}%)`;
  if (!documentFiles.length) return { ...base, mode: "code", source: "auto", reason: pct };
  if (!nonDocumentFiles.length) return { ...base, mode: "documents", source: "auto", reason: `${pct}; only document files changed` };
  // Both kinds changed: the code lenses always stay. The share only decides
  // whether the document lenses are added on top.
  return share >= threshold
    ? { ...base, mode: "mixed", source: "auto", reason: `${pct}; every code lens still reviews the ${nonDocumentFiles.length} non-document file(s)` }
    : { ...base, mode: "code", source: "auto", reason: pct };
}

// ───────────────────────────── lens sets ─────────────────────────────

/** The lenses the manifest marks as document lenses, in manifest order. */
function documentLensKeys(manifest) {
  return manifest.lenses.filter((l) => l.mode === "documents").map((l) => l.key);
}

/**
 * The default lens set for a mode. Code mode is the manifest's default set,
 * exactly as before document mode existed; the documents config cannot reach
 * it. Documents mode is the configured `lenses`, else every document lens.
 * Documents mode then adds SECURITY_LENSES (those the manifest has, not
 * already listed), so a Markdown-only change still gets a security review.
 * Mixed is the code set (or `codeLenses`, e.g. CI's `enabled`) followed by the
 * document set, deduplicated. A lens library with no document lenses (an
 * older vendored copy) falls back to the code set: fewer lenses is never the
 * answer to "the PR has documents in it".
 */
function lensesForMode({ manifest, mode, documents = {}, codeLenses = null }) {
  const code = codeLenses ?? manifest.lenses.filter((l) => l.default_enabled).map((l) => l.key);
  if (mode === "code") return [...code];
  const docs = documents.lenses ? [...documents.lenses] : documentLensKeys(manifest);
  if (!docs.length) return [...code];
  if (mode === "documents") {
    const known = new Set(manifest.lenses.map((l) => l.key));
    return [...docs, ...SECURITY_LENSES.filter((k) => known.has(k) && !docs.includes(k))];
  }
  // The code list goes through as given (lens-matrix rejects duplicates in it).
  return [...code, ...docs.filter((k) => !code.includes(k))];
}

// ───────────────────────────── config ─────────────────────────────

const DOC_KEYS = ["paths", "exclude", "threshold", "lenses", "references", "templates", "index", "budgets"];

// The source-context keys #234 (scripts/source-context.mjs, PR #251) reads from
// the same `documents` object. Mirrored here, with the same rules and limits,
// so one config validates the same way in both places. Keep in step with
// source-context.mjs CATEGORIES / DEFAULT_BUDGETS / BUDGET_CEILINGS / MAX_GLOBS.
const INDEX_CATEGORIES = ["catalog", "glossary", "decisions", "plans"];
const MAX_INDEX_GLOBS = 50;
const BUDGET_CEILINGS = { maxDocuments: 1000, maxBytes: 16 * 1024 * 1024, maxChars: 4_000_000, maxLinks: 2000, maxTerms: 500, maxHitsPerTerm: 200 };
const TEMPLATE_KEYS = ["name", "paths", "lenses", "required_headings"];

/**
 * Validate the `documents` object of `.blind-peer-review/config.json`, strictly:
 * unknown keys, wrong types, bad globs and unknown lens keys are all errors,
 * because a config that silently stops applying changes what gets reviewed.
 *
 *   paths       globs reviewed as documents in addition to .md/.markdown
 *   exclude     globs never reviewed as documents (CHANGELOG.md, vendored docs)
 *   threshold   share of changed lines that selects document mode, (0, 1]
 *   lenses      lens keys document mode runs (default: every document lens)
 *   references  globs of files lenses should consult: glossary, decision log
 *   templates   [{ name, paths, lenses?, required_headings? }] — documents under
 *               `paths` follow template `name`; only `lenses` review them, and
 *               `required_headings` are the headings the template expects
 *   index       #234: { catalog|glossary|decisions|plans: [globs] } for source context
 *   budgets     #234: positive integer limits on the source-context bundle
 */
function validateDocumentsConfig(raw, { knownLenses, documentLenses = [], source = "config" }) {
  const fail = (m) => { throw new Error(`${source}: documents: ${m}`); };
  const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!object(raw)) fail("must be a JSON object");
  const unknown = Object.keys(raw).filter((k) => !DOC_KEYS.includes(k));
  if (unknown.length) fail(`unknown key(s): ${unknown.join(", ")} (known: ${DOC_KEYS.join(", ")})`);

  const globs = (v, name) => {
    if (v === undefined) return [];
    if (!Array.isArray(v)) fail(`${name} must be an array of globs`);
    return v.map((g) => { try { globToRegExp(g); } catch (e) { fail(`${name}: ${e.message}`); } return g; });
  };
  const lensList = (v, name) => {
    if (!Array.isArray(v) || !v.length) fail(`${name} must name at least one lens`);
    for (const k of v) if (typeof k !== "string" || !knownLenses.includes(k)) fail(`${name}: unknown lens: ${k} (known: ${knownLenses.join(", ")})`);
    const dupes = v.filter((k, i) => v.indexOf(k) !== i);
    if (dupes.length) fail(`${name} names a lens more than once: ${[...new Set(dupes)].join(", ")}`);
    return [...v];
  };

  const out = { paths: globs(raw.paths, "paths"), exclude: globs(raw.exclude, "exclude"), references: globs(raw.references, "references"), templates: [] };
  if (raw.threshold !== undefined) {
    if (typeof raw.threshold !== "number" || !(raw.threshold > 0 && raw.threshold <= 1)) fail("threshold must be a number above 0 and at most 1");
    out.threshold = raw.threshold;
  }
  if (raw.lenses !== undefined) out.lenses = lensList(raw.lenses, "lenses");
  if (raw.index !== undefined) {
    if (!object(raw.index)) fail("index must be an object");
    const bad = Object.keys(raw.index).filter((k) => !INDEX_CATEGORIES.includes(k));
    if (bad.length) fail(`index: unknown key(s): ${bad.join(", ")} (known: ${INDEX_CATEGORIES.join(", ")})`);
    out.index = {};
    for (const [cat, list] of Object.entries(raw.index)) {
      if (Array.isArray(list) && list.length > MAX_INDEX_GLOBS) fail(`index.${cat} has more than ${MAX_INDEX_GLOBS} globs`);
      out.index[cat] = globs(list, `index.${cat}`);
    }
  }
  if (raw.budgets !== undefined) {
    if (!object(raw.budgets)) fail("budgets must be an object");
    const bad = Object.keys(raw.budgets).filter((k) => !Object.hasOwn(BUDGET_CEILINGS, k));
    if (bad.length) fail(`budgets: unknown key(s): ${bad.join(", ")} (known: ${Object.keys(BUDGET_CEILINGS).join(", ")})`);
    out.budgets = {};
    for (const [k, v] of Object.entries(raw.budgets)) {
      if (!Number.isSafeInteger(v) || v < 1) fail(`budgets.${k} must be a positive integer`);
      if (v > BUDGET_CEILINGS[k]) fail(`budgets.${k} is ${v}, above its ceiling of ${BUDGET_CEILINGS[k]}`);
      out.budgets[k] = v;
    }
  }
  if (raw.templates !== undefined) {
    if (!Array.isArray(raw.templates)) fail("templates must be an array");
    const names = new Set();
    raw.templates.forEach((t, i) => {
      const at = `templates[${i}]`;
      if (!object(t)) fail(`${at} must be an object`);
      const extra = Object.keys(t).filter((k) => !TEMPLATE_KEYS.includes(k));
      if (extra.length) fail(`${at}: unknown key(s): ${extra.join(", ")}`);
      if (typeof t.name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(t.name)) fail(`${at}.name must be a lowercase identifier (letters, digits, - and _)`);
      if (names.has(t.name)) fail(`template name used twice: ${t.name}`);
      names.add(t.name);
      if (!Array.isArray(t.paths) || !t.paths.length) fail(`${at}.paths must be a nonempty array of globs`);
      const tpl = { name: t.name, paths: globs(t.paths, `${at}.paths`) };
      if (t.lenses !== undefined) {
        tpl.lenses = lensList(t.lenses, `${at}.lenses`);
        {
          // Against what documents mode will actually run: the configured set,
          // else the document lenses. Otherwise the template's files would get
          // no section index from anyone.
          const runs = out.lenses ?? documentLenses;
          const off = tpl.lenses.filter((k) => !runs.includes(k));
          if (off.length) fail(`${at}.lenses names ${off.join(", ")}, which documents.lenses does not run`);
        }
      }
      if (t.required_headings !== undefined) {
        if (!Array.isArray(t.required_headings) || t.required_headings.some((h) => typeof h !== "string" || !h.trim() || h.length > 200 || /[\u0000-\u001f]/.test(h))) {
          fail(`${at}.required_headings must be an array of nonempty single-line strings`);
        }
        tpl.required_headings = [...t.required_headings];
      }
      out.templates.push(tpl);
    });
  }
  return out;
}

/** The first template whose paths match `p`, or null. */
function templateFor(p, documents = {}) {
  return (documents.templates || []).find((t) => matchesAny(p, t.paths)) || null;
}

// ───────────────────────────── the base-commit config ─────────────────────────────

const CONFIG_PATH = ".blind-peer-review/config.json";
// The same order scope-diff.mjs tries, so the patch and its mode, config and
// source context come from one merge base when no --base is given (#284).
const DEFAULT_BASES = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];

/** The validated `documents` object of a parsed repo config; {} when absent. */
function documentsFromConfig(config, manifest, source = CONFIG_PATH) {
  if (!config || config.documents === undefined) return {};
  return validateDocumentsConfig(config.documents, { knownLenses: manifest.lenses.map((l) => l.key), documentLenses: documentLensKeys(manifest), source });
}

/**
 * The merge base of HEAD and `base` (or the first default branch that
 * resolves), or null. A ref that starts with "-" is never passed to git.
 */
function resolveMergeBase(repo, base = null) {
  for (const ref of base ? [base] : DEFAULT_BASES) {
    if (typeof ref !== "string" || !ref || ref.startsWith("-")) continue;
    const r = spawnSync("git", ["merge-base", "HEAD", ref], { cwd: repo, encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

/**
 * The validated `documents` config as it stands on the BASE side of the
 * review: the merge base of HEAD and `base` (or the first default branch that
 * resolves). A branch that edits its own config therefore cannot steer its own
 * review; its config takes effect once merged, as in CI. `--mode code` reads
 * nothing, so a code review cannot fail on it.
 *   Returns { documents, source, commit, warning? }; commit is the merge base
 *   (null when none resolves, or in code mode).
 */
function readBaseDocumentsConfig({ repo, base = null, mergeBase = null, manifest, modeFlag }) {
  if (parseModeFlag(modeFlag) === "code") return { documents: {}, source: null, commit: null };
  const commit = mergeBase || resolveMergeBase(repo, base);
  if (!commit) return { documents: {}, source: null, commit: null, warning: `no base commit found, so ${CONFIG_PATH} "documents" is not applied (it is read from the base, never the branch under review)` };
  const shown = spawnSync("git", ["show", `${commit}:${CONFIG_PATH}`], { cwd: repo, encoding: "utf8" });
  if (shown.status !== 0) return { documents: {}, source: null, commit };
  const source = `${CONFIG_PATH} at ${commit.slice(0, 12)}`;
  let parsed;
  try { parsed = JSON.parse(shown.stdout); } catch (e) { throw new Error(`${source}: not valid JSON: ${e.message}`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${source}: must be a JSON object`);
  return { documents: documentsFromConfig(parsed, manifest, source), source, commit };
}

// ───────────────────────────── CI (mode=config) ─────────────────────────────

const parseList = (raw) => String(raw || "").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean);

/**
 * The action's "Select the review mode" step. Outputs `review_mode` and the
 * `enabled` lens list the matrix is built from.
 *
 * Document paths come from the workflow's `document_paths` input ONLY — never
 * from the pull request's own `.blind-peer-review/config.json`, which the PR
 * under review could edit to move its code out of the code lenses' sight.
 */
const LIST_FILES_CAP = 3000; // pulls.listFiles returns at most this many files

async function run({ core, github, context, env }) {
  const requested = parseModeFlag(env.REVIEW_MODE || "code");
  if (requested === "code") {
    core.setOutput("review_mode", "code");
    core.setOutput("enabled", env.ENABLED ?? "");
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(env.ACTION_PATH, "lenses", "manifest.json"), "utf8"));
  const documentLenses = parseList(env.DOCUMENT_LENSES);
  const documents = validateDocumentsConfig({
    paths: parseList(env.DOCUMENT_PATHS),
    ...(documentLenses.length ? { lenses: documentLenses } : {}),
  }, { knownLenses: manifest.lenses.map((l) => l.key), documentLenses: documentLensKeys(manifest), source: "action inputs" });

  const pr = String(env.PR_NUMBER || "").trim();
  const havePr = /^[1-9][0-9]*$/.test(pr);
  const listFiles = async () => {
    const listed = await github.paginate(github.rest.pulls.listFiles, { owner: context.repo.owner, repo: context.repo.repo, pull_number: Number(pr), per_page: 100 });
    return {
      files: listed.map((f) => ({ path: f.filename, oldPath: f.previous_filename && f.previous_filename !== f.filename ? f.previous_filename : null, added: f.additions || 0, removed: f.deletions || 0 })),
      capped: listed.length >= LIST_FILES_CAP,
    };
  };
  const list = (paths) => `${paths.slice(0, 20).join(", ")}${paths.length > 20 ? ", …" : ""}`;

  let mode = requested;
  if (requested === "documents") {
    // The workflow chose this, not the PR; but say what it leaves un-reviewed as code.
    if (havePr) {
      const { files } = await listFiles();
      const skipped = selectReviewMode({ files, documents }).nonDocumentFiles;
      if (skipped.length) core.warning(`review_mode documents: no code lens reviews these non-document files (only the document and security lenses run): ${list(skipped)}. Use review_mode auto or code to code-review them.`);
    }
  } else if (!havePr) {
    core.warning("review_mode auto: no pull request number, so the changed files are unknown — reviewing as code.");
    mode = "code";
  } else {
    const { files, capped } = await listFiles();
    if (capped) {
      // A truncated list cannot prove the PR is documents only: keep the code lenses.
      core.warning(`review_mode auto: the PR lists ${LIST_FILES_CAP} or more files, the API's cap, so the file list may be incomplete — keeping every code lens and adding the document lenses.`);
      mode = "mixed";
    } else {
      const sel = selectReviewMode({ files, documents });
      core.info(`review_mode auto: ${sel.reason} → ${sel.mode}.`);
      mode = sel.mode;
    }
  }
  core.setOutput("review_mode", mode);
  if (mode === "code") { core.setOutput("enabled", env.ENABLED ?? ""); return; }
  const codeLenses = parseList(env.ENABLED);
  if (mode === "mixed" && !codeLenses.length) throw new Error("review_mode auto: the diff changes code, but `enabled` lists no lenses; refusing to drop every code lens");
  core.setOutput("enabled", lensesForMode({ manifest, mode, documents, codeLenses }).join("\n"));
}

// ───────────────────────────── CLI (the check skill) ─────────────────────────────

const CLI_USAGE = "usage: review-mode.cjs --diff <patch> [--mode auto|code|documents] [--base <ref>] [--repo <dir>] [--out <dir>]";

/**
 * Classify a patch the way the local runners do, for a host that runs the
 * lenses itself (skills/check): the host model must not decide which files are
 * documents. Prints one JSON object: { mode, source, reason, lenses,
 * document_files, non_document_files, merge_base, config_source, warnings }.
 * `lenses` is the mode's default set; --lens / --skip are applied by the
 * caller. It removes `<out>/source-context.md` and `<out>/review-sections.json`
 * left by an earlier run, so a host lens never reads context for another diff.
 * Exit 0 on success, 2 on misuse or an invalid config.
 */
function cli(argv, { stdout = process.stdout, stderr = process.stderr, cwd = process.cwd() } = {}) {
  const opt = { diff: null, mode: undefined, base: null, repo: cwd, out: null };
  const flags = { "--diff": "diff", "--mode": "mode", "--base": "base", "--repo": "repo", "--out": "out" };
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === "-h" || a === "--help") { stdout.write(`${CLI_USAGE}\n`); return 0; }
      if (!Object.hasOwn(flags, a)) throw new Error(`unknown argument ${JSON.stringify(a)}`);
      const v = argv[++i];
      if (v === undefined || v.startsWith("-")) throw new Error(`${a} requires a value`);
      opt[flags[a]] = v;
    }
    if (!opt.diff) throw new Error("--diff is required");
    const mode = parseModeFlag(opt.mode);
    const repo = path.resolve(cwd, opt.repo);
    const out = path.resolve(repo, opt.out ?? ".blind-peer-review/out");
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "lenses", "manifest.json"), "utf8"));
    const diff = fs.readFileSync(path.resolve(cwd, opt.diff), "utf8");
    const { removeOutput } = require("./safe-output.cjs");
    for (const f of ["source-context.md", "review-sections.json"]) removeOutput(path.join(out, f));
    const cfg = readBaseDocumentsConfig({ repo, base: opt.base, manifest, modeFlag: mode });
    const warnings = cfg.warning ? [cfg.warning] : [];
    const sel = selectReviewMode({ files: fileStats(diff), override: mode, documents: cfg.documents });
    if (sel.mode === "documents" && sel.nonDocumentFiles.length) {
      warnings.push(`review mode documents: no code lens reviews these non-document files (only the document and security lenses run): ${sel.nonDocumentFiles.slice(0, 20).join(", ")}${sel.nonDocumentFiles.length > 20 ? ", …" : ""}. Drop --mode documents to code-review them.`);
    }
    // Claim checks run in documents or mixed mode only: code mode gets no claim paths.
    const claim = claimPaths(sel.mode === "code" ? [] : sel.documentFiles);
    if (claim.skipped.length) warnings.push(`claim checks: ${claim.skipped.length} document path(s) are not shell-safe and get no claim check`);
    stdout.write(`${JSON.stringify({
      mode: sel.mode, source: sel.source, reason: sel.reason, lenses: lensesForMode({ manifest, mode: sel.mode, documents: cfg.documents }),
      document_files: sel.documentFiles, non_document_files: sel.nonDocumentFiles,
      claim_paths: claim.safe, claim_skipped: claim.skipped,
      merge_base: cfg.commit ?? resolveMergeBase(repo, opt.base), config_source: cfg.source, warnings,
    }, null, 2)}\n`);
    return 0;
  } catch (e) {
    stderr.write(`review-mode: ${e.message}\n${CLI_USAGE}\n`);
    return 2;
  }
}

if (require.main === module) process.exitCode = cli(process.argv.slice(2));

module.exports = {
  MODES, DEFAULT_THRESHOLD, DEFAULT_BASES, CLAIM_PATH, claimPaths, SECURITY_LENSES, parseModeFlag, globToRegExp, matchesAny, isDocumentPath, fileStats, selectReviewMode,
  documentLensKeys, lensesForMode, validateDocumentsConfig, templateFor, documentsFromConfig, resolveMergeBase, readBaseDocumentsConfig, cli, run,
};
