// One findings ledger over both sources, so every later stage reads one shape.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Malformed lines (a torn append after an interrupted run) are skipped with a warning, not fatal. */
export function readJsonl(path) {
  if (!existsSync(path)) return [];
  const out = [];
  readFileSync(path, "utf8").split("\n").forEach((l, i) => {
    if (!l.trim()) return;
    try { out.push(JSON.parse(l)); } catch { console.error(`${path}:${i + 1}: skipping malformed line`); }
  });
  return out;
}

const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** Stable id: same finding, same id, across reruns of the harvest. */
export const findingId = (f) => hash([f.source, f.scope, f.round ?? "", f.lens, f.severity, f.location ?? "", f.detail.slice(0, 200)].join("|"));

/** AC passes rendered as findings ("AC-2 [PASS]: …") are reports, not defects. */
export const isAcPass = (f) => f.lens === "acceptance" && /^\W*AC[-\s]?\d+[a-z]?\s*\[?\s*PASS\b/i.test(f.detail);

export function loadLedger({ local, github }) {
  const rows = [];
  let skipped = 0;
  for (const run of local ? readJsonl(join(local, "local-runs.jsonl")) : []) {
    // Archived runs predate harvest-time filtering: skip and count bad findings.
    const findings = Array.isArray(run?.findings) ? run.findings : [];
    if (run?.findings != null && !Array.isArray(run.findings)) skipped++;
    for (const f of findings) {
      if (!f || typeof f !== "object" || typeof f.detail !== "string") { skipped++; continue; }
      rows.push({
        source: "local",
        scope: `${run.project}/${run.session}/${run.runId}`,
        project: run.project,
        lens: run.lens,
        model: run.model,
        at: run.finishedAt,
        severity: f.severity,
        location: f.location,
        detail: f.detail,
        recommendation: f.recommendation,
        // Transcript edit matching over- and under-counts (Bash edits, delegated
        // fixes); kept as a weak signal only. GitHub's git outcome is the strong one.
        outcome: f.acted === true ? "touched_weak" : f.acted === false ? "untouched_weak" : "unknown",
      });
    }
  }
  for (const f of github ? readJsonl(join(github, "github-findings.jsonl")) : []) {
    if (!f || typeof f !== "object" || typeof f.detail !== "string") { skipped++; continue; }
    rows.push({
      source: "github",
      scope: `${f.repo}#${f.pr}`,
      project: f.repo,
      round: f.round,
      rounds: f.rounds,
      prState: f.prState,
      lens: f.lens ?? "unknown",
      at: f.reviewedAt,
      severity: f.severity,
      location: f.location,
      detail: f.detail,
      recommendation: f.recommendation,
      outcome: f.outcome,
      author: f.author ?? null,
      flags: f.flags ?? [],
    });
  }
  if (skipped) console.error(`ledger: skipped ${skipped} malformed findings`);
  for (const r of rows) {
    r.id = findingId(r);
    r.acPass = isAcPass(r);
  }
  return rows;
}
