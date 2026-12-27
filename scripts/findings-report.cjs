// Display-only reports. Gate decisions always come from their original channel.
const { writeOutput } = require("./safe-output.cjs");
const { resolveCitations, renderCitations } = require("./citations.cjs");
const { classifyFailure, isFailedRow, evidenceGapOf, salvageLeads } = require("./reviewer-failure.cjs");
const { normalizeAttempt, summarizeLedger, fallbackLabel, fallbackLabels } = require("./attempt-ledger.cjs");
const { INDEPENDENCE_CLASSES, renderIndependence } = require("./model-family.cjs");
const path = require("node:path");
const SEVERITIES = ["MUST FIX", "SHOULD FIX", "NITPICK"];
const FORMAT = "<!-- blind-peer-review:rendered-v1 -->";
const MAX_REPORT_BYTES = 256 * 1024;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// Numeric entities prevent Markdown/HTML structure from being supplied by a
// finding. Encoding '&' too makes this reversible for the canonical parser.
// A single pass handles original backslashes alongside compact underscore
// escapes, so input cannot interfere with the escaping we generate.
function encode(value) {
  return String(value).replace(/[&<>"'\\`*_{}\[\]()#+.!|~=\-\r\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, (c) => c === "_" ? "\\_" : `&#${c.charCodeAt(0)};`);
}
function decode(value) {
  return value.replace(/\\_/g, "_").replace(/&#(\d+);/g, (all, n) => Number(n) <= 0xffff ? String.fromCharCode(Number(n)) : all);
}
function display(value, limit = 16_000) {
  let text = String(value ?? "").replace(/[\r\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, (c) => `[U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}]`);
  if (text.length > limit) text = text.slice(0, limit) + " [display shortened; full text is in the original review]";
  return encode(text);
}

function encodeCode(value) {
  // Inline HTML tags do not suppress CommonMark link/emphasis parsing.
  // Locations therefore entity-encode Markdown punctuation, including _.
  return String(value).replace(/[&<>"'\\`*_{}\[\]()#+.!|~=\-\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, (c) => `&#${c.charCodeAt(0)};`);
}

// `marker`: the model-family marker (model-family.cjs reviewMarker), above
// every finding block, where parseReview never reads.
function renderReview(lens, summary, findings, { marker = null } = {}) {
  const lines = [`## ${lens}`, "", FORMAT, ""];
  if (marker) lines.push(marker, "");
  if (summary) lines.push(...encode(summary).split("\n").map((l) => `> ${l}`), "");
  // Above the first finding block, where parseReview never reads.
  const cited = renderCitations(resolveCitations(findings.map((f) => f.detail)), encode);
  if (cited.length) lines.push(...cited, "");
  if (!findings.length) lines.push("No findings.");
  for (const f of findings) {
    const detail = encode(f.detail).split("\n");
    const fix = encode(f.recommendation).split("\n");
    // Entities are decoded in HTML <code>. Markdown backticks would display
    // the entity spellings literally (for example, src/x&#46;js instead of x.js).
    lines.push(`- [${f.severity}] <code>${encodeCode(f.location)}</code> — ${detail[0]}`);
    lines.push(...detail.slice(1).map((l) => `    | ${l}`));
    lines.push(`  - Fix: ${fix[0]}`, ...fix.slice(1).map((l) => `    | ${l}`));
  }
  return lines.join("\n");
}

// Parse only the public canonical item blocks, never a second hidden payload.
// Older bodies are supported conservatively; parsing never decides gate state.
function parseReview(body) {
  const canonical = body.split("\n").includes(FORMAT);
  const findings = [];
  let current = null, section = "detail", sawFix = false;
  const finish = () => {
    if (current) {
      if (!sawFix) throw new Error("finding block has no Fix field");
      if (canonical) for (const key of ["location", "detail", "recommendation"]) current[key] = decode(current[key]);
      findings.push(current);
    }
  };
  for (const line of body.split("\n")) {
    const item = (canonical && line.match(/^- \[(MUST FIX|SHOULD FIX|NITPICK)\] <code>([^<]*)<\/code> — (.*)$/))
      || line.match(/^- \[(MUST FIX|SHOULD FIX|NITPICK)\] `([^`]+)` — (.*)$/);
    if (item) {
      finish();
      current = { severity: item[1], location: item[2], detail: item[3], recommendation: "" };
      section = "detail"; sawFix = false;
    } else if (current && line.startsWith("  - Fix: ") && !sawFix) {
      current.recommendation = line.slice(9); section = "recommendation"; sawFix = true;
    } else if (current) {
      if (canonical) {
        if (!line.startsWith("    | ")) throw new Error("unexpected line in canonical finding block");
        current[section] += "\n" + line.slice(6);
      } else {
        current[section] += "\n" + line;
      }
    }
  }
  finish();
  if (!findings.length && !body.split("\n").includes("No findings.")) throw new Error("no canonical findings or clean-review marker");
  return findings;
}

// A failed lens (#216) is reported in the Tooling lane, never as findings: its
// note is replaced by a fixed class description, because a caller's note may
// carry raw provider text. Anything a failed attempt reported is a lead.
function failureOf(entry) {
  // A lens that failed closed on model-family independence (#218): its own class.
  const ind = entry.independence && entry.independence.class;
  if (ind && Object.hasOwn(INDEPENDENCE_CLASSES, ind)) return { lane: "tooling", class: ind, summary: INDEPENDENCE_CLASSES[ind] };
  const given = entry.failure && classifyFailure({ kind: entry.failure.class });
  return given && given.class === entry.failure.class ? given : classifyFailure({ text: entry.note });
}

// Second-model verification (#220), as passed by a runner: allowlisted fields
// only. Reason text is model output, rendered through display() like a finding.
const VERIFY_STATUSES = ["confirmed", "refuted", "unverifiable", "quote_mismatch", "failed", "no_verifier", "no_source", "over_budget", "carried"];
const VERIFY_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+~-]{0,199}$/;
function verificationOf(v) {
  if (!v || typeof v !== "object" || !Array.isArray(v.records)) return null;
  const n = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : 0);
  const sev = (x) => (SEVERITIES.includes(x) ? x : "MUST FIX");
  const counts = Object.fromEntries([...VERIFY_STATUSES, "disagreements", "verified"].map((k) => [k, n(v.counts?.[k])]));
  return {
    severities: (Array.isArray(v.severities) ? v.severities : []).filter((x) => SEVERITIES.includes(x)),
    maxFindings: n(v.maxFindings), refuted: v.refuted === "downgrade" ? "downgrade" : "keep",
    counts, downgraded: n(v.downgraded), eligible: n(v.eligible),
    records: v.records.slice(0, 500).map((r) => ({
      lens: String(r.lens ?? ""), location: String(r.location ?? ""), severity: sev(r.severity), finalSeverity: sev(r.finalSeverity ?? r.severity),
      status: VERIFY_STATUSES.includes(r.status) ? r.status : "failed",
      ...(VERIFY_ID.test(String(r.verifier ?? "")) ? { verifier: r.verifier } : {}),
      ...(typeof r.class === "string" && /^[a-z_]{1,40}$/.test(r.class) ? { class: r.class } : {}),
      ...(typeof r.reason === "string" ? { reason: r.reason.slice(0, 500) } : {}),
    })),
  };
}

function renderVerification(v) {
  const one = (x, n) => display(x, n).replace(/\n/g, " ");
  const c = v.counts;
  const lines = ["## Second-model verification", "",
    `Findings checked by a verifier from another model family than the author's and the raising reviewer's (${v.severities.join(", ") || "MUST FIX"}; at most ${v.maxFindings} per review; REFUTED findings ${v.refuted === "downgrade" ? "downgraded to SHOULD FIX" : "kept as reported"}). A verdict whose quote is not in the source shown to the verifier counts as unverifiable. Only a REFUTED verdict changes a finding, and only by the note on it unless the downgrade option is on.`, "",
    `Confirmed ${c.confirmed}, refuted ${c.refuted}, unverifiable ${c.unverifiable}, quote not in the source ${c.quote_mismatch}, verifier failed ${c.failed}, no independent verifier ${c.no_verifier}, no readable source ${c.no_source}, over the budget ${c.over_budget}, carried from a failed attempt ${c.carried}.`, ""];
  if (c.disagreements) lines.push(`**The reviewer and the verifier disagree on ${c.disagreements} finding(s).** They are kept as reported and marked disputed; this review does not resolve the disagreement.`, "");
  if (v.downgraded) lines.push(`**DOWNGRADED ${v.downgraded} MUST FIX to SHOULD FIX on the verifier's say-so (verify_refuted = downgrade).**`, "");
  if (v.records.length) {
    lines.push("| Lens | Location | Severity | Status | Verifier | Reason |", "| --- | --- | --- | --- | --- | --- |");
    for (const r of v.records.slice(0, 200)) {
      const sev = r.finalSeverity !== r.severity ? `${r.severity} → ${r.finalSeverity}` : r.severity;
      lines.push(`| ${one(r.lens, 200)} | <code>${encodeCode(r.location.slice(0, 500))}</code> | ${display(sev, 50)} | ${display(r.status, 40)} | ${r.verifier ? display(r.verifier, 200) : "none"} | ${r.reason ? one(r.reason, 500) : r.class ? display(r.class, 40) : ""} |`);
    }
    if (v.records.length > 200) lines.push("", `${v.records.length - 200} verification row(s) omitted from this bounded display.`);
  }
  return lines;
}

// Claim verification (#237), as passed by a runner: allowlisted fields only.
// Reasons are model text and claims are PR text: both go through display().
const CLAIM_STATUSES = ["supported", "contradicted", "unverifiable", "quote_mismatch", "failed", "no_verifier", "no_source", "screened_out", "over_budget"];
const CLAIM_COUNTS = [...CLAIM_STATUSES, "split", "selected", "screened", "checked", "disagreements"];
const CLAIM_CLASS_NAMES = ["proposal", "factual", "historical"];
const DISAGREEMENTS = ["reviewer_flagged_verifier_supported", "verifier_contradicted_reviewer_silent"];
function claimsOf(c) {
  if (!c || typeof c !== "object" || !c.counts || typeof c.counts !== "object") return null;
  const n = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : 0);
  const id = (x) => (VERIFY_ID.test(String(x ?? "")) ? String(x) : null);
  const s = (x, len) => (typeof x === "string" ? x.slice(0, len) : "");
  return {
    cap: n(c.cap), all: c.all === true, reviewer: id(c.reviewer),
    counts: { ...Object.fromEntries(CLAIM_COUNTS.map((k) => [k, n(c.counts[k])])), classes: Object.fromEntries(CLAIM_CLASS_NAMES.map((k) => [k, n(c.counts.classes?.[k])])) },
    perSource: (Array.isArray(c.perSource) ? c.perSource : []).slice(0, 200).map((p) => ({ source: s(p?.source, 500),
      ...Object.fromEntries(["split", "selected", "screened", "screened_out", "over_budget", "checked"].map((k) => [k, n(p?.[k])])) })),
    local: { used: c.local?.used === true, note: s(c.local?.note, 500) || null },
    notes: (Array.isArray(c.notes) ? c.notes : []).slice(0, 20).map((x) => s(x, 500)),
    disagreements: (Array.isArray(c.disagreements) ? c.disagreements : []).slice(0, 200).filter((d) => DISAGREEMENTS.includes(d?.kind)).map((d) => ({
      kind: d.kind, location: s(d.location, 500), ...(id(d.reviewer) ? { reviewer: d.reviewer } : {}), ...(id(d.verifier) ? { verifier: d.verifier } : {}),
      ...(SEVERITIES.includes(d.severity) ? { severity: d.severity } : {}) })),
    records: (Array.isArray(c.records) ? c.records : []).slice(0, 500).map((r) => ({
      location: s(r?.location, 500), class: CLAIM_CLASS_NAMES.includes(r?.class) ? r.class : "factual",
      status: CLAIM_STATUSES.includes(r?.status) ? r.status : "failed",
      ...(id(r?.verifier) ? { verifier: r.verifier } : {}),
      ...(typeof r?.failure === "string" && /^[a-z_]{1,40}$/.test(r.failure) ? { failure: r.failure } : {}),
      ...(SEVERITIES.includes(r?.severity) ? { severity: r.severity } : {}),
      ...(typeof r?.passage === "string" ? { passage: r.passage.slice(0, 500) } : {}),
      ...(typeof r?.reason === "string" ? { reason: r.reason.slice(0, 500) } : {}),
    })),
  };
}

function renderClaims(c) {
  const one = (x, len) => display(x, len).replace(/\n/g, " ");
  const k = c.counts;
  const lines = ["## Claim verification", "",
    `Statements added in the changed sections are classified as proposals (never checked), factual assertions or historical, approval and capability claims; the class is a hint. Factual and historical claims are checked against the source context read at the base commit, by a verifier from a different model family than the reviewer${c.reviewer ? ` (${display(c.reviewer, 200)})` : ""} and the author, using only the passages it was given. A verdict whose quote is not in one of those passages counts as unverifiable. A contradicted claim becomes a finding; nothing here removes or downgrades a lens finding.`, "",
    `Split ${k.split} (proposal ${k.classes.proposal}, factual ${k.classes.factual}, historical ${k.classes.historical}); selected ${k.selected}; screened ${k.screened} (screened out ${k.screened_out}); over budget ${k.over_budget} (cap ${c.cap}${c.all ? ", --all-claims" : ""}); checked ${k.checked}: supported ${k.supported}, contradicted ${k.contradicted}, unverifiable ${k.unverifiable}, quote not in a passage ${k.quote_mismatch}, verifier failed ${k.failed}, no independent verifier ${k.no_verifier}, no source ${k.no_source}.`, ""];
  if (c.perSource.length) {
    lines.push("| Source | Split | Selected | Screened | Over budget | Checked |", "| --- | --- | --- | --- | --- | --- |");
    for (const p of c.perSource) lines.push(`| ${one(p.source, 500)} | ${p.split} | ${p.selected} | ${p.screened} | ${p.over_budget} | ${p.checked} |`);
    lines.push("");
  }
  if (k.disagreements) {
    lines.push(`**The reviewer and the verifier disagree on ${k.disagreements} claim(s).** They are reported here and not resolved: no lens finding was changed.`, "");
    for (const d of c.disagreements) lines.push(`- <code>${encodeCode(d.location)}</code>: ${d.kind === "reviewer_flagged_verifier_supported" ? `the reviewer reported a ${display(d.severity || "finding", 20)} here; the verifier found the claim supported` : "the verifier found the claim contradicted; the reviewer reported nothing here"}${d.verifier ? ` (verifier ${display(d.verifier, 200)})` : ""}`);
    lines.push("");
  }
  if (c.local.note) lines.push(display(c.local.note, 500).replace(/\n/g, " "), "");
  else if (c.local.used) lines.push("Candidate passages were pre-screened by the local evidence pipeline (advisory).", "");
  for (const note of c.notes) lines.push(`Note: ${one(note, 500)}`);
  if (c.notes.length) lines.push("");
  const shown = c.records.filter((r) => r.status !== "over_budget");
  if (shown.length) {
    lines.push("| Location | Class | Status | Verifier | Passage | Reason |", "| --- | --- | --- | --- | --- | --- |");
    for (const r of shown.slice(0, 200)) {
      const status = r.severity ? `${r.status} → ${r.severity}` : r.status;
      lines.push(`| <code>${encodeCode(r.location)}</code> | ${r.class} | ${display(status, 60)} | ${r.verifier ? display(r.verifier, 200) : "none"} | ${r.passage ? one(r.passage, 300) : ""} | ${r.reason ? one(r.reason, 500) : r.failure ? display(r.failure, 40) : ""} |`);
    }
    if (shown.length > 200) lines.push("", `${shown.length - 200} claim row(s) omitted from this bounded display.`);
  }
  return lines;
}

function buildReport(entries, { verdict, context = "", ledger = null, independence = null, evidenceGaps: runnerGaps = [], verification = null, claims = null } = {}) {
  const groups = new Map();
  const tooling = [], leads = [];
  // Gaps the runner itself knows of (an incomplete source-context bundle, #234),
  // listed first: they hold whatever any lens concluded about existing work.
  const evidenceGaps = (runnerGaps || []).map((g) => ({ lens: String(g.lens), location: String(g.location), label: String(g.label) }));
  for (const entry of entries) {
    if (isFailedRow(entry)) {
      const f = failureOf(entry);
      tooling.push({ ...(entry.key ? { key: entry.key } : {}), name: entry.name, class: f.class, summary: f.summary });
      const seen = new Set();
      for (const lead of salvageLeads({ findings: [...(entry.leads || []), ...(entry.findings || [])] })) {
        const identity = JSON.stringify([lead.severity, lead.location, lead.detail, lead.recommendation]);
        if (!seen.has(identity)) { seen.add(identity); leads.push({ lens: entry.name, ...lead }); }
      }
      continue;
    }
    // A completed lens may still carry leads: what a failed attempt of its
    // fallback chain reported, never adjudicated (#239).
    for (const lead of salvageLeads({ findings: entry.leads || [] })) leads.push({ lens: entry.name, ...lead });
    for (const f of entry.findings || []) {
      const label = evidenceGapOf(f);
      if (label) evidenceGaps.push({ lens: entry.name, location: f.location, label });
      if (!groups.has(f.location)) groups.set(f.location, new Map());
      const issues = groups.get(f.location);
      const identity = JSON.stringify([f.severity, f.detail, f.recommendation]);
      if (!issues.has(identity)) issues.set(identity, { ...f, attributions: [] });
      const issue = issues.get(identity);
      const attribution = issue.attributions.find((a) => a.lens === entry.name);
      if (attribution) attribution.count++;
      else issue.attributions.push({ lens: entry.name, count: 1 });
    }
  }
  return {
    verdict, context,
    lenses: entries.map((e) => ({ key: e.key, name: e.name, verdict: e.verdict, ...(e.state ? { state: e.state } : {}),
      // The verdict came from a fallback attempt (attempt > 1): say which.
      ...(fallbackOf(e, ledger) ? { fallback: fallbackOf(e, ledger) } : {}),
      note: isFailedRow(e) ? `Tooling (${failureOf(e).class}): not a finding` : e.note || "" })),
    tooling, evidenceGaps, leads,
    // The attempt ledger (#213): every model attempt, allowlisted fields only.
    ...(ledger && ledger.length ? { ledger: ledger.map(normalizeAttempt), ledgerTotals: summarizeLedger(ledger) } : {}),
    // Model-family independence (#218): policy, author and coverage, display only.
    ...(independence ? { independence } : {}),
    ...(verificationOf(verification) ? { verification: verificationOf(verification) } : {}),
    // Claim verification (#237): counts, per-source rows, disagreements, records.
    ...(claimsOf(claims) ? { claims: claimsOf(claims) } : {}),
    groups: [...groups].sort(([a], [b]) => compare(a, b)).map(([location, issues]) => {
      const sorted = [...issues.values()].map((f) => ({ ...f, attributions: f.attributions.sort((a, b) => compare(a.lens, b.lens)) })).sort((a, b) =>
        SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || compare(a.detail, b.detail) || compare(a.recommendation, b.recommendation));
      const shared = sharedWeaknesses(sorted);
      return { location, issues: sorted, ...(shared.length ? { shared } : {}) };
    }),
  };
}

// A completed lens's fallback label, from its own ledger rows: matched by key
// locally, and by the trusted display name at the gate (readLedgerDir sets it
// from the expected-lens list, never from the file).
function fallbackOf(entry, ledger) {
  if (!ledger || !ledger.length || !["PASS", "BLOCK"].includes(entry.verdict)) return "";
  const rows = ledger.filter((a) => (entry.key ? a.lens === entry.key : a.lensName === entry.name));
  return fallbackLabel(rows);
}

// Several lenses overlap on security (#118). Their wording differs, so exact
// deduplication never merges them; a CWE they both cite, at one location, says
// they found the same weakness. Display only: every finding is still shown.
function sharedWeaknesses(issues) {
  const byCwe = new Map();
  for (const issue of issues) {
    for (const c of resolveCitations([issue.detail]).known.filter((k) => k.id.startsWith("CWE-"))) {
      if (!byCwe.has(c.id)) byCwe.set(c.id, { cwe: c.id, name: c.name, lenses: new Set() });
      for (const a of issue.attributions) byCwe.get(c.id).lenses.add(a.lens);
    }
  }
  return [...byCwe.values()].filter((s) => s.lenses.size > 1)
    .map((s) => ({ ...s, lenses: [...s.lenses].sort(compare) })).sort((a, b) => compare(a.cwe, b.cwe));
}

function renderReport(report) {
  const lines = ["## Combined peer review", "", `Verdict: **${display(report.verdict, 100)}**`, ""];
  if (report.context) lines.push(display(report.context).replace(/\n/g, " "), "");
  lines.push("| Lens | Verdict | Review state | Note |", "| --- | --- | --- | --- |");
  for (const row of report.lenses) {
    const verdict = display(row.verdict, 100) + (row.fallback ? ` (${display(row.fallback, 1000).replace(/\n/g, " ")})` : "");
    lines.push(`| ${display(row.name, 500).replace(/\n/g, " ")} | ${verdict} | ${display(row.state || "local")} | ${display(row.note, 1000).replace(/\n/g, " ")} |`);
  }
  lines.push("");
  const one = (v, n) => display(v, n).replace(/\n/g, " ");
  const tooling = report.tooling || [], gaps = report.evidenceGaps || [], leads = report.leads || [];
  if (tooling.length) {
    lines.push("## Tooling", "", "These lenses did not complete because of a provider or format failure. A failure is not a finding: it never blocks on its own, but the review stays INCOMPLETE, not passed, until the lens is re-run.", "",
      "| Lens | Failure | Meaning |", "| --- | --- | --- |", ...tooling.map((t) => `| ${one(t.name, 500)} | ${display(t.class, 50)} | ${display(t.summary, 500)} |`), "");
  }
  // The fallback labels are already in the verdict column above.
  if (report.ledger && report.ledger.length) lines.push(...renderLedger(report.ledger, { fallbacks: false }), "");
  if (report.independence) lines.push(...renderIndependence(report.independence), "");
  if (report.verification) lines.push(...renderVerification(report.verification), "");
  if (report.claims) lines.push(...renderClaims(report.claims), "");
  let bytes = Buffer.byteLength(lines.join("\n"));
  let omitted = 0, omittedShared = 0, omittedGaps = 0, omittedLeads = 0;
  const fits = (block) => {
    const size = Buffer.byteLength(block.join("\n")) + 1;
    if (bytes + size > MAX_REPORT_BYTES - 1000) return false;
    lines.push(...block); bytes += size; return true;
  };
  fits(["## Findings", "", "Findings are grouped by location. Distinct text and severity remain separate; grouping never changes an independent verdict.", ""]);
  for (const group of report.groups) {
    if (group.shared) {
      const block = [`### ${display(group.location, 2000).replace(/\n/g, " ")}`, "",
        ...group.shared.map((s) => `Same weakness reported by ${s.lenses.map((l) => display(l, 500)).join(", ")}: ${display(s.cwe)} ${display(s.name)}`), ""];
      const size = Buffer.byteLength(block.join("\n")) + 1;
      if (bytes + size > MAX_REPORT_BYTES - 1000) omittedShared++;
      else { lines.push(...block); bytes += size; }
    }
    for (const issue of group.issues) {
      const block = [`### ${display(group.location, 2000).replace(/\n/g, " ")}`, "", `**${display(issue.severity, 100)}** — ${issue.attributions.map((a) => display(a.lens, 500) + (a.count > 1 ? ` (${a.count} identical findings)` : "")).join(", ")}`, "",
        ...display(issue.detail).split("\n").map((l) => `> ${l}`), "", ...citationLines(issue.detail), "Fix:", "", ...display(issue.recommendation).split("\n").map((l) => `> ${l}`), ""];
      const size = Buffer.byteLength(block.join("\n")) + 1;
      if (bytes + size > MAX_REPORT_BYTES - 1000) { omitted++; continue; }
      lines.push(...block); bytes += size;
    }
  }
  if (!report.groups.length) lines.push("No parsed findings. See each lens verdict for missing or unreadable reviews.");
  // After the findings, so gap notes never spend the byte budget a finding needs.
  if (gaps.length) {
    fits(["", "## Evidence gap", "", "These findings say the reviewer could not check a claim. They keep their severity above; they are listed here so a gap is not read as evidence.", ""]);
    for (const g of gaps) if (!fits([`- ${one(g.lens, 500)} at <code>${encodeCode(String(g.location).slice(0, 2000))}</code>: ${display(g.label, 100)}`])) omittedGaps++;
  }
  if (leads.length) {
    fits(["", "## Leads from failed reviews", "", "Reported by an attempt that then failed. Leads are non-blocking and were never adjudicated; they are not findings. Re-run the lens to confirm them.", ""]);
    for (const l of leads) {
      const block = [`- ${one(l.lens, 500)}, reported as ${display(l.severity, 20)} at <code>${encodeCode(String(l.location).slice(0, 2000))}</code>`, "",
        ...display(l.detail).split("\n").map((x) => `  > ${x}`), "", "  Fix:", "", ...display(l.recommendation).split("\n").map((x) => `  > ${x}`), ""];
      if (!fits(block)) omittedLeads++;
    }
  }
  if (omittedGaps) lines.push(`${omittedGaps} evidence-gap note(s) omitted from this bounded display.`);
  if (omittedLeads) lines.push(`${omittedLeads} lead(s) omitted from this bounded display.`);
  if (omittedShared) lines.push(`${omittedShared} same-weakness note(s) omitted from this bounded display.`);
  if (omitted) lines.push(`${omitted} distinct finding(s) omitted from this bounded display. Read the original per-lens reviews for the complete findings.`);
  return lines.join("\n") + "\n";
}

// Attempt ledger (#213) as a collapsed table. A served-model mismatch is also
// stated outside the <details>, so collapsing never hides it. Missing cost
// reads "unknown", never 0. Every cell goes through display().
const MAX_LEDGER_ROWS = 200;
function renderLedger(attempts, { fallbacks = true } = {}) {
  const rows = (attempts || []).map(normalizeAttempt);
  if (!rows.length) return [];
  const t = summarizeLedger(rows);
  const cell = (v, n = 200) => (v === null || v === undefined || v === "" ? "unknown" : display(v, n).replace(/\n/g, " "));
  const usd = (c) => c.usd === null ? "unknown" : `${c.source === "estimate" ? "~" : ""}$${c.usd.toFixed(6)}`;
  const lines = [];
  // Outside the <details>, like a mismatch: a verdict from a fallback model is
  // not to be read as the first model's.
  const fb = fallbacks ? fallbackLabels(rows) : [];
  if (fb.length) lines.push("**The final review came from a fallback model:**", "", ...fb.map((f) => `- ${cell(f.lensName || f.lens, 500)}: ${cell(f.label, 1000)}`), "");
  if (t.mismatches) lines.push(`**Served model differs from the requested model in ${t.mismatches} attempt(s).** See the attempt ledger.`, "");
  lines.push("<details>", `<summary>Attempt ledger: ${t.attempts} attempt(s), ${t.failed} failed, cost ${usd(t.cost)} (${t.cost.source})${t.mismatches ? `, ${t.mismatches} served-model mismatch(es)` : ""}</summary>`, "",
    "| Lens | Attempt | Requested model | Served model | Match | Provider | Elapsed | Cost (USD) | Cost source | Outcome |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rows.slice(0, MAX_LEDGER_ROWS)) {
    const match = r.mismatch === true ? "**MISMATCH**" : r.mismatch === false ? "same" : "unknown";
    lines.push(`| ${cell(r.lensName || r.lens)} | ${r.attempt} | ${cell(r.requestedModel)} | ${cell(r.servedModels.join(", "))} | ${match} | ${cell(r.provider)} | ${r.elapsedMs === null ? "unknown" : `${r.elapsedMs} ms`} | ${usd(r.cost)} | ${r.cost.source} | ${cell(r.outcome, 50)} |`);
  }
  if (rows.length > MAX_LEDGER_ROWS) lines.push("", `${rows.length - MAX_LEDGER_ROWS} attempt(s) omitted from this bounded display.`);
  lines.push("", "Served model: what the provider reported answering (pi's `responseModel`). Cost: *reported* is the provider's billed cost; *estimate* is priced from pi's model catalogue; *unknown* means no cost was available. The upstream endpoint is not recorded by pi.", "", "</details>");
  return lines;
}

function citationLines(detail) {
  const lines = renderCitations(resolveCitations([detail]), display);
  return lines.length ? [...lines, ""] : [];
}

function writeLocalReport(outDir, entries, verdict, { ledger = null, independence = null, evidenceGaps = [], verification = null, claims = null } = {}) {
  const report = buildReport(entries, { verdict, ledger, independence, evidenceGaps, verification, claims, context: "Local review; original per-lens JSON is preserved beside this report." });
  writeOutput(path.join(outDir, "review-summary.json"), JSON.stringify(report, null, 2) + "\n");
  writeOutput(path.join(outDir, "review-summary.md"), renderReport(report));
}

module.exports = { buildReport, renderReport, renderLedger, parseReview, renderReview, writeLocalReport, MAX_REPORT_BYTES };
