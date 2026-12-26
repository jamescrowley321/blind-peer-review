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
// that fails either step is classified `invalid_output` (#216). The reason
// (`why`) is this module's own text and may name a JSON parse error, which
// can quote model output: callers keep it for --private-diagnostics only.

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
 * @param {{lens?: string}} [opts]  the lens name the review must declare
 * @returns {{ok: true, review: object}
 *         | {ok: false, class: "invalid_output", why: string, parsed: unknown}}
 *   `parsed` is the JSON value when it parsed but failed validation (for
 *   salvageLeads), else null.
 */
export function parseReviewOutput(text, { lens } = {}) {
  const got = extractReviewJson(text);
  if (!got.ok) return { ok: false, class: "invalid_output", why: got.why, parsed: null };
  const why = reviewError(got.json, lens);
  if (why) return { ok: false, class: "invalid_output", why, parsed: got.json };
  return { ok: true, review: got.json };
}
