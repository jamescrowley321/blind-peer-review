// model-family.cjs — model-family independence between author and reviewers (#218).
//
// "Blind" review assumes the reviewer does not share the author's blind spots.
// Nothing stopped a change written by one model family from being reviewed
// only by that family. This module is the one place that decides:
//
//   familyOf(id)             a model id -> its family, or "unknown"
//   resolveAuthor(...)       who wrote the change: a TRUSTED declaration
//                            (author_model input, --author-model, config) plus
//                            families DETECTED in untrusted PR text
//   independenceOf(...)      one reviewer model vs the author
//   applyFamilyPolicy(...)   a lens's fallback chain under off | warn | require
//   coverage(...)            distinct independent families across completed lanes
//
// Families. A provider prefix (`anthropic/`, `z-ai/`, `meta-llama/`, ...) names
// the family; `openrouter/` and a `:suffix` (`:free`, `:thinking`) are dropped
// first. Bare ids (`claude-opus-5-5`, `gpt-5.2`, `glm-5.2`, Bedrock's
// `us.anthropic.claude-...`) map by name. An id this module does not know, a
// router (`openrouter/auto`) or a host that serves several lineages
// (`nvidia/...`) is `unknown`, never a guess. Another version or size of the
// same family is the same family.
//
// Trust. The PR's text (its body, its commit trailers) is written by the
// author, so it is untrusted. It may only make the check STRICTER: a family it
// names is added to the author's families, and nothing it says removes one or
// turns an undeclared author into a known one. The author's status comes from
// the trusted declaration alone: an undeclared author stays `unknown` whatever
// the PR says. Families the PR names still count against reviewers of those
// families (same_family), but they never make a reviewer independent, so a
// forged trailer naming another family cannot pick the reviewers.
// "Author-Model: human" in a PR body changes nothing. Only the trusted
// declaration can say `human`. An `unknown` author is never assumed
// independent.
//
// Policy (family_policy / --family-policy / BPR_FAMILY_POLICY):
//
//   off      nothing is checked or reported
//   warn     (default) every model runs; a reviewer of the author's family, or
//            one whose independence cannot be shown, is reported
//   require  a chain entry that is not shown independent is skipped in favour
//            of the next entry that is; a chain with none fails the lens closed
//            (same_family or family_unverified)
//
// Coverage. A run should have completed reviews from at least MIN_FAMILIES
// distinct families independent of the author; with fewer, the report says
// **Coverage gap** under warn and require alike. The gap is reported, never
// enforced: require is enforced per lens, and a run that reviews every lens
// with one family (a single default model, or dispatch.mjs's one chain) would
// otherwise never pass. Only a lane's final successful attempt counts (the
// model that produced the posted review); a lane that completed with an
// evidence gap still counts.
//
// The same functions are used by the local runners (run-local.mjs,
// dispatch.mjs), the CI lens job (ci-chain.mjs resolve, parse-and-post.cjs)
// and the gate (gate.cjs). Second-model verification (#220) and claim
// verification (#237) pick a verifier with applyFamilyPolicy over
// addFamilies(author, [firstReviewerModel]): independent of both.

const UNKNOWN = "unknown";
const FAMILIES = Object.freeze([
  "amazon", "anthropic", "cohere", "deepseek", "google", "meta", "microsoft", "minimax",
  "mistral", "moonshot", "openai", "qwen", "xai", "zhipu",
]);
const POLICIES = Object.freeze(["off", "warn", "require"]);
const DEFAULT_POLICY = "warn";
const MIN_FAMILIES = 2;
const STATUSES = Object.freeze(["independent", "same_family", "unverified"]);
// declared: the trusted declaration names families (or names human, and the
// PR's provenance adds some). human: declared human, nothing detected.
// unknown: not declared; may still carry families detected in the PR text.
const AUTHOR_STATUSES = Object.freeze(["declared", "human", "unknown"]);

/** Why a lens failed closed under `require`. Fixed sentences, safe to post. */
const INDEPENDENCE_CLASSES = Object.freeze({
  same_family: "Every model in the lens's chain is the author's model family (or unverified), and family_policy is require.",
  family_unverified: "No model in the lens's chain can be shown independent of the author (an unknown author or reviewer family), and family_policy is require.",
});

// Provider prefix -> family. Hosts that serve several lineages are left out.
const PREFIXES = Object.freeze({
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  "z-ai": "zhipu", zhipuai: "zhipu", thudm: "zhipu",
  deepseek: "deepseek",
  "meta-llama": "meta", meta: "meta",
  mistralai: "mistral", mistral: "mistral",
  qwen: "qwen", alibaba: "qwen",
  "x-ai": "xai", xai: "xai",
  moonshotai: "moonshot",
  minimax: "minimax",
  cohere: "cohere",
  amazon: "amazon",
  microsoft: "microsoft",
});

// A bare model name -> family. Anchored at the start of the name.
const BARE = [
  [/^(?:[a-z]{2,4}\.)?anthropic\.claude-/, "anthropic"],  // Bedrock: us.anthropic.claude-...
  [/^claude-/, "anthropic"],
  [/^(?:gpt-|chatgpt-|codex-|o[1-9](?:-|$))/, "openai"],
  [/^(?:gemini-|gemma-)/, "google"],
  [/^glm-/, "zhipu"],
  [/^deepseek-/, "deepseek"],
  [/^llama-/, "meta"],
  [/^(?:mistral|mixtral|codestral|devstral|magistral)-/, "mistral"],
  [/^qwen/, "qwen"],
  [/^grok-/, "xai"],
  [/^kimi-/, "moonshot"],
  [/^minimax-/, "minimax"],
];

// The chain's slug allowlist (lens-chain.mjs), lower-cased.
const SLUG = /^[a-z0-9][a-z0-9._:/@+~-]{0,199}$/;
// Harnesses whose default model has a fixed family when no model id is given.
const HARNESS_FAMILY = Object.freeze({ codex: "openai" });

const uniqSorted = (xs) => [...new Set(xs)].sort((a, b) => (a === UNKNOWN) - (b === UNKNOWN) || (a < b ? -1 : a > b ? 1 : 0));

/**
 * The family of a model id, or "unknown".
 * @param {string|null|undefined} id
 * @param {{reviewer?: string}} [o]  the reviewer harness, for an id-less default model
 */
function familyOf(id, { reviewer } = {}) {
  if (typeof id !== "string" || !id.trim()) return HARNESS_FAMILY[reviewer] || UNKNOWN;
  let s = id.trim().toLowerCase();
  if (!SLUG.test(s) || s.includes("..")) return UNKNOWN;
  s = s.replace(/[:@][^/]*$/, "");                 // :free, :thinking, :0, @2025...
  if (s.startsWith("openrouter/")) s = s.slice("openrouter/".length);
  if (s.includes("/")) {
    const parts = s.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return UNKNOWN;
    return Object.hasOwn(PREFIXES, parts[0]) ? PREFIXES[parts[0]] : UNKNOWN;
  }
  for (const [re, family] of BARE) if (re.test(s)) return family;
  return UNKNOWN;
}

/** off | warn | require; empty is the default (warn). Anything else throws, naming `where`. */
function parsePolicy(raw, where = "family_policy") {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return DEFAULT_POLICY;
  if (!POLICIES.includes(s)) throw new Error(`${where} must be off, warn or require, got ${JSON.stringify(String(raw))}`);
  return s;
}

/**
 * A TRUSTED author declaration: `human`, or a comma list of model ids or
 * family names. Comes from the workflow input, a CLI flag, an env var or the
 * user's config, never from the PR.
 * @returns {{declared: boolean, human: boolean, families: string[]}}
 */
function parseAuthorDeclaration(raw, where = "author_model") {
  const s = String(raw ?? "").trim();
  if (!s) return { declared: false, human: false, families: [] };
  const items = s.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  let human = false;
  const families = [];
  for (const item of items) {
    if (item === "human") { human = true; continue; }
    if (FAMILIES.includes(item)) { families.push(item); continue; }
    if (!SLUG.test(item) || item.includes("..")) throw new Error(`${where}: ${JSON.stringify(item)} is not a model id, a family or human`);
    families.push(familyOf(item));
  }
  if (human && families.length) throw new Error(`${where}: human must stand alone; list the models instead when a model co-wrote the change`);
  return { declared: true, human, families: uniqSorted(families) };
}

// Free-text names -> family, for untrusted provenance text. Only ever adds.
const WORDS = [
  [/\b(?:claude|anthropic)\b/i, "anthropic"],
  [/\b(?:gpt-?\d|chatgpt|openai|codex)/i, "openai"],
  [/\bgemini\b|\bgemma[- ]?\d/i, "google"],
  [/\b(?:glm-?\d|zhipu|z\.ai)/i, "zhipu"],
  [/\bdeepseek/i, "deepseek"],
  [/\bllama/i, "meta"],
  [/\b(?:mistral|mixtral|codestral|devstral|magistral)\b/i, "mistral"],
  [/\bqwen/i, "qwen"],
  [/\b(?:grok|x\.ai)\b/i, "xai"],
  [/\b(?:kimi|moonshot)\b/i, "moonshot"],
  [/\bminimax\b/i, "minimax"],
  // Tools that can run any family: an AI author of unknown family. Names
  // that are also common first names (Devin) are left out.
  [/\b(?:copilot|cursor ?agent|windsurf|aider)\b/i, UNKNOWN],
];
// Hard caps on the untrusted text, all linear work (review of #259, CWE-1333).
// The PR author controls every byte, so no regex here may backtrack over it:
// model ids are found by splitting on every character that cannot appear in
// one (NOT_SLUG_CHAR), never by a greedy pattern, and punctuation is trimmed
// by character loops.
//
// Every cap that drops text the scan would read is reported as a cut (review
// of #262): unread text could only have added families, so the callers apply
// one rule to every cut — require fails closed, warn warns. A long line that
// nothing scans (prose outside a provenance section) loses nothing, so it is
// not a cut; "Generated with Claude Code" is matched on the whole line.
const MAX_TEXT = 4 * 1024 * 1024;      // all of it
const MAX_MESSAGE = 64 * 1024;          // one commit message or the PR body (head + tail kept)
const MAX_LINE = 4 * 1024;              // one scanned line: a trailer or field is short
const MAX_SECTION = 16 * 1024;          // one provenance section
const MAX_TOKEN = 200;                  // a model id (SLUG's own bound)

/** Keep the head and the tail: a trailer sits at the end of a commit message. */
function capText(s, n) {
  const t = String(s ?? "");
  return t.length <= n ? t : `${t.slice(0, n / 2)}\n${t.slice(-n / 2)}`;
}

/**
 * The PR body and commit messages, each capped to MAX_MESSAGE (head + tail),
 * joined. `cuts` names every message whose middle was dropped.
 * @param {string[]} messages
 * @returns {{text: string, cuts: string[]}}
 */
function capMessages(messages) {
  const cuts = [];
  const parts = (messages || []).map((m, i) => {
    const t = String(m ?? "");
    if (t.length > MAX_MESSAGE) cuts.push(`message ${i + 1} of the PR's provenance text is ${Math.ceil(t.length / 1024)} KiB, over the 64 KiB per-message cap, so its middle was not read`);
    return capText(t, MAX_MESSAGE);
  });
  return { text: parts.join("\n\n"), cuts };
}

/** Why the total cap would drop part of `text`, or null when it all fits. */
function textCut(text) {
  return text && text.length > MAX_TEXT
    ? `the PR's provenance text is ${Math.ceil(text.length / 1024)} KiB, over the 4 MiB scan cap, so the end of it (later commits' trailers) was not read`
    : null;
}

// Characters that can appear in a model id. Anything else separates tokens,
// so a comma list, `key=value`, a Markdown link or a table cell splits into
// its ids. One linear split, no backtracking.
const NOT_SLUG_CHAR = /[^A-Za-z0-9._:\/@+~-]+/;
const MAX_TOKEN_SCAN = 1024;            // a URL may carry an id deep in its path
const MAX_SEGMENTS = 32;
const isAlnum = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

/** `s` without leading / trailing characters that are not letters or digits: plain loops, no regex. */
function trimPunct(s, { lead = false, trail = false } = {}) {
  let i = 0, j = s.length;
  if (lead) while (i < j && !isAlnum(s.charCodeAt(i))) i++;
  if (trail) while (j > i && !isAlnum(s.charCodeAt(j - 1))) j--;
  return s.slice(i, j);
}

/** Families of the `prefix/name` pairs in one token: `openrouter.ai/qwen/x`, `model:z-ai/x`, `~x-ai/x`. */
function familiesInToken(token, out) {
  if (!token.includes("/") || token.length > MAX_TOKEN_SCAN) return;
  const segs = token.split("/").slice(0, MAX_SEGMENTS);
  for (let i = 0; i + 1 < segs.length; i++) {
    // `model:z-ai` -> `z-ai`; leading `~`, `-`, `...` on the prefix and
    // trailing `.`, `:`, `_` on the name are punctuation around the id.
    const prefix = trimPunct(segs[i].slice(segs[i].lastIndexOf(":") + 1), { lead: true });
    const name = trimPunct(segs[i + 1], { trail: true });
    if (!prefix || !name || prefix.length > MAX_TOKEN || name.length > MAX_TOKEN) continue;
    const f = familyOf(`${prefix}/${name}`);
    if (f !== UNKNOWN) out.push(f);
  }
}

/** Families named in one scanned stretch of text (already within MAX_SECTION). */
function familiesInText(text) {
  const out = [];
  for (const [re, family] of WORDS) if (re.test(text)) out.push(family);
  for (const token of text.split(NOT_SLUG_CHAR)) familiesInToken(token, out);
  return out;
}

const TRAILER = /^[ \t>]*co-authored-by:[ \t]*(.+)$/i;
const AUTHOR_FIELD = /^[ \t>*_-]{0,8}author[- ]model(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(.+)$/i;
const LABEL = /^\s*(?:[-*]\s*)?(?:\*\*|__)?(?:ai[ -]?)?provenance(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/i;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const PROVENANCE_HEADING = /^[^A-Za-z0-9]*(?:ai[ -]?)?provenance\b/i;
const GENERATED = /generated (?:with|by) \[?claude code\b/i;

function authorFieldFamilies(value, out) {
  for (const item of value.split(",").slice(0, 20).map((x) => x.trim().replace(/[`*_]/g, "")).filter(Boolean)) {
    const lower = item.toLowerCase();
    if (["human", "none", "n/a", "na", "-"].includes(lower)) continue;
    if (FAMILIES.includes(lower)) { out.push(lower); continue; }
    const id = familyOf(item);
    // A display name ("Claude Opus 5.5") by its words; nothing recognisable is unknown.
    const named = id === UNKNOWN ? familiesInText(item).filter((f) => f !== UNKNOWN) : [id];
    out.push(...(named.length ? named : [UNKNOWN]));
  }
}

/**
 * Scan UNTRUSTED text for the author's families: Co-Authored-By trailers, an
 * `Author-Model:` field, "Generated with Claude Code", and the AI-provenance
 * sections (a `## AI provenance` / `## Provenance` heading up to the next
 * heading of its level or higher, or a `Provenance:` label line). Additive
 * only: `human` is ignored. `cuts` names every cap that dropped scanned text.
 * @returns {{families: string[], cuts: string[]}}  families sorted, `unknown` last
 */
function scanProvenance(text) {
  if (typeof text !== "string" || !text) return { families: [], cuts: [] };
  const out = [];
  const cuts = new Set();
  const total = textCut(text);
  if (total) cuts.add(total);
  const raw = (text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text).split(/\r?\n/);
  const lineCut = (kind) => cuts.add(`a ${kind} line of the PR's provenance text is over the 4 KiB line cap, so its end was not read`);
  let section = null; // { level, parts, size }
  const endSection = () => {
    if (section) out.push(...familiesInText(section.parts.join("\n")));
    section = null;
  };
  for (const full of raw) {
    const line = full.length > MAX_LINE ? full.slice(0, MAX_LINE) : full;
    const long = full.length > MAX_LINE;
    if (GENERATED.test(full)) out.push("anthropic");
    const h = line.match(HEADING);
    if (section && h && h[1].length <= section.level) endSection();
    if (section) {
      if (long) lineCut("provenance-section");
      if (section.size + line.length + 1 > MAX_SECTION) {
        cuts.add("a provenance section of the PR's text is over the 16 KiB section cap, so its end was not read");
      } else { section.parts.push(line); section.size += line.length + 1; }
    } else if (h && PROVENANCE_HEADING.test(h[2])) {
      if (long) lineCut("provenance heading");
      section = { level: h[1].length, parts: [h[2]], size: h[2].length };
      continue;
    }
    const t = line.match(TRAILER);
    if (t) { if (long) lineCut("Co-Authored-By"); for (const [re, family] of WORDS) if (re.test(t[1])) out.push(family); }
    const f = line.match(AUTHOR_FIELD);
    if (f) { if (long) lineCut("Author-Model"); authorFieldFamilies(f[1], out); }
    if (!section) {
      const l = line.match(LABEL);
      if (l) { if (long) lineCut("Provenance label"); out.push(...familiesInText(l[1])); }
    }
  }
  endSection();
  return { families: uniqSorted(out), cuts: [...cuts] };
}

/** The families of scanProvenance, without the cuts. */
function detectAuthorFamilies(text) {
  return scanProvenance(text).families;
}

/**
 * Who wrote the change.
 * @param {{declared?: string, untrustedText?: string}} o
 * The status comes from the trusted declaration alone; detected families only
 * widen `families`.
 * @returns {{status: "declared"|"human"|"unknown", families: string[], human: boolean,
 *            declared: string[], detected: string[], cuts: string[]}}
 */
function resolveAuthor({ declared = "", untrustedText = "" } = {}) {
  const d = typeof declared === "object" && declared ? declared : parseAuthorDeclaration(declared);
  const { families: detected, cuts } = scanProvenance(untrustedText);
  const families = uniqSorted([...d.families, ...detected]);
  const status = d.families.length || (d.human && families.length) ? "declared" : d.human ? "human" : "unknown";
  // `cuts`: text the scan dropped (review of #262); the caller fails closed under require.
  return { status, families, human: status === "human", declared: [...d.families], detected, cuts };
}

/**
 * The author with more families treated as its own: for a verifier (#220,
 * #237) that must be independent of the author AND of the first reviewer.
 * Only ever widens. An unknown author stays unknown; a human one becomes a
 * declared set. The input is not changed.
 */
function addFamilies(author, models) {
  const a = author || resolveAuthor({});
  const added = (models || []).map((m) => familyOf(m));
  const families = uniqSorted([...a.families, ...added]);
  const status = a.status === "unknown" ? "unknown" : a.status === "human" ? (families.length ? "declared" : "human") : a.status;
  return { ...a, families, status, human: status === "human" };
}

/** An author as passed between CI steps: JSON of {status, families}. Anything malformed is the unknown author. */
function authorFromJson(raw) {
  try {
    const v = JSON.parse(String(raw ?? ""));
    if (!v || !AUTHOR_STATUSES.includes(v.status) || !Array.isArray(v.families)) throw new Error("shape");
    if (!v.families.every((f) => f === UNKNOWN || FAMILIES.includes(f))) throw new Error("family");
    const families = uniqSorted(v.families);
    if (v.status === "declared" && !families.length) throw new Error("status");
    if (v.status === "human" && families.length) throw new Error("status");
    return { status: v.status, families, human: v.status === "human", declared: [], detected: [] };
  } catch {
    return resolveAuthor({});
  }
}
const authorToJson = (a) => JSON.stringify({ status: a.status, families: a.families });

/** One line naming the author, for a report. */
function describeAuthor(a) {
  if (!a || a.status === "unknown") {
    return "unknown (undeclared; not assumed independent)" +
      (a?.families?.length ? `; the PR's provenance names ${a.families.join(", ")}, which counts only against reviewers of that family` : "");
  }
  if (a.status === "human") return "human (declared)";
  return `${a.families.join(", ")} (declared, with any family the PR's provenance adds)`;
}

const label = (model, reviewer) => (model ? model : `the ${reviewer || "reviewer"}'s default model`);

/**
 * One reviewer model against the author.
 * @returns {{model, family, status: "independent"|"same_family"|"unverified", reason: string}}
 */
function independenceOf(model, author, { reviewer } = {}) {
  const family = familyOf(model, { reviewer });
  const who = label(model, reviewer);
  const a = author || resolveAuthor({});
  if (family === UNKNOWN) return { model: model ?? null, family, status: "unverified", reason: `${who} has no known model family` };
  if (a.families.includes(family)) return { model: model ?? null, family, status: "same_family", reason: `${who} is the same family as the author (${family})` };
  if (a.status === "unknown") return { model: model ?? null, family, status: "unverified", reason: `the author is unknown (undeclared), so ${who} is not assumed independent` };
  if (a.families.includes(UNKNOWN)) return { model: model ?? null, family, status: "unverified", reason: `the author includes a model of unknown family, so ${who} cannot be shown independent` };
  return { model: model ?? null, family, status: "independent", reason: `${who} (${family}) is independent of the author` };
}

/**
 * A lens's fallback chain under the policy.
 * @param {Array<string|null>} chain  models in order (null: the reviewer's default)
 * @returns {{policy, entries, run: Array<string|null>, skipped: object[], warnings: string[],
 *            blocked: null | {class: "same_family"|"family_unverified", reason: string}}}
 */
function applyFamilyPolicy(chain, author, { policy, reviewer } = {}) {
  const p = parsePolicy(policy);
  const entries = (chain || []).map((m) => independenceOf(m, author, { reviewer }));
  if (p === "off") return { policy: p, entries, run: [...(chain || [])], skipped: [], warnings: [], blocked: null };
  const bad = entries.filter((e) => e.status !== "independent");
  if (p === "warn") {
    // An undeclared author makes every entry unverified: one line, not one per model.
    const warnings = (author || resolveAuthor({})).status === "unknown" && bad.length
      ? ["the author is unknown (undeclared), so no reviewer is assumed independent; declare it with author_model / --author-model"]
      : bad.map((e) => e.reason);
    return { policy: p, entries, run: [...(chain || [])], skipped: [], warnings, blocked: null };
  }
  const run = entries.filter((e) => e.status === "independent").map((e) => e.model);
  const skipped = bad.map((e) => ({ ...e, reason: `${e.reason}: skipped (family_policy require)` }));
  let blocked = null;
  if (!run.length) {
    const list = entries.map((e) => label(e.model, reviewer)).join(", ") || "empty";
    const a = author || resolveAuthor({});
    if (entries.some((e) => e.status === "same_family")) {
      blocked = { class: "same_family", reason: `every model in the chain (${list}) is the author's family (${a.families.join(", ")}) or unverified; family_policy require needs one from another family` };
    } else if (a.status === "unknown") {
      blocked = { class: "family_unverified", reason: `the author is unknown (undeclared), so no model in the chain (${list}) can be shown independent; declare the author (author_model / --author-model) or set family_policy to warn` };
    } else {
      blocked = { class: "family_unverified", reason: `no model in the chain (${list}) has a known family independent of the author (${describeAuthor(a)})` };
    }
  }
  return { policy: p, entries, run, skipped, warnings: skipped.map((s) => s.reason), blocked };
}

/**
 * Distinct families across the lanes. Only completed lanes count, by the
 * model of their final successful attempt.
 * @param {Array<{lens: string, model?: string|null, completed: boolean, reviewer?: string}>} lanes
 */
function coverage(lanes, author) {
  const rows = (lanes || []).map((l) => ({ lens: String(l.lens ?? ""), model: l.model ?? null, completed: Boolean(l.completed),
    ...independenceOf(l.model ?? null, author, { reviewer: l.reviewer }) }));
  const done = rows.filter((r) => r.completed);
  const independent = uniqSorted(done.filter((r) => r.status === "independent").map((r) => r.family));
  return {
    lanes: rows,
    reviewers: uniqSorted(done.map((r) => r.family)),
    independent,
    sameFamily: done.filter((r) => r.status === "same_family").map((r) => r.lens),
    unverified: done.filter((r) => r.status === "unverified").map((r) => r.lens),
    required: MIN_FAMILIES,
    gap: independent.length < MIN_FAMILIES,
  };
}

/** `<!-- bpr-models:v1 author=… reviewers=… -->`: every token from the fixed vocabulary. */
function modelsMarker(author, cov) {
  const a = !author || author.status === "unknown" ? UNKNOWN : author.status === "human" ? "human" : author.families.join(",");
  return `<!-- bpr-models:v1 author=${a} reviewers=${(cov?.reviewers || []).join(",")} -->`;
}

const MARKER_SLUG = /^[A-Za-z0-9][A-Za-z0-9._:/@+~-]{0,199}$/;
const safeModel = (m) => typeof m === "string" && MARKER_SLUG.test(m) && !m.includes("--") && !m.endsWith("-");

/**
 * The marker a lens review carries: which model produced it. Null for a model
 * that cannot sit inside an HTML comment.
 */
function reviewMarker({ model, status, completed }) {
  if (!safeModel(model) || !STATUSES.includes(status)) return null;
  return `<!-- bpr-model:v1 model=${model} family=${familyOf(model)} independence=${status} complete=${completed ? "true" : "false"} -->`;
}

/** Read a lens review's marker. The family is recomputed from the model id, never trusted from the text. */
function parseReviewMarker(body) {
  const m = String(body ?? "").match(/^<!-- bpr-model:v1 model=(\S+) family=\S+ independence=(\S+) complete=(true|false) -->$/m);
  if (!m || !safeModel(m[1]) || !STATUSES.includes(m[2])) return null;
  return { model: m[1], family: familyOf(m[1]), status: m[2], completed: m[3] === "true" };
}

const cell = (v) => String(v ?? "").replace(/[\r\n]+/g, " ").replace(/[|<>`\\]/g, (c) => `&#${c.charCodeAt(0)};`).slice(0, 300);
const STATUS_TEXT = Object.freeze({ independent: "independent", same_family: "same family as the author", unverified: "unverified" });

/** The report section: policy, author, each lane, the coverage line and the marker. Empty under `off`. */
function renderIndependence({ policy, author, coverage: cov, blocked = [] }) {
  if (parsePolicy(policy) === "off") return [];
  const lines = ["## Model independence", "", `Policy: \`${parsePolicy(policy)}\``, `Author: ${describeAuthor(author)}`, ""];
  const rows = cov?.lanes || [];
  if (rows.length || blocked.length) {
    lines.push("| Lens | Model | Family | Independence |", "| --- | --- | --- | --- |");
    for (const r of rows) {
      lines.push(`| ${cell(r.lens)} | ${safeModel(r.model) ? cell(r.model) : "unknown"} | ${r.family} | ${STATUS_TEXT[r.status]}${r.completed ? "" : " (did not complete; not counted)"} |`);
    }
    for (const b of blocked) lines.push(`| ${cell(b.lens)} | none run | n/a | failed closed: ${cell(b.class)} |`);
    lines.push("");
  }
  const n = cov?.independent?.length || 0;
  const fams = n ? ` (${cov.independent.join(", ")})` : "";
  if (cov?.gap) {
    lines.push(`**Coverage gap**: ${n} independent reviewer famil${n === 1 ? "y" : "ies"}${fams}; at least ${MIN_FAMILIES} are needed (reported, not enforced). ` +
      "Another version of the same family does not count, and an unknown author or reviewer family is never assumed independent.", "");
  } else {
    lines.push(`Coverage: ${n} independent reviewer families${fams}.`, "");
  }
  lines.push(modelsMarker(author, cov));
  return lines;
}

/**
 * The local runners' settings (run-local.mjs, dispatch.mjs): a flag, else the
 * environment (BPR_FAMILY_POLICY, BPR_AUTHOR_MODEL), else the USER config
 * (`familyPolicy`, `authorModel` in $XDG_CONFIG_HOME/blind-peer-review/
 * config.json), else the default. Never the repo under review's own config:
 * that is the change's author's file. Throws on an invalid value.
 */
function localFamilySettings({ policyFlag = null, authorFlag = null, env = {}, userConfig = null } = {}) {
  const pick = (flag, flagName, envName, key) => {
    if (flag != null) return { value: flag, source: flagName };
    if (env[envName] != null && env[envName] !== "") return { value: env[envName], source: envName };
    if (userConfig && userConfig[key] != null) {
      if (typeof userConfig[key] !== "string") throw new Error(`user config: ${key} must be a string`);
      return { value: userConfig[key], source: "user config" };
    }
    return { value: "", source: "default" };
  };
  const p = pick(policyFlag, "--family-policy", "BPR_FAMILY_POLICY", "familyPolicy");
  const a = pick(authorFlag, "--author-model", "BPR_AUTHOR_MODEL", "authorModel");
  return {
    policy: parsePolicy(p.value, p.source === "default" ? "family_policy" : p.source),
    declared: parseAuthorDeclaration(a.value, a.source === "default" ? "author_model" : a.source),
    sources: { policy: p.source, author: a.source },
  };
}

/** The commit messages on base..HEAD, capped: {text, cuts} (capMessages). Untrusted, additive only. Null when git cannot read them. */
function commitMessages(repo, base) {
  if (!base || typeof base !== "string" || base.startsWith("-")) return null;
  try {
    // NUL-separated, so each message is capped on its own (head + tail: the trailers).
    const out = require("node:child_process").execFileSync("git", ["-C", repo, "log", "--format=%B%x00", `${base}..HEAD`, "--"], {
      encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 30_000, stdio: ["ignore", "pipe", "ignore"],
    });
    return capMessages(out.split("\0").filter((m, i, all) => i < all.length - 1 || m.trim()));
  } catch { return null; }
}

/**
 * The gate's view (#218): each expected lens's latest review, by the model its
 * marker names. A lens with no review did not complete; a review with no
 * marker (an older action, another workflow) completed on an unknown model.
 * Null under `off`.
 * @param {{policy: string, author: string, expected: string[], reviews: Map<string, {body?: string}>}} o
 */
function gateIndependence({ policy, author, expected, reviews }) {
  const p = parsePolicy(policy, "family_policy");
  if (p === "off") return null;
  const a = authorFromJson(author);
  const lanes = (expected || []).map((lens) => {
    const r = reviews.get(lens);
    if (!r) return { lens, model: null, completed: false };
    const m = parseReviewMarker(r.body);
    return { lens, model: m ? m.model : null, completed: m ? m.completed : true };
  });
  return { policy: p, author: a, coverage: coverage(lanes, a) };
}

/** Under require, the completed lanes that are not shown independent: the gate's backstop. */
function notIndependent(ind) {
  if (!ind || ind.policy !== "require") return [];
  return ind.coverage.lanes.filter((l) => l.completed && l.status !== "independent");
}

/** One sentence for a gap, for a log line or a failure. */
function gapMessage(ind) {
  const c = ind.coverage;
  return `model-family coverage gap: ${c.independent.length} independent reviewer famil${c.independent.length === 1 ? "y" : "ies"}` +
    `${c.independent.length ? ` (${c.independent.join(", ")})` : ""}, at least ${c.required} required; author ${describeAuthor(ind.author)}`;
}

/**
 * CI step (actions/github-script): resolve the author's families once per
 * job. Reads the TRUSTED inputs FAMILY_POLICY and AUTHOR_MODEL, then the PR
 * body and commit messages (untrusted, additive only). Outputs `policy` and
 * `author` (JSON from the fixed vocabulary only).
 */
async function run({ core, github, context, env }) {
  let policy, declared;
  try {
    policy = parsePolicy(env.FAMILY_POLICY, "family_policy");
    declared = parseAuthorDeclaration(env.AUTHOR_MODEL, "author_model");
  } catch (e) { core.setFailed(e.message); return null; }
  core.setOutput("policy", policy);
  if (policy === "off") { core.setOutput("author", authorToJson(resolveAuthor({ declared }))); return null; }
  const prNumber = Number(env.PR_NUMBER);
  let text = "";
  try {
    if (!Number.isInteger(prNumber) || prNumber < 1) throw new Error(`PR_NUMBER must be a positive integer (got ${JSON.stringify(env.PR_NUMBER)})`);
    const { owner, repo } = context.repo;
    const pr = await github.rest.pulls.get({ owner, repo, pull_number: prNumber });
    const commits = await github.paginate(github.rest.pulls.listCommits, { owner, repo, pull_number: prNumber, per_page: 100 });
    const capped = capMessages([pr.data?.body || "", ...commits.map((c) => c?.commit?.message || "")]);
    text = capped.text;
    // Unread PR text could only have added families, so each way of losing
    // some is the same rule: require fails closed, warn says so.
    const lost = [];
    // GitHub lists at most 250 commits. Unread only when the PR has more.
    const total = Number(pr.data?.commits);
    if (Number.isSafeInteger(total) ? total > commits.length : commits.length >= 250) {
      lost.push(`the PR has ${Number.isSafeInteger(total) ? total : "250 or more"} commits but GitHub listed ${commits.length}, so trailers on the rest were not read`);
    }
    lost.push(...capped.cuts, ...scanProvenance(text).cuts);
    for (const msg of lost) {
      if (policy === "require") { core.setFailed(`family_policy require: ${msg}. Split the PR, or set family_policy to warn.`); return null; }
      core.warning(`${msg}.`);
    }
  } catch (e) {
    // The PR text can only add families. Without it the check would be less
    // strict than it should be, so require fails closed; warn says so.
    const msg = `could not read the PR's AI provenance (${e.message})`;
    if (policy === "require") { core.setFailed(`family_policy require: ${msg}`); return null; }
    core.warning(`${msg}; the author is taken from author_model alone.`);
  }
  const author = resolveAuthor({ declared, untrustedText: text });
  core.setOutput("author", authorToJson(author));
  core.info(`Model independence (${policy}): author ${describeAuthor(author)}.`);
  return author;
}

module.exports = {
  FAMILIES, UNKNOWN, POLICIES, DEFAULT_POLICY, MIN_FAMILIES, STATUSES, INDEPENDENCE_CLASSES,
  familyOf, parsePolicy, parseAuthorDeclaration, detectAuthorFamilies, resolveAuthor,
  authorFromJson, authorToJson, describeAuthor, addFamilies,
  independenceOf, applyFamilyPolicy, coverage, modelsMarker, reviewMarker, parseReviewMarker, renderIndependence,
  gateIndependence, gapMessage, notIndependent, localFamilySettings, commitMessages, textCut, scanProvenance, capMessages,
  run,
};
