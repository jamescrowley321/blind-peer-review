// Code or document review? Mode selection and the `documents` config (#233).
//
// The rule is fail-closed: the pull request under review controls its own
// line counts, so the ratio may only ever ADD reviewers, never remove one.
//
//   auto, no document files            → code       (exactly today's review)
//   auto, only document files          → documents  (document lenses only)
//   auto, both, documents ≥ threshold  → mixed      (every code lens, unchanged,
//                                                     plus the document lenses)
//   auto, both, documents < threshold  → code
//   --mode code / documents            → as asked: the caller chose, not the PR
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
// lenses/, prompts/ …) and any file with a code or config extension.
//
// CommonJS so the CI config step (github-script) and the local runners share it.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseDiffFiles } = require("./doc-sections.cjs");

const MODES = ["auto", "code", "documents"];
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
];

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
  if (matchesAny(p.toLowerCase(), INSTRUCTION_PATHS) || matchesAny(p, documents.exclude)) return false;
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
  if (mode === "documents") return docs;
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
    const bad = Object.keys(raw.budgets).filter((k) => !(k in BUDGET_CEILINGS));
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
      if (skipped.length) core.warning(`review_mode documents: these non-document files get document lenses only: ${list(skipped)}. Use review_mode auto or code to code-review them.`);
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

module.exports = {
  MODES, DEFAULT_THRESHOLD, parseModeFlag, globToRegExp, matchesAny, isDocumentPath, fileStats, selectReviewMode,
  documentLensKeys, lensesForMode, validateDocumentsConfig, templateFor, run,
};
