// Attempt ledger (#213): one row per model attempt a lens makes.
//
// A lens result used to say nothing about which model actually answered, how
// long it took or what it cost. OpenRouter can route to another endpoint or a
// fallback, and spend was invisible. Each attempt now records:
//
//   requested model   from config (what the runner asked pi for)
//   served model      AssistantMessage.responseModel, else .model (pi sets
//                     responseModel only when the provider's `model` differs
//                     from the requested id)
//   provider / api    AssistantMessage.provider / .api (pi's provider id)
//   endpoint          null: pi does not record OpenRouter's upstream provider
//   elapsed ms        measured by the runner around the call
//   cost (USD)        usage.cost.total: `reported` when pi marks it
//                     usage.cost.totalFromProvider (the billed cost OpenRouter
//                     returned), `estimate` when pi priced it from its
//                     catalogue, `unknown` when absent. Never a made-up 0.
//   outcome           "ok" or a #216 failure class
//
// The fields come from pi's session JSONL (`--session-dir`) or its
// `--mode json` events; see docs/session-format.md, docs/message-types.md and
// pi-ai's utils/openrouter-cost.js in the installed pi package.
//
// No raw provider text is kept. Error text is classified and dropped; model and
// provider ids must match a strict allowlist or become null; numbers must be
// finite. The summary renders every cell through findings-report's escaping.
//
// Several attempts per lens are expected (#212 fallback): record() numbers them
// per lens, and nothing here assumes one.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { FAILURE_CLASSES, classifyFailure } = require("./reviewer-failure.cjs");
const { writeOutput } = require("./safe-output.cjs");

const LEDGER_VERSION = 1;
const OUTCOMES = Object.freeze(["ok", ...FAILURE_CLASSES]);
const COST_SOURCES = Object.freeze(["reported", "estimate", "unknown"]);
const REVIEWERS = Object.freeze(["pi", "codex", "command"]);
const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const MAX_ATTEMPTS = 500;

const ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+~-]{0,199}$/;
const KEY = /^[a-z][a-z0-9_]{0,63}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 &()+.,_-]{0,99}$/;
const SHA = /^[0-9a-f]{40}$/;

const id = (v) => (typeof v === "string" && ID.test(v) && !v.includes("..") ? v : null);
const finite = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);

function costOf(u) {
  const total = finite(u?.cost?.total);
  if (total === null) return { usd: null, source: "unknown" };
  if (u.cost.totalFromProvider === true) return { usd: total, source: "reported" };
  // A catalogue with no price for the model makes pi write 0. That is not a
  // cost anyone reported, so it is unknown rather than free.
  if (total > 0) return { usd: total, source: "estimate" };
  return { usd: null, source: "unknown" };
}

/** Sum per-call costs: any unknown makes the total unknown; any estimate makes it an estimate. */
function sumCosts(costs) {
  if (!costs.length || costs.some((c) => c.source === "unknown" || c.usd === null)) return { usd: null, source: "unknown" };
  const usd = costs.reduce((s, c) => s + c.usd, 0);
  return { usd, source: costs.every((c) => c.source === "reported") ? "reported" : "estimate" };
}

function parseLines(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    const l = line.replace(/\r$/, "").trim();
    if (!l) continue;
    try { const v = JSON.parse(l); if (v && typeof v === "object") out.push(v); } catch { /* not a record */ }
  }
  return out;
}

// Session entries are `message`; --mode json repeats each message in
// turn_end/agent_end, so only `message_end` counts there.
function assistantMessages(records) {
  return records.filter((r) => (r.type === "message" || r.type === "message_end") && r.message?.role === "assistant").map((r) => r.message);
}

/**
 * Usage, served model and cost from pi's session JSONL or --mode json events.
 * Returns only allowlisted ids and numbers; message content and error text are
 * never part of the result.
 */
function usageFromPiSession(text) {
  const records = parseLines(text);
  const messages = assistantMessages(records).filter((m) => m.stopReason !== "pending");
  const extra = records.filter((r) => ["usage", "compaction", "branch_summary"].includes(r.type) && r.usage && typeof r.usage === "object");
  const usages = [...messages.map((m) => m.usage), ...extra.map((r) => r.usage)].filter((u) => u && typeof u === "object");
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  for (const u of usages) {
    tokens.input += count(u.input); tokens.output += count(u.output);
    tokens.cacheRead += count(u.cacheRead); tokens.cacheWrite += count(u.cacheWrite); tokens.total += count(u.totalTokens);
  }
  // A call that errored before any tokens moved costs nothing to judge; it is
  // left out of the sum so it cannot turn a known total unknown on its own.
  const billed = usages.filter((u) => count(u.totalTokens) > 0 || finite(u?.cost?.total) > 0 || u?.cost?.totalFromProvider === true);
  // A response that errored before any token moved was served by no model.
  const answered = messages.filter((m) => !(["error", "aborted"].includes(m.stopReason) && !count(m.usage?.totalTokens)));
  const served = [...new Set(answered.map((m) => id(m.responseModel) || id(m.model)).filter(Boolean))];
  const last = messages.at(-1);
  return {
    calls: messages.length,
    servedModel: served.length === 1 ? served[0] : served.length ? served.at(-1) : null,
    servedModels: served,
    provider: id(last?.provider),
    api: id(last?.api),
    endpoint: null,
    tokens,
    cost: sumCosts(billed.map(costOf)),
  };
}

/**
 * The failure class the session shows, or null when its last response ended
 * cleanly. The provider's error text is read here and discarded.
 */
function outcomeFromPiSession(text) {
  const last = assistantMessages(parseLines(text)).filter((m) => m.stopReason !== "pending").at(-1);
  if (!last) return null;
  if (last.stopReason === "aborted") return "timeout";
  if (last.stopReason === "error") return classifyFailure({ text: String(last.errorMessage ?? "") }).class;
  return null;
}

/**
 * The newest *.jsonl pi wrote under a --session-dir, or null. Bounded and
 * symlink-free. Never throws: a session that vanished or cannot be read is
 * null, so the ledger reads "unknown" and the lens result is untouched.
 */
function readPiSessionDir(dir) {
  try {
    const found = [];
    const walk = (d, depth) => {
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory() && depth < 3) walk(p, depth + 1);
        else if (e.isFile() && e.name.endsWith(".jsonl")) found.push(p);
      }
    };
    walk(dir, 0);
    const stat = (p) => { try { return { p, s: fs.lstatSync(p) }; } catch { return null; } };
    const newest = found.map(stat).filter((f) => f && f.s.isFile() && f.s.size <= MAX_SESSION_BYTES)
      .sort((a, b) => b.s.mtimeMs - a.s.mtimeMs)[0];
    return newest ? { path: newest.p, text: fs.readFileSync(newest.p, "utf8") } : null;
  } catch {
    return null;
  }
}

const inside = (root, p) => { const rel = path.relative(root, p); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); };

/**
 * A fresh mode-0700 directory for one lens's pi session, under the system temp
 * dir and never inside the reviewed repo. Lenses run in parallel with read and
 * grep tools rooted at the repo, so a session written there could be read by
 * another lens, which breaks lens independence. Returns null (no session is
 * persisted; the ledger reads "unknown") if no such directory can be made, for
 * example when TMPDIR points into the repo. The caller removes it.
 */
function privateSessionDir(repo, { tmp = os.tmpdir() } = {}) {
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(tmp, "bpr-pi-session-"));
    fs.chmodSync(dir, 0o700);
    const real = fs.realpathSync(dir);
    let root = path.resolve(repo);
    try { root = fs.realpathSync(root); } catch { /* compare unresolved */ }
    if (inside(root, real) || inside(path.resolve(repo), path.resolve(dir))) throw new Error("session dir inside the repo");
    return dir;
  } catch {
    if (dir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    return null;
  }
}

/** Remove a session dir; a failure is a warning, never a lens failure. */
function removeSessionDir(dir, warn = () => {}) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { warn(`could not remove pi session dir ${dir}: ${e.message}`); }
}

const THINKING = /:(off|minimal|low|medium|high|xhigh)$/i;

/**
 * Whether the served model differs from the one asked for: true, false, or
 * null when it cannot be judged. The request may carry pi's provider prefix
 * (`openrouter/z-ai/glm-5.2`), a thinking suffix (`:high`), or be a partial id
 * pi resolved (`glm-5.2`); none of those is routing. A glob cannot be judged.
 */
function servedDiffers(requested, served, provider) {
  if (!requested || !served.length) return null;
  if (/[*?[\]]/.test(requested)) return null;
  let want = requested.replace(THINKING, "").toLowerCase();
  const prov = provider ? `${provider.toLowerCase()}/` : null;
  if (prov && want.startsWith(prov)) want = want.slice(prov.length);
  const same = (m) => {
    const got = m.replace(THINKING, "").toLowerCase();
    if (got === want) return true;
    if (prov && got.startsWith(prov) && got.slice(prov.length) === want) return true;
    // A partial id with no vendor part: pi matched it against the catalogue.
    return !want.includes("/") && got.split("/").at(-1).includes(want);
  };
  return served.some((m) => !same(m));
}

/**
 * One attempt, reduced to allowlisted fields. Also the reader for untrusted
 * ledger files (the gate), so it accepts anything and keeps only what passes.
 */
function normalizeAttempt(a = {}) {
  const u = a.usage && typeof a.usage === "object" ? a.usage : {};
  const servedModels = (Array.isArray(a.servedModels) ? a.servedModels : u.servedModels || []).map(id).filter(Boolean).slice(0, 10);
  const servedModel = id(a.servedModel !== undefined ? a.servedModel : u.servedModel);
  const requestedModel = id(a.requestedModel);
  const cost = a.cost ?? u.cost;
  const source = COST_SOURCES.includes(cost?.source) ? cost.source : "unknown";
  const usd = source === "unknown" ? null : finite(cost?.usd);
  const t = a.tokens ?? u.tokens ?? {};
  const elapsed = finite(typeof a.elapsedMs === "number" ? a.elapsedMs : NaN);
  const all = servedModels.length ? servedModels : servedModel ? [servedModel] : [];
  return {
    lens: typeof a.lens === "string" && KEY.test(a.lens) ? a.lens : null,
    lensName: typeof a.lensName === "string" && NAME.test(a.lensName) ? a.lensName : null,
    attempt: Number.isSafeInteger(a.attempt) && a.attempt > 0 ? a.attempt : 1,
    // The attempts the lens's chain could make (min(chain, max attempts)), for
    // "attempt 2 of 3". Null when it was not recorded.
    planned: Number.isSafeInteger(a.planned) && a.planned > 0 && a.planned <= 9 ? a.planned : null,
    // MUST FIX findings the attempt raised: its valid review's, or those a
    // failed attempt carries forward. Null when not recorded.
    mustFix: Number.isSafeInteger(a.mustFix) && a.mustFix >= 0 && a.mustFix <= 10000 ? a.mustFix : null,
    reviewer: REVIEWERS.includes(a.reviewer) ? a.reviewer : null,
    requestedModel,
    servedModel,
    servedModels: all,
    mismatch: servedDiffers(requestedModel, all, id(a.provider !== undefined ? a.provider : u.provider)),
    provider: id(a.provider !== undefined ? a.provider : u.provider),
    api: id(a.api !== undefined ? a.api : u.api),
    endpoint: id(a.endpoint !== undefined ? a.endpoint : u.endpoint),
    elapsedMs: elapsed === null ? null : Math.round(elapsed),
    tokens: { input: count(t.input), output: count(t.output), cacheRead: count(t.cacheRead), cacheWrite: count(t.cacheWrite), total: count(t.total) },
    cost: { usd: usd === null ? null : usd, source: usd === null ? "unknown" : source },
    outcome: OUTCOMES.includes(a.outcome) ? a.outcome : "unknown",
  };
}

/** An in-memory ledger. record() numbers attempts per lens, so N per lens is normal. */
function createLedger() {
  const rows = [];
  return {
    record(input) {
      const lens = input?.lens;
      const attempt = rows.filter((r) => r.lens === lens).length + 1;
      const row = normalizeAttempt({ ...input, attempt });
      rows.push(row);
      return row;
    },
    attempts: () => rows.map((r) => ({ ...r })),
    forLens: (lens) => rows.filter((r) => r.lens === lens).map((r) => ({ ...r })),
  };
}

/**
 * One lens's attempts (in order) as a fallback label, when its final verdict
 * came from a fallback: the last attempt is a valid review (`ok`) and not the
 * first. Else "". Every value in it has passed normalizeAttempt's allowlist.
 *
 *   fallback: m/two, attempt 2 of 3, after provider_error on m/one
 */
function fallbackLabel(attempts) {
  const rows = (attempts || []).map(normalizeAttempt).sort((a, b) => a.attempt - b.attempt);
  const last = rows.at(-1);
  if (!last || last.outcome !== "ok" || last.attempt < 2) return "";
  const before = rows.filter((r) => r.attempt < last.attempt);
  const of = Math.max(last.planned ?? last.attempt, last.attempt);
  const name = (r) => r.requestedModel || "unknown model";
  // A MUST FIX carried from a failed attempt BLOCKs the lens (lensOutcome).
  // When the final attempt raised none of its own, the BLOCK is that earlier
  // attempt's, and the label credits it, not the model that passed.
  const carriers = before.filter((r) => r.mustFix > 0);
  const carriedNote = carriers.length
    ? `carried MUST FIX from ${carriers.map((r) => `attempt ${r.attempt}: ${name(r)}`).join(", ")}` : "";
  if (carriers.length && last.mustFix === 0) return `${carriedNote}; attempt ${last.attempt} ${name(last)} passed`;
  const after = before.map((r) => `${r.outcome} on ${name(r)}`).join(", then ");
  return `fallback: ${name(last)}, attempt ${last.attempt} of ${of}${after ? `, after ${after}` : ""}${carriedNote ? `; ${carriedNote}` : ""}`;
}

/** Each lens's fallback label, in first-seen order: [{lens, lensName, label}]. */
function fallbackLabels(attempts) {
  const byLens = new Map();
  for (const r of (attempts || []).map(normalizeAttempt)) {
    const id = r.lens || r.lensName;
    if (!id) continue;
    if (!byLens.has(id)) byLens.set(id, []);
    byLens.get(id).push(r);
  }
  return [...byLens.values()].map((rows) => ({ lens: rows[0].lens, lensName: rows[0].lensName, label: fallbackLabel(rows) })).filter((x) => x.label);
}

function summarizeLedger(attempts) {
  const rows = (attempts || []).map(normalizeAttempt);
  return {
    attempts: rows.length,
    failed: rows.filter((r) => r.outcome !== "ok").length,
    mismatches: rows.filter((r) => r.mismatch === true).length,
    elapsedMs: rows.every((r) => r.elapsedMs !== null) ? rows.reduce((s, r) => s + r.elapsedMs, 0) : null,
    cost: sumCosts(rows.map((r) => r.cost)),
  };
}

/** Plain console lines for the local runners. Every value is already allowlisted. */
function ledgerLines(attempts) {
  const rows = (attempts || []).map(normalizeAttempt);
  if (!rows.length) return [];
  const t = summarizeLedger(rows);
  const cost = t.cost.usd === null ? "unknown" : `$${t.cost.usd.toFixed(6)} (${t.cost.source})`;
  const lines = [`Attempt ledger: ${t.attempts} attempt(s), cost ${cost}`];
  for (const r of rows.filter((x) => x.mismatch)) {
    lines.push(`  ! ${r.lensName || r.lens} attempt ${r.attempt}: served ${r.servedModels.join(", ")}, requested ${r.requestedModel}`);
  }
  return lines;
}

const ARTIFACT_PREFIX = "bpr-attempt-ledger-";

/**
 * Ledger files the lens jobs uploaded, for the gate. Display only: anything
 * unreadable, for another commit, or failing validation is skipped.
 *
 * Each artifact is bound to its lens. `lenses` (key -> display name) is the
 * trusted list of expected lenses; only <dir>/bpr-attempt-ledger-<key>/<key>.json
 * is read for each, only attempts whose `lens` is that key are kept, and the
 * display name comes from `lenses`, never from the file. With no list, nothing
 * is trusted.
 */
function readLedgerDir(dir, { headSha, lenses } = {}) {
  const out = [];
  const entries = lenses instanceof Map ? [...lenses] : lenses && typeof lenses === "object" ? Object.entries(lenses) : [];
  for (const [key, name] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!KEY.test(key)) continue;
    try {
      const sub = path.join(dir, `${ARTIFACT_PREFIX}${key}`);
      if (!fs.lstatSync(sub).isDirectory()) continue;
      const file = path.join(sub, `${key}.json`);
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > 256 * 1024) continue;
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!doc || doc.version !== LEDGER_VERSION || !Array.isArray(doc.attempts)) continue;
      if (headSha && doc.headSha !== headSha) continue;
      for (const a of doc.attempts.slice(0, 50)) {
        if (!a || a.lens !== key || out.length >= MAX_ATTEMPTS) continue;
        out.push(normalizeAttempt({ ...a, lensName: name }));
      }
    } catch { /* skipped: display only */ }
  }
  return out;
}

/** key -> name for the given lens display names, from the shipped manifest. */
function lensKeysFor(names) {
  const map = new Map();
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "lenses", "manifest.json"), "utf8"));
    for (const l of manifest.lenses || []) if (names.includes(l.name) && KEY.test(l.key)) map.set(l.key, l.name);
  } catch { /* no manifest: no ledger is trusted */ }
  return map;
}

// ── CI fallback-chain records (#240) ──
// Each "Validate lens output (N)" step writes <CHAIN_DIR>/attempt-N.json: the
// attempt's class, its validated review (when valid), carried MUST FIX
// findings, and the inputs for its ledger row. They stay on the runner, under
// runner.temp; only the ledger's allowlisted rows are uploaded.
const CHAIN_FILE = /^attempt-([1-9])\.json$/;

function writeChainAttempt(dir, record) {
  if (!Number.isSafeInteger(record?.attempt) || record.attempt < 1 || record.attempt > 9) throw new Error("a chain record needs an attempt number 1..9");
  writeOutput(path.join(dir, `attempt-${record.attempt}.json`), JSON.stringify(record) + "\n");
}

/** The chain records in a directory, in attempt order. Unreadable files are skipped. */
function readChainAttempts(dir) {
  const out = [];
  if (!dir) return out;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const m = name.match(CHAIN_FILE);
    if (!m) continue;
    try {
      const file = path.join(dir, name);
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > MAX_SESSION_BYTES) continue;
      const rec = JSON.parse(fs.readFileSync(file, "utf8"));
      if (rec && rec.attempt === Number(m[1])) out.push(rec);
    } catch { /* skipped */ }
  }
  return out.sort((a, b) => a.attempt - b.attempt);
}

/**
 * CI lens job step (action.yml "Record attempt ledger"). Writes
 * <LEDGER_DIR>/<lens>.json for the gate and a collapsed table to this job's
 * summary. Never fails the job: the post step already decided it.
 */
async function run({ core, env }) {
  try {
    const lens = KEY.test(env.LENS_KEY || "") ? env.LENS_KEY : null;
    if (!lens) { core.warning("attempt ledger: no valid LENS_KEY; nothing recorded"); return; }
    const ledger = createLedger();
    const records = readChainAttempts(env.CHAIN_DIR);
    const limit = Number(env.LIMIT);
    const planned = Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
    // One row per attempt the chain made (#240), in order; a job with no
    // chain records (an older caller, or a step that failed before the first
    // attempt) records the single attempt as before.
    records.forEach((r, i) => {
      const l = r.ledger || {};
      let outcome = l.outcome ?? r.class;
      // The final attempt validated but its review was not posted (or did not
      // land): the lens has no result, so its row must not read ok.
      if (i === records.length - 1 && outcome === "ok" && env.POST_OUTCOME !== "success") outcome = "unknown";
      ledger.record({ lens, lensName: env.LENS_NAME, reviewer: "pi", requestedModel: l.requestedModel ?? r.model,
        usage: l.usage, elapsedMs: l.elapsedMs, outcome, planned, mustFix: l.mustFix });
    });
    let text = "";
    if (!records.length && env.SESSION_JSONL_PATH) {
      try {
        const st = fs.lstatSync(env.SESSION_JSONL_PATH);
        if (st.isFile() && st.size <= MAX_SESSION_BYTES) text = fs.readFileSync(env.SESSION_JSONL_PATH, "utf8");
      } catch { /* no session: unknown */ }
    }
    const usage = usageFromPiSession(text);
    let outcome = "ok";
    if (env.POST_OUTCOME !== "success") {
      // The session says why the call failed; a clean session whose review the
      // post step rejected is invalid output; nothing at all is unknown.
      outcome = outcomeFromPiSession(text) || (usage.calls && env.PI_OUTCOME === "success" ? "invalid_output" : "unknown");
    }
    // Blank when pi's step did not run or did not report it: unknown, not 0.
    const raw = String(env.DURATION_SECONDS ?? "").trim();
    const seconds = raw ? Number(raw) : NaN;
    if (!records.length) {
      ledger.record({ lens, lensName: env.LENS_NAME, reviewer: "pi", requestedModel: env.MODEL, usage,
        elapsedMs: Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined, outcome });
    }
    const headSha = SHA.test(env.HEAD_SHA || "") ? env.HEAD_SHA : null;
    const attempts = ledger.attempts();
    if (env.LEDGER_DIR) writeOutput(path.join(env.LEDGER_DIR, `${lens}.json`), JSON.stringify({ version: LEDGER_VERSION, headSha, attempts }, null, 2) + "\n");
    const { renderLedger } = require("./findings-report.cjs");
    await core.summary.addRaw(renderLedger(attempts).join("\n") + "\n").write();
  } catch (e) {
    core.warning(`attempt ledger could not be recorded: ${e.message}`);
  }
}

module.exports = {
  LEDGER_VERSION, OUTCOMES, COST_SOURCES,
  usageFromPiSession, outcomeFromPiSession, readPiSessionDir, privateSessionDir, removeSessionDir,
  normalizeAttempt, createLedger, summarizeLedger, ledgerLines, readLedgerDir, lensKeysFor, run, fallbackLabel, fallbackLabels,
  writeChainAttempt, readChainAttempts,
};
