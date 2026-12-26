// Reviewer failures are not findings (#216).
//
// A lens that could not produce a review (provider error, timeout, malformed
// output) and a lens that found a real problem used to look the same: "the
// lens didn't pass". This module separates them.
//
//   Tooling       the reviewer failed: auth, quota, rate limit, timeout,
//                 invalid output, provider error, or unknown.
//   Evidence gap  the reviewer ran but says it could not check something
//                 (an UNVERIFIED label on a finding).
//
// Gating stays fail-closed. A failed lens is never a PASS, so the run is
// INCOMPLETE and the gate stays shut until the lens is re-run. But a failure
// alone is never BLOCK and never a MUST FIX finding; anything a failed attempt
// did report is kept only as a non-blocking lead.
//
// Raw provider output never leaves this module: classifyFailure reads the
// error text and returns a fixed class and a fixed sentence. Callers keep the
// raw text for an opt-in terminal diagnostic only.
//
// The classes are the vocabulary a fallback policy (#212) and an attempt ledger
// (#213) will key on, so they are a closed, frozen list. Whether a class is
// worth retrying is that policy's decision, not this module's: provider_error
// covers both a 503 and a model ID the provider rejects.

const FAILURE_CLASSES = Object.freeze(["auth", "quota", "rate_limit", "timeout", "invalid_output", "provider_error", "unknown"]);
const LANES = Object.freeze({ TOOLING: "tooling", EVIDENCE_GAP: "evidence_gap" });

const DESCRIPTIONS = Object.freeze({
  auth: "The provider rejected the reviewer's credentials (missing, invalid or unauthorized key).",
  quota: "The provider account is out of quota, credits or budget.",
  rate_limit: "The provider rate-limited the reviewer.",
  timeout: "The reviewer ran past its time limit and was stopped.",
  invalid_output: "The reviewer's output was not a valid review object.",
  provider_error: "The provider or the reviewer process failed (server, network or launch error, or a crash).",
  unknown: "The reviewer did not return a usable review, and the cause was not classified.",
});

// Order matters: quota before rate_limit (providers send 429 for an exhausted
// quota) and before auth (credits vs credentials); invalid_output last, because
// a provider message can mention JSON.
const PATTERNS = [
  ["quota", /\b402\b|payment required|insufficient[ _-]?(credit|quota|fund|balance)|more credits|out of credits|credits? (exhausted|balance)|exceeded your current quota|quota|billing|budget|spend(ing)? limit/i],
  ["auth", /\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid[ _-]?api[ _-]?key|incorrect api key|no api key|missing api key|api key (is )?(missing|invalid|not set)|authenticat|credential|permission denied/i],
  ["rate_limit", /\b429\b|rate[ _-]?limit|too many requests|throttl/i],
  ["timeout", /ETIMEDOUT|ESOCKETTIMEDOUT|timed? ?out|timeout|deadline exceeded/i],
  ["provider_error", /\b400\b|\b404\b|all providers have been ignored|not a valid model|model (id )?not found|no endpoints found|\b5\d\d\b|internal server error|bad gateway|service unavailable|gateway time|overloaded|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENOENT|EACCES|socket hang up|network|upstream|provider error|spawn/i],
  ["invalid_output", /not (valid )?JSON|unexpected token|unexpected end of JSON|schema|contract object|no parseable JSON|wrote no final message/i],
];

function describeFailure(cls) {
  return DESCRIPTIONS[cls] || DESCRIPTIONS.unknown;
}

// Structured error codes from Node's child_process, checked before any text.
const CODES = Object.freeze({
  ERR_CHILD_PROCESS_STDIO_MAXBUFFER: "invalid_output", // execFile: output over maxBuffer
  ENOBUFS: "invalid_output", // spawnSync: output over maxBuffer
  ETIMEDOUT: "timeout", // spawnSync: its timeout option fired
  ENOENT: "provider_error", EACCES: "provider_error", ENOEXEC: "provider_error", // could not launch
});

/**
 * Classify one failed reviewer attempt.
 *
 * Input (all optional): `kind` an already-known class (wins when valid);
 * `code` the Node error code; `killed` true when this runner killed the child
 * (execFile's own timeout); `timedOut` an explicit timeout flag; `signal` the
 * signal that ended the child; `text` the reviewer's stderr, read and
 * discarded. Pass stderr only, never an error message that embeds the command
 * line: its paths and flags (`--output-schema`) would steer the class.
 *
 * Order: kind, then code, then a kill by our own time limit, then stderr. A
 * death by any other signal (crash, OOM kill, Ctrl-C) is a provider_error, not
 * a timeout.
 *
 * Output: { lane: "tooling", class, summary }. Nothing in it is
 * derived from `text` beyond the choice of class, so it is safe to post.
 */
function classifyFailure({ kind, text, code, killed, timedOut, signal } = {}) {
  let cls = FAILURE_CLASSES.includes(kind) ? kind : null;
  if (!cls && typeof code === "string" && Object.hasOwn(CODES, code)) cls = CODES[code];
  if (!cls && (killed || timedOut)) cls = "timeout";
  if (!cls) {
    const t = String(text ?? "");
    cls = (PATTERNS.find(([, re]) => re.test(t)) || [null])[0];
  }
  if (!cls) cls = signal ? "provider_error" : "unknown";
  return { lane: LANES.TOOLING, class: cls, summary: describeFailure(cls) };
}

/** A row that is not an explicit PASS or BLOCK did not complete. */
function isFailedRow(row) {
  return !row || ["FAILED", "MISSING"].includes(row.state) || !["PASS", "BLOCK"].includes(row.verdict);
}

/**
 * The run's verdict. BLOCK only from a completed lens's MUST FIX; INCOMPLETE
 * when any lens failed and none blocked; PASS only when every lens passed.
 * INCOMPLETE is not a pass: callers exit non-zero / keep the gate failed.
 */
function combinedVerdict(rows) {
  if (!rows || !rows.length) throw new Error("no lenses to adjudicate");
  if (rows.some((r) => !isFailedRow(r) && r.verdict === "BLOCK")) return "BLOCK";
  if (rows.some(isFailedRow)) return "INCOMPLETE";
  return "PASS";
}

const SEVERITIES = ["MUST FIX", "SHOULD FIX", "NITPICK"];
const MAX_LEADS = 50;

/**
 * Well-formed findings from an attempt that failed validation, as leads.
 * Only the four contract fields are kept; anything else in the object is
 * dropped. Leads are display-only and never adjudicated.
 */
function salvageLeads(parsed) {
  const findings = parsed && typeof parsed === "object" && Array.isArray(parsed.findings) ? parsed.findings : [];
  const leads = [];
  for (const f of findings) {
    if (leads.length >= MAX_LEADS) break;
    if (!f || typeof f !== "object" || !SEVERITIES.includes(f.severity)) continue;
    if (!["location", "detail", "recommendation"].every((k) => typeof f[k] === "string" && f[k].trim())) continue;
    leads.push({ severity: f.severity, location: f.location, detail: f.detail, recommendation: f.recommendation });
  }
  return leads;
}

/**
 * The couldn't-check label at the start of a finding's detail, or null:
 * "AC-n [UNVERIFIED]" (Acceptance Criteria), "[UNVERIFIED LOCATION: reason]"
 * (location evidence), or an explicit "[EVIDENCE GAP]".
 */
function evidenceGapOf(finding) {
  const m = String(finding?.detail ?? "").match(/^\s*(?:AC-\d+\s*)?\[((?:UNVERIFIED(?: LOCATION)?|EVIDENCE GAP)(?::\s*[A-Za-z0-9 _-]{1,60})?)\]/);
  return m ? m[1] : null;
}

module.exports = {
  FAILURE_CLASSES, LANES, classifyFailure, describeFailure, isFailedRow, combinedVerdict, salvageLeads, evidenceGapOf,
};
