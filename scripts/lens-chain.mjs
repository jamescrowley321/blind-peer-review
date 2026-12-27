// lens-chain.mjs — a per-lens fallback chain of models with bounded attempts (#212).
//
// A lens used to run on one model. If that model was unavailable, rate-limited,
// returned malformed JSON or cited lines outside the diff, the lens failed and
// there was no next choice. Now each lens names an ordered list of models:
//
//   lens_models:   cold_read = z-ai/glm-5.3, deepseek/deepseek-v4-flash
//   default_model: google/gemini-3.8-flash, deepseek/deepseek-v4-flash
//   presets:       "lens_models": { "cold_read": ["z-ai/glm-5.3", "deepseek/deepseek-v4-flash"] }
//   local:         --model "a/b, c/d"  (or MODEL)
//
// One syntax: comma-separated model slugs, in order, in the text forms; a JSON
// array in a preset. A single slug is a chain of one, so every old config is
// unchanged.
//
// The policy, keyed on the #216 failure classes:
//
//   advance  provider_error, timeout, rate_limit, invalid_output (bad JSON or
//            a schema failure), unknown — another model may well succeed. A
//            finding outside the changed lines is not a failure: it keeps its
//            severity, marked [UNVERIFIED LOCATION] (#201)
//   stop     quota (budget exhausted) and auth (missing or bad key) — every
//            model would fail the same way. The error is fatal for the slot
//            pool, so lenses still queued are cancelled and never spend.
//            An attempt can also stop the chain itself (a config error such as
//            a pi binary that cannot be run), optionally as fatal.
//
// The first valid result is final. A valid MUST FIX is never retried in the
// hope of a PASS. A MUST FIX from an attempt that failed is carried forward,
// wherever it points: a later PASS cannot clear it, and a chain that never
// completes still BLOCKs on it (lensOutcome). Each entry is tried once, in order, and at most
// `maxAttempts` (default 3) attempts run per lens.
//
// The whole chain for one lens runs inside ONE slot-pool task (#217):
//
//   pool.schedule(({ signal }) => runLensChain({ chain, maxAttempts, signal, attempt, onAttempt }))
//
// and the pool's signal is checked between attempts.

import failureTools from "./reviewer-failure.cjs";
const { FAILURE_CLASSES } = failureTools;

export const DEFAULT_MAX_ATTEMPTS = 3;
/** The longest chain a config may name, and the highest attempt limit. */
export const MAX_CHAIN = 5;

export const FATAL_CLASSES = Object.freeze(new Set(["quota", "auth"]));
export const ADVANCE_CLASSES = Object.freeze(new Set(FAILURE_CLASSES.filter((c) => !FATAL_CLASSES.has(c))));

// The ledger's model-id allowlist (attempt-ledger.cjs), so every entry a chain
// accepts can also be recorded. No spaces, commas, quotes or shell syntax.
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._:/@+~-]{0,199}$/;

/**
 * Parse a chain: "a/b, c/d" or ["a/b", "c/d"]. Empty input is an empty chain,
 * so the caller's default applies. Anything malformed throws, naming `where`.
 */
export function parseModelChain(raw, where = "model list") {
  if (raw === undefined || raw === null) return [];
  let items;
  if (Array.isArray(raw)) items = raw;
  else if (typeof raw === "string") {
    if (!raw.trim()) return [];
    items = raw.split(",");
  } else throw new Error(`${where} must be a list of model slugs`);
  const chain = [];
  for (const item of items) {
    if (typeof item !== "string") throw new Error(`${where}: ${JSON.stringify(item)} is not a model slug`);
    const slug = item.trim();
    if (!slug) throw new Error(`${where} has an empty entry: ${JSON.stringify(Array.isArray(raw) ? raw : raw.trim())}`);
    if (!SLUG.test(slug) || slug.includes("..")) throw new Error(`${where}: ${JSON.stringify(slug)} is not a model slug`);
    if (chain.includes(slug)) throw new Error(`${where} names ${slug} more than once`);
    chain.push(slug);
  }
  if (chain.length > MAX_CHAIN) throw new Error(`${where} names ${chain.length} models; a chain has at most ${MAX_CHAIN}`);
  return chain;
}

/** The attempt limit: --max-attempts, else BPR_MAX_ATTEMPTS, else 3. */
export function resolveMaxAttempts({ flag = null, env = {} } = {}) {
  const parse = (value, source) => {
    const s = String(value ?? "").trim();
    const n = /^\d+$/.test(s) ? Number(s) : NaN;
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_CHAIN) {
      throw new Error(`${source} must be an integer from 1 to ${MAX_CHAIN}, got ${JSON.stringify(value)}`);
    }
    return n;
  };
  if (flag != null) return { maxAttempts: parse(flag, "--max-attempts"), source: "--max-attempts" };
  if (env.BPR_MAX_ATTEMPTS != null && env.BPR_MAX_ATTEMPTS !== "") {
    return { maxAttempts: parse(env.BPR_MAX_ATTEMPTS, "BPR_MAX_ATTEMPTS"), source: "BPR_MAX_ATTEMPTS" };
  }
  return { maxAttempts: DEFAULT_MAX_ATTEMPTS, source: "default" };
}

/** Thrown when a chain stops on a failure that is fatal for the whole run. `result` is the lens's outcome. */
export class LensChainError extends Error {
  constructor(result) {
    super(`stopped on ${result.class}: no other model can fix it`);
    this.name = "LensChainError";
    this.failureClass = result.class;
    this.result = result;
    this.fatal = true;
  }
}

/** The slot pool's isFatal: a chain stopped on quota/auth, or an attempt that said so. */
export function isFatalChainError(e) {
  // Every LensChainError is fatal by construction: runLensChain throws one only
  // for a quota/auth class or an attempt that said fatal.
  return e instanceof LensChainError;
}

/**
 * Run one lens's chain.
 *
 * @param {object} o
 * @param {string[]} o.chain           models, in order
 * @param {number}   o.maxAttempts     hard limit on attempts
 * @param {AbortSignal} [o.signal]     the slot's signal: aborted means stop before the next attempt
 * @param {(model: string, n: number) => Promise<
 *          {ok: true, value: unknown, meta?: object} |
 *          {ok: false, class: string, stop?: boolean, fatal?: boolean, value?: unknown, meta?: object}>} o.attempt
 * @param {(a: {attempt: number, requestedModel: string, outcome: string}) => void} [o.onAttempt]
 *        called after every attempt (the attempt ledger's seam, #213); `meta` is spread in
 * @returns {Promise<{ok: true, value, model, attempts} |
 *          {ok: false, class, last, attempts, exhausted?, stopped?, cancelled?}>}
 * @throws {LensChainError} when the chain stops on a fatal failure
 */
export async function runLensChain({ chain, maxAttempts = DEFAULT_MAX_ATTEMPTS, signal, attempt, onAttempt }) {
  const attempts = [];
  // MUST FIX findings from attempts that failed (#239):
  // on every result, so no way out of the chain can drop them.
  const carried = [];
  let last = null;
  const limit = Math.min(chain.length, maxAttempts);
  for (let i = 0; i < limit; i++) {
    if (signal?.aborted) return { ok: false, class: last?.class ?? "unknown", last, attempts, carried, cancelled: true };
    const model = chain[i];
    const r = await attempt(model, i + 1);
    const outcome = r.ok ? "ok" : (FAILURE_CLASSES.includes(r.class) ? r.class : "unknown");
    attempts.push({ model, outcome });
    onAttempt?.({ attempt: i + 1, requestedModel: model, outcome, ...(r.meta || {}) });
    if (r.ok) return { ok: true, value: r.value, model, attempts, carried };
    for (const f of Array.isArray(r.carried) ? r.carried : []) carried.push({ ...f, attempt: i + 1, model });
    last = { ...r, class: outcome, model };
    if (FATAL_CLASSES.has(outcome) || r.fatal) {
      throw new LensChainError({ ok: false, class: outcome, last, attempts, carried, stopped: true });
    }
    if (r.stop) return { ok: false, class: outcome, last, attempts, carried, stopped: true };
  }
  return { ok: false, class: last?.class ?? "unknown", last, attempts, carried, exhausted: true };
}

const contractFields = (f) => ({ severity: f.severity, location: f.location, detail: f.detail, recommendation: f.recommendation });
const identity = (f) => JSON.stringify([f.severity, f.location, f.detail, f.recommendation]);

/**
 * A chain's result as the lens's state, with carried MUST FIX findings applied.
 *
 * The rule (#239): a later PASS cannot clear a carried MUST FIX. A completed
 * chain's findings are its final review's plus every carried MUST FIX it does
 * not already report; any MUST FIX makes it BLOCK. A chain that ended without
 * a valid review (exhausted, stopped, cancelled or fatal) but carries a MUST
 * FIX is BLOCK too, with `incomplete` set, never PASS or a bare FAILED. Only a
 * chain with nothing carried and no valid review is FAILED.
 *
 * @param {object} r  runLensChain's result (or a LensChainError's `result`)
 * @param {(value: unknown) => object[]} findingsOf  the final value's findings
 * @returns {{state: "PASS"|"BLOCK"|"FAILED", findings: object[], must: number,
 *            carried: object[], incomplete: boolean, own: number}}
 *   `own`: how many leading entries of `findings` are the final review's own;
 *   the rest are carried (second-model verification leaves those alone, #220).
 */
export function lensOutcome(r, findingsOf) {
  const carried = Array.isArray(r?.carried) ? r.carried : [];
  const own = r?.ok ? [...(findingsOf(r.value) || [])] : [];
  const seen = new Set(own.map(identity));
  const extra = [];
  for (const f of carried) {
    const c = contractFields(f);
    if (!seen.has(identity(c))) { seen.add(identity(c)); extra.push(c); }
  }
  const findings = [...own, ...extra];
  const must = findings.filter((f) => f && f.severity === "MUST FIX").length;
  if (r?.ok) return { state: must ? "BLOCK" : "PASS", findings, must, carried, incomplete: false, own: own.length };
  if (must) return { state: "BLOCK", findings, must, carried, incomplete: true, own: 0 };
  return { state: "FAILED", findings: [], must: 0, carried, incomplete: true, own: 0 };
}
