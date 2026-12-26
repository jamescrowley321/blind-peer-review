// Code or document review? Mode selection and the `documents` config (#233).
//
// A diff is reviewed as DOCUMENTS when at least DEFAULT_THRESHOLD (80%) of its
// changed lines — added plus removed, binary files carrying none — are in
// document paths. Document paths are `.md` / `.markdown` files, plus any globs
// the repo config (locally) or the workflow (in CI) adds, minus `exclude`.
//
// Why changed lines and not changed files: a code PR that also edits the README
// must stay a code review, and a spec PR that touches one small JSON sidecar
// must not lose its document lenses. A file count gets both wrong; a line share
// gets both right. Why 80%: below it the code in a mixed PR is big enough to
// deserve the code lenses; the remaining code in a document review is named in
// a warning, and `--mode code` (or `review_mode: code`) reviews it as code.
//
// Code review is the default whenever the diff is not mostly documents, and
// selecting it changes nothing: the lens set, prompts and gate are today's.
//
// CommonJS so the CI config step (github-script) and the local runners share it.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseDiffFiles } = require("./doc-sections.cjs");

const MODES = ["auto", "code", "documents"];
const DEFAULT_THRESHOLD = 0.8;
const DOCUMENT_EXTENSIONS = /\.(md|markdown)$/i;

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

/** Is `p` reviewed as a document? .md/.markdown, plus configured paths, minus exclude. */
function isDocumentPath(p, documents = {}) {
  if (matchesAny(p, documents.exclude)) return false;
  return DOCUMENT_EXTENSIONS.test(p) || matchesAny(p, documents.paths);
}

// ───────────────────────────── selection ─────────────────────────────

/** Per-file changed-line counts from a unified diff. */
function fileStats(diff) {
  return parseDiffFiles(diff).map((f) => ({ path: f.path || f.oldPath, added: f.addedCount, removed: f.removedCount, binary: f.binary }));
}

/**
 * Decide the review mode.
 *   files      [{ path, added, removed, binary? }] — from fileStats or the PR's file list
 *   override   "auto" (default) | "code" | "documents"
 *   documents  the validated `documents` config (paths, exclude, threshold)
 * Returns { mode, source: "override"|"auto", share, documentLines, totalLines,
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
    if (isDocumentPath(f.path, documents)) { documentLines += lines; documentFiles.push(f.path); }
    else nonDocumentFiles.push(f.path);
  }
  const share = totalLines ? documentLines / totalLines : 0;
  const base = { share, documentLines, totalLines, threshold, documentFiles, nonDocumentFiles };
  if (wanted !== "auto") return { ...base, mode: wanted, source: "override", reason: `mode ${wanted} was requested` };
  const pct = `${Math.round(share * 100)}% of ${totalLines} changed line(s) are in documents (threshold ${Math.round(threshold * 100)}%)`;
  return documentLines > 0 && share >= threshold
    ? { ...base, mode: "documents", source: "auto", reason: pct }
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
 */
function lensesForMode({ manifest, mode, documents = {} }) {
  if (mode === "documents") return documents.lenses ? [...documents.lenses] : documentLensKeys(manifest);
  return manifest.lenses.filter((l) => l.default_enabled).map((l) => l.key);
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
function validateDocumentsConfig(raw, { knownLenses, source = "config" }) {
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
        if (out.lenses) {
          const off = tpl.lenses.filter((k) => !out.lenses.includes(k));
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
  }, { knownLenses: manifest.lenses.map((l) => l.key), source: "action inputs" });

  let mode = requested;
  if (requested === "auto") {
    const pr = String(env.PR_NUMBER || "").trim();
    if (!/^[1-9][0-9]*$/.test(pr)) {
      core.warning("review_mode auto: no pull request number, so the changed files are unknown — reviewing as code.");
      mode = "code";
    } else {
      const listed = await github.paginate(github.rest.pulls.listFiles, { owner: context.repo.owner, repo: context.repo.repo, pull_number: Number(pr), per_page: 100 });
      const files = listed.map((f) => ({ path: f.filename, added: f.additions || 0, removed: f.deletions || 0 }));
      const sel = selectReviewMode({ files, documents });
      core.info(`review_mode auto: ${sel.reason} → ${sel.mode}.`);
      if (sel.mode === "documents" && sel.nonDocumentFiles.length) {
        core.warning(`Reviewing as documents; these non-document files get document lenses only: ${sel.nonDocumentFiles.slice(0, 20).join(", ")}${sel.nonDocumentFiles.length > 20 ? ", …" : ""}. Set review_mode: code to review them as code.`);
      }
      mode = sel.mode;
    }
  }
  core.setOutput("review_mode", mode);
  core.setOutput("enabled", mode === "documents" ? lensesForMode({ manifest, mode, documents }).join("\n") : env.ENABLED ?? "");
}

module.exports = {
  MODES, DEFAULT_THRESHOLD, parseModeFlag, globToRegExp, matchesAny, isDocumentPath, fileStats, selectReviewMode,
  documentLensKeys, lensesForMode, validateDocumentsConfig, templateFor, run,
};
