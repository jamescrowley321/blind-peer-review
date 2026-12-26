// review-output.mjs — the one parser for a lens's final output (#230).
//
// Without a provider-side schema, models wrap the review object in different
// ways. Both local runners (run-local.mjs and dispatch.mjs) read it here, so
// they agree on what counts as a review:
//
//   accepted  bare JSON (surrounding whitespace is fine)
//             exactly one fenced block (```json, ```JSON or ```), with or
//             without prose before and after it
//   rejected  two or more fenced blocks — the output is ambiguous about which
//             one is the answer, so none is guessed at
//             prose with no fence, an unclosed fence, or empty output
//
// A fence is a line that starts with ``` (CommonMark allows up to three spaces
// of indent). Inside a JSON string a newline is escaped, so a ``` that appears
// in a finding's text never starts a line and is never taken for a fence.
//
// The extracted value is then validated against the findings contract
// (reviewError, the local mirror of contracts/review.schema.json). Anything
// that fails a step is classified `invalid_output` (#216). The reason (`why`)
// is this module's own text and may name a JSON parse error, which can quote
// model output: callers keep it for --private-diagnostics only.
//
// When the caller passes the diff's changed lines, a finding whose `file:line`
// does not point into the change keeps its severity and is marked
// `[UNVERIFIED LOCATION: outside-changed-lines]`, the rule CI applies (#201,
// #206). A location never makes a review invalid: an out-of-diff MUST FIX
// still BLOCKs, and an out-of-diff NITPICK never fails a lens.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { markUnverifiedLocation } = require("./location-evidence.cjs");

/** The reason a finding outside the changed lines is marked with. */
export const OUTSIDE_CHANGE = "outside-changed-lines";

const OPEN = /^ {0,3}```[ \t]*([A-Za-z0-9_+-]*)[ \t]*$/;
const CLOSE = /^ {0,3}```[ \t]*$/;

/** Validate a parsed review against the findings contract; null when valid. */
export function reviewError(result, expectedLens) {
  const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(result)) return "review must be an object";
  if (Object.keys(result).some((k) => !["lens", "summary", "findings"].includes(k))) return "unexpected review field";
  if (typeof result.lens !== "string" || !result.lens.length) return "lens must be a nonempty string";
  if (expectedLens && result.lens !== expectedLens) return `expected lens ${JSON.stringify(expectedLens)}, got ${JSON.stringify(result.lens)}`;
  if (typeof result.summary !== "string") return "summary must be a string";
  if (!Array.isArray(result.findings)) return "no `findings` array";
  for (const [i, f] of result.findings.entries()) {
    if (!object(f)) return `finding ${i} must be an object`;
    if (Object.keys(f).some((k) => !["severity", "location", "detail", "recommendation"].includes(k))) return `unexpected field in finding ${i}`;
    if (!["MUST FIX", "SHOULD FIX", "NITPICK"].includes(f.severity)) return `invalid severity in finding ${i}`;
    for (const k of ["location", "detail", "recommendation"]) {
      if (typeof f[k] !== "string" || !f[k].length) return `finding ${i} needs a nonempty ${k}`;
    }
  }
  return null;
}

/**
 * The lines a unified diff shows, per path: every new-side line of each hunk
 * (added and context), and for a deleted file its old-side lines. A hunk that
 * only deletes lines (`+N,0`) shows no new-side line, so it is anchored at the
 * lines that bracket the removal, N and N+1 (line 1 at the top of the file): a
 * finding on the removed code points there. Returns null for a diff with no
 * hunks, which gives nothing to judge a location against.
 *
 * Parsed with hunk state: inside a hunk, its counts say how many old and new
 * lines follow, so a removed line that reads `--- x` or an added line that
 * reads `+++ y` is content, never a file header.
 * @returns {Map<string, Array<[number, number]>> | null}  path -> [start, end] ranges
 */
export function changedLines(diffText) {
  const byPath = new Map();
  let oldPath = null, newPath = null;
  let oldLeft = 0, newLeft = 0;
  // A header path may be quoted by git, or followed by a tab and a timestamp (diff -u).
  const headerPath = (line) => {
    const rest = line.slice(4);
    const quoted = rest.match(/^"(?:[^"\\]|\\.)*"/);
    return quoted ? unquoteGitPath(quoted[0]) : rest.split("\t")[0].trim();
  };
  // The prefix is a/ and b/, or c/ i/ w/ o/ with diff.mnemonicPrefix. With
  // --no-prefix a top-level directory could look like one; rangesFor also
  // strips a finding's prefix, so such a path still matches.
  const add = (path, range) => {
    const key = stripPrefix(path);
    if (!byPath.has(key)) byPath.set(key, []);
    if (range) byPath.get(key).push(range);
  };
  for (const line of String(diffText ?? "").split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = line[0];
      if (c === " ") { oldLeft--; newLeft--; continue; }
      if (c === "-") { oldLeft--; continue; }
      if (c === "+") { newLeft--; continue; }
      if (c === "\\") continue; // "\ No newline at end of file"
      // Anything else ends a malformed or truncated hunk; read it as a header.
      oldLeft = newLeft = 0;
    }
    if (line.startsWith("diff --git ")) { oldPath = newPath = null; continue; }
    if (line.startsWith("--- ")) { oldPath = headerPath(line); continue; }
    if (line.startsWith("+++ ")) { newPath = headerPath(line); continue; }
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (!m) continue;
    oldLeft = Number(m[2] ?? 1);
    newLeft = Number(m[4] ?? 1);
    if (!newPath && !oldPath) continue;
    const deleted = newPath === "/dev/null";
    const path = deleted ? oldPath : newPath;
    const start = Number(deleted ? m[1] : m[3]);
    const count = Number((deleted ? m[2] : m[4]) ?? 1);
    if (count > 0) add(path, [start, start + count - 1]);
    else if (!deleted) add(path, start > 0 ? [start, start + 1] : [1, 1]);
    else add(path, null);
  }
  return byPath.size ? byPath : null;
}

// git's diff prefixes: a/ and b/, or with diff.mnemonicPrefix c/ (commit),
// i/ (index), w/ (worktree), o/ (object), and 1/ 2/ for --no-index.
const PREFIX = /^[abciow12]\//;
const stripPrefix = (p) => p.replace(PREFIX, "");

/**
 * A path as git quotes it ("caf\303\251.js", "sp ace", "q\"x") back to text:
 * C-style escapes and octal bytes, decoded as UTF-8. Anything not wrapped in
 * double quotes is returned unchanged.
 */
export function unquoteGitPath(p) {
  const s = String(p ?? "");
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  const ESC = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  const bytes = [];
  const body = s.slice(1, -1);
  for (let i = 0; i < body.length;) {
    if (body[i] === "\\") {
      const oct = body.slice(i + 1, i + 4);
      if (/^[0-3][0-7]{2}$/.test(oct)) { bytes.push(parseInt(oct, 8)); i += 4; continue; }
      if (Object.hasOwn(ESC, body[i + 1])) { bytes.push(ESC[body[i + 1]]); i += 2; continue; }
    }
    const ch = String.fromCodePoint(body.codePointAt(i));
    bytes.push(...Buffer.from(ch, "utf8"));
    i += ch.length;
  }
  return Buffer.from(bytes).toString("utf8");
}

const slashes = (p) => String(p).replace(/\\/g, "/");
const ABSOLUTE = /^(?:\/|[A-Za-z]:\/)/;

/**
 * The changed-lines ranges for a finding's path, however the model spelled
 * it: git-quoted, with backslashes, `./`, an a/ or b/ (or mnemonic) prefix,
 * absolute under `root`, or absolute anywhere (matched on a `/` boundary).
 */
function rangesFor(rawPath, changed, root) {
  let p = rawPath.trim();
  if (p.startsWith('"')) p = unquoteGitPath(p);
  // A backslash is a separator only in a location that is not git-quoted:
  // the quoted form has already turned its escapes into text.
  if (!rawPath.trim().startsWith('"')) p = slashes(p);
  if (root) {
    const r = slashes(root).replace(/\/+$/, "");
    const caseless = /^[A-Za-z]:\//.test(r);
    const head = p.slice(0, r.length + 1);
    if (caseless ? head.toLowerCase() === `${r}/`.toLowerCase() : head === `${r}/`) p = p.slice(r.length + 1);
  }
  while (p.startsWith("./")) p = p.slice(2);
  for (const key of [p, stripPrefix(p)]) if (changed.has(key)) return changed.get(key);
  if (ABSOLUTE.test(p)) {
    let best = null;
    for (const key of changed.keys()) if (p.endsWith(`/${key}`) && (!best || key.length > best.length)) best = key;
    if (best) return changed.get(best);
  }
  return null;
}

/**
 * Findings whose `path:line` (or `path:start-end`, either with a trailing
 * `:col`) is not in the change. The path is normalised first (rangesFor). A
 * location that is not of that form (the PR body, a bare path) is not judged.
 * @param {{root?: string}} [opts]  the repo root, for absolute locations
 * @returns {Array<{index: number, location: string}>}
 */
export function findingsOutsideDiff(findings, changed, { root } = {}) {
  if (!changed) return [];
  const out = [];
  for (const [index, f] of (findings || []).entries()) {
    const m = String(f?.location ?? "").trim().match(/^(.+?):(\d+)(?:-(\d+))?(?::\d+)?$/);
    if (!m) continue;
    const [lo, hi] = [Number(m[2]), Number(m[3] ?? m[2])];
    const ranges = rangesFor(m[1], changed, root);
    const inside = ranges && ranges.some(([a, b]) => lo <= b && hi >= a);
    if (!inside) out.push({ index, location: f.location });
  }
  return out;
}

/**
 * `findings` with each one outside the change marked
 * `[UNVERIFIED LOCATION: outside-changed-lines]`, severity unchanged (#201).
 * @returns {{findings: object[], outside: Array<{index: number, location: string}>}}
 */
export function markOutsideDiff(findings, changed, opts = {}) {
  const outside = findingsOutsideDiff(findings, changed, opts);
  const out = new Set(outside.map((x) => x.index));
  return { findings: (findings || []).map((f, i) => (out.has(i) ? markUnverifiedLocation(f, OUTSIDE_CHANGE) : f)), outside };
}

/**
 * The well-formed MUST FIX findings of a review that failed validation. A
 * failed attempt carries these forward so that no later attempt can drop them:
 * see lens-chain.mjs, "carried MUST FIX". One outside the change is carried
 * too, marked as an unverified location, like any other (#201). Only the four
 * contract fields are kept.
 * @returns {Array<{severity: "MUST FIX", location: string, detail: string, recommendation: string}>}
 */
export function carriedMustFix(parsed, changed, opts = {}) {
  const findings = parsed && typeof parsed === "object" && Array.isArray(parsed.findings) ? parsed.findings : [];
  const wellFormed = findings.filter((f) => f && typeof f === "object" && f.severity === "MUST FIX" &&
    ["location", "detail", "recommendation"].every((k) => typeof f[k] === "string" && f[k].trim()))
    .map((f) => ({ severity: f.severity, location: f.location, detail: f.detail, recommendation: f.recommendation }));
  return markOutsideDiff(wellFormed, changed, opts).findings;
}

/** Every fenced block in `text`: { tag, body }, or { unclosed: true } for a fence that never closes. */
function fencedBlocks(text) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(OPEN);
    if (!open) continue;
    let j = i + 1;
    while (j < lines.length && !CLOSE.test(lines[j])) j++;
    if (j >= lines.length) { blocks.push({ unclosed: true }); break; }
    blocks.push({ tag: open[1], body: lines.slice(i + 1, j).join("\n") });
    i = j;
  }
  return blocks;
}

/**
 * Find the JSON value in a lens's output.
 * @returns {{ok: true, json: unknown} | {ok: false, why: string}}
 */
export function extractReviewJson(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return { ok: false, why: "output is empty" };
  try { return { ok: true, json: JSON.parse(trimmed) }; } catch { /* not bare JSON */ }
  const blocks = fencedBlocks(trimmed);
  if (blocks.some((b) => b.unclosed)) return { ok: false, why: "output has an unclosed fenced block" };
  if (blocks.length === 0) return { ok: false, why: "output is not JSON and has no fenced JSON block" };
  if (blocks.length > 1) return { ok: false, why: `output has ${blocks.length} fenced blocks; exactly one JSON block is required` };
  const [block] = blocks;
  if (block.tag && block.tag.toLowerCase() !== "json") return { ok: false, why: `the fenced block is tagged ${JSON.stringify(block.tag)}, not json` };
  try { return { ok: true, json: JSON.parse(block.body) }; }
  catch (e) { return { ok: false, why: `the fenced block is not JSON (${e.message})` }; }
}

/**
 * Extract and validate one lens's review.
 * @param {string} text  the reviewer's final output
 * @param {{lens?: string, changed?: Map|null, root?: string}} [opts]  the lens
 *   name the review must declare; the diff's changedLines(), to mark findings
 *   outside it; the repo root, to read absolute locations against
 * @returns {{ok: true, review: object, outside: Array<{index: number, location: string}>}
 *         | {ok: false, class: "invalid_output", why: string, parsed: unknown, carried: object[]}}
 *   `parsed` is the JSON value when it parsed but failed validation (for
 *   salvageLeads), else null. `outside` names the findings of a valid review
 *   that point outside the change: they stay in the review, severity kept,
 *   marked `[UNVERIFIED LOCATION: outside-changed-lines]` (#201). `carried`
 *   holds a failed review's well-formed MUST FIX findings, marked the same way.
 */
export function parseReviewOutput(text, { lens, changed = null, root } = {}) {
  const got = extractReviewJson(text);
  if (!got.ok) return { ok: false, class: "invalid_output", why: got.why, parsed: null, carried: [] };
  const why = reviewError(got.json, lens);
  if (why) return { ok: false, class: "invalid_output", why, parsed: got.json, carried: carriedMustFix(got.json, changed, { root }) };
  const { findings, outside } = markOutsideDiff(got.json.findings, changed, { root });
  return { ok: true, review: outside.length ? { ...got.json, findings } : got.json, outside };
}
