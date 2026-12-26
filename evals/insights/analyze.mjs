#!/usr/bin/env node
// Turn the findings ledger (+ optional labels) into metrics and a markdown report.
// Offline, free, re-runnable.
//
//   node evals/insights/analyze.mjs --local <dir> --github <dir> [--labels <labels.jsonl>] --out <new-dir>
//
// Writes metrics.json (for dashboards / diffing between runs), report.md and
// triage.jsonl (merged MUST FIX findings nobody addressed, to be hand-triaged).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadLedger, readJsonl } from "./lib/ledger.mjs";

const SEVS = ["MUST FIX", "SHOULD FIX", "NITPICK"];
const pct = (a, b) => (b ? Math.round((100 * a) / b) : null);
const count = (xs, key) => xs.reduce((m, x) => { const k = typeof key === "function" ? key(x) : x[key]; m[k] = (m[k] ?? 0) + 1; return m; }, {});
const group = (xs, key) => xs.reduce((m, x) => { (m[x[key]] ??= []).push(x); return m; }, {});

/** Addressed = the flagged code changed afterwards. Ignored = nothing changed, or it came back. */
const ADDRESSED = new Set(["changed"]);
const IGNORED = new Set(["untouched", "final_unaddressed", "reraised"]);
const FOLLOWED = new Set(["changed", "file_only", "untouched", "reraised"]);
// Exact match: a substring test would also hit "NON-BLOCKING" or "UNBLOCKED".
export const blocked = (v) => /^(BLOCK|FAILED|FAIL|REQUEST_CHANGES|CHANGES_REQUESTED)$/i.test(String(v ?? "").trim());

/**
 * MUST FIX findings on merged PRs that nothing addressed. Each one is either a
 * false positive (→ must-not-block eval fixture) or an escaped defect (→ issue).
 */
export function triageQueue(rows) {
  return rows
    .filter((r) => r.source === "github" && r.prState === "merged" && r.severity === "MUST FIX" && ["untouched", "final_unaddressed"].includes(r.outcome) && !r.acPass)
    .map((r) => ({ id: r.id, pr: r.scope, lens: r.lens, author: r.author ?? null, location: r.location, detail: r.detail.slice(0, 400), quality: r.quality ?? null, severityFit: r.severityFit ?? null, verdict: null /* fill: false_positive | escaped_defect | deferred */ }));
}

export function metrics({ rows, labels, localRuns, githubRuns, prs }) {
  const byId = new Map(labels.map((l) => [l.id, l]));
  for (const r of rows) Object.assign(r, byId.has(r.id) ? { category: byId.get(r.id).category, quality: byId.get(r.id).quality, severityFit: byId.get(r.id).severity_fit } : {});

  const lenses = Object.entries(group(rows, "lens")).map(([lens, fs]) => {
    const gh = fs.filter((f) => f.source === "github");
    const labelled = fs.filter((f) => f.quality);
    const runs = localRuns.filter((r) => r.lens === lens);
    // restates_pass share of ALL the lens's findings, stratified: AC passes are
    // restates_pass by definition (isAcPass; classify skips them), and the
    // classifier's restates_pass rate on the labelled sample stands in for the
    // rest. With no labelled non-pass findings, only the AC passes count.
    const acPass = fs.filter((f) => f.acPass).length;
    const sampled = labelled.filter((f) => !f.acPass);
    const sampledRate = sampled.length ? sampled.filter((f) => f.quality === "restates_pass").length / sampled.length : 0;
    return {
      lens,
      findings: fs.length,
      bySeverity: Object.fromEntries(SEVS.map((s) => [s, fs.filter((f) => f.severity === s).length])),
      acPassShare: pct(acPass, fs.length),
      restatesPassPct: pct(acPass + sampledRate * (fs.length - acPass), fs.length),
      github: {
        findings: gh.length,
        addressedPct: pct(gh.filter((f) => ADDRESSED.has(f.outcome)).length, gh.length),
        ignoredPct: pct(gh.filter((f) => IGNORED.has(f.outcome)).length, gh.length),
        mustFixAddressedPct: pct(gh.filter((f) => f.severity === "MUST FIX" && ADDRESSED.has(f.outcome)).length, gh.filter((f) => f.severity === "MUST FIX").length),
        reraisedPct: pct(gh.filter((f) => f.outcome === "reraised").length, gh.length),
        // Fairer: only findings that more commits followed, so single-round PRs
        // (where nothing could change) don't read as "ignored".
        followed: Object.fromEntries(SEVS.map((s) => {
          const xs = gh.filter((f) => f.severity === s && FOLLOWED.has(f.outcome));
          return [s, { n: xs.length, changedPct: pct(xs.filter((f) => f.outcome === "changed").length, xs.length), untouchedPct: pct(xs.filter((f) => f.outcome === "untouched").length, xs.length) }];
        })),
      },
      labelled: labelled.length,
      actionablePct: pct(labelled.filter((f) => f.quality === "actionable").length, labelled.length),
      quality: count(labelled, "quality"),
      severityTooHighPct: pct(labelled.filter((f) => f.severityFit === "too_high").length, labelled.length),
      local: {
        runs: runs.length,
        emptyRunPct: pct(runs.filter((r) => r.parsed && !r.findings.length).length, runs.length),
        unparsed: runs.filter((r) => !r.parsed).length,
        avgSeconds: runs.length ? Math.round(runs.reduce((n, r) => n + (r.durationMs ?? 0), 0) / runs.length / 1000) : null,
        avgInputTokens: runs.length ? Math.round(runs.reduce((n, r) => n + r.usage.input, 0) / runs.length) : null,
      },
      ci: {
        runs: githubRuns.filter((r) => r.lens === lens).length,
        costUsd: +githubRuns.filter((r) => r.lens === lens).reduce((n, r) => n + r.costUsd, 0).toFixed(2),
      },
    };
  }).sort((a, b) => b.findings - a.findings);

  const labelled = rows.filter((r) => r.category);
  const categories = Object.entries(count(labelled, "category")).sort((a, b) => b[1] - a[1]);
  const categoriesByProject = Object.fromEntries(Object.entries(group(labelled.filter((r) => r.quality === "actionable"), "project"))
    .map(([p, fs]) => [p, Object.entries(count(fs, "category")).sort((a, b) => b[1] - a[1]).slice(0, 5)]));

  // PR process: rounds to a clean verdict, and which lens is the last blocker.
  const prStats = prs.map((p) => {
    const blocking = p.rounds.map((r) => Object.entries(r.verdicts).filter(([, v]) => blocked(v)).map(([l]) => l));
    return { ...p, roundCount: p.rounds.length, blockedRounds: blocking.filter((b) => b.length).length, lastBlockers: blocking.filter((b) => b.length).at(-1) ?? [] };
  });
  const roundHist = count(prStats, (p) => (p.roundCount >= 6 ? "6+" : String(p.roundCount)));
  const lastBlocker = count(prStats.flatMap((p) => p.lastBlockers), (x) => x);
  const mergedWhileBlocked = prStats.filter((p) => p.state === "merged" && p.rounds.length && Object.values(p.rounds.at(-1).verdicts).some(blocked));

  const triageRows = triageQueue(rows);
  return {
    triageRows,
    triage: triageRows.length,
    generatedAt: new Date().toISOString(),
    totals: {
      findings: rows.length,
      bySource: count(rows, "source"),
      bySeverity: count(rows, "severity"),
      acPass: rows.filter((r) => r.acPass).length,
      labelled: labelled.length,
      localRuns: localRuns.length,
      ciCostedRuns: githubRuns.length,
      ciCostUsd: +githubRuns.reduce((n, r) => n + r.costUsd, 0).toFixed(2),
      prs: prs.length,
      window: { from: rows.map((r) => r.at).filter(Boolean).sort()[0] ?? null, to: rows.map((r) => r.at).filter(Boolean).sort().at(-1) ?? null },
    },
    outcomes: count(rows.filter((r) => r.source === "github"), "outcome"),
    lenses,
    categories,
    categoriesByProject,
    process: {
      roundHist,
      lastBlocker,
      mergedWhileBlocked: mergedWhileBlocked.map((p) => `${p.repo}#${p.pr}`),
      mergedWhileBlockedBy: count(mergedWhileBlocked, (p) => Object.entries(p.rounds.at(-1).verdicts).filter(([, v]) => blocked(v)).map(([l]) => l).sort().join("+")),
    },
    labelQuality: {
      mustFix: { n: labelled.filter((r) => r.severity === "MUST FIX").length, tooHighPct: pct(labelled.filter((r) => r.severity === "MUST FIX" && r.severityFit === "too_high").length, labelled.filter((r) => r.severity === "MUST FIX").length) },
      bySource: Object.fromEntries(Object.entries(group(labelled, "source")).map(([k, xs]) => [k, { n: xs.length, actionablePct: pct(xs.filter((r) => r.quality === "actionable").length, xs.length) }])),
    },
  };
}

export function report(m) {
  const L = [];
  const t = m.totals;
  L.push(`# Code review insights`, "", `Generated ${m.generatedAt}. Window ${t.window.from?.slice(0, 10) ?? "?"} → ${t.window.to?.slice(0, 10) ?? "?"}.`, "");
  L.push(`- **${t.findings}** findings (${Object.entries(t.bySource).map(([k, v]) => `${v} ${k}`).join(", ")}), ${t.prs} PRs, ${t.localRuns} local lens runs`);
  L.push(`- Severity: ${SEVS.map((s) => `${t.bySeverity[s] ?? 0} ${s}`).join(" · ")}`);
  L.push(`- **${t.acPass}** (${pct(t.acPass, t.findings)}%) are acceptance-criterion *passes* reported as findings`);
  L.push(`- Visible CI spend: $${t.ciCostUsd} over ${t.ciCostedRuns} costed lens runs`);
  L.push(`- ${t.labelled} findings labelled with the taxonomy`, "");
  L.push(`## Per lens`, "", "| Lens | Findings | MUST/SHOULD/NIT | AC-pass % | Restates-pass % | GH addressed % | GH ignored % | MUST addressed % | Re-raised % | Actionable % (labelled) | Severity too high % | Empty local runs % | Avg s | CI $ |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const l of m.lenses) {
    const s = l.bySeverity;
    L.push(`| ${l.lens} | ${l.findings} | ${s["MUST FIX"]}/${s["SHOULD FIX"]}/${s.NITPICK} | ${l.acPassShare ?? "–"} | ${l.restatesPassPct ?? "–"} | ${l.github.addressedPct ?? "–"} | ${l.github.ignoredPct ?? "–"} | ${l.github.mustFixAddressedPct ?? "–"} | ${l.github.reraisedPct ?? "–"} | ${l.actionablePct ?? "–"} (${l.labelled}) | ${l.severityTooHighPct ?? "–"} | ${l.local.emptyRunPct ?? "–"} | ${l.local.avgSeconds ?? "–"} | ${l.ci.costUsd || "–"} |`);
  }
  L.push("", `## When more commits followed (GitHub)`, "", "| Lens | MUST n · changed % · untouched % | SHOULD n · changed % · untouched % | NIT n · changed % · untouched % |", "|---|---|---|---|");
  for (const l of m.lenses) {
    const c = (s) => { const x = l.github.followed[s]; return x.n ? `${x.n} · ${x.changedPct} · ${x.untouchedPct}` : "–"; };
    L.push(`| ${l.lens} | ${c("MUST FIX")} | ${c("SHOULD FIX")} | ${c("NITPICK")} |`);
  }
  if (m.labelQuality.mustFix.n) L.push("", `Labelled MUST FIX judged *too high* by the classifier: ${m.labelQuality.mustFix.tooHighPct}% of ${m.labelQuality.mustFix.n} (unvalidated until hand-calibrated).`);
  L.push("", `## GitHub outcomes`, "", ...Object.entries(m.outcomes).sort((a, b) => b[1] - a[1]).map(([k, v]) => `- ${k}: ${v}`));
  L.push("", `## Defect categories (labelled)`, "", ...m.categories.map(([k, v]) => `- ${k}: ${v}`));
  L.push("", `## Top actionable categories by project`, "");
  for (const [p, cs] of Object.entries(m.categoriesByProject)) L.push(`- **${p}**: ${cs.map(([k, v]) => `${k} (${v})`).join(", ")}`);
  L.push("", `## PR process`, "", `Rounds per PR: ${Object.entries(m.process.roundHist).sort().map(([k, v]) => `${k}: ${v}`).join(" · ")}`, "");
  L.push(`Last blocking lens: ${Object.entries(m.process.lastBlocker).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} (${v})`).join(", ") || "none"}`, "");
  L.push(`Merged with a blocking verdict on the final round: ${m.process.mergedWhileBlocked.length} (${Object.entries(m.process.mergedWhileBlockedBy).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join(", ")})`, "");
  L.push(`Triage queue (merged MUST FIX nobody addressed): ${m.triage} findings → triage.jsonl`, "");
  return L.join("\n") + "\n";
}

function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const out = arg("--out");
  if (!out) throw new Error("Use --out <new-dir>");
  if (existsSync(out)) throw new Error(`Refusing to overwrite ${out}; use a new directory`);
  const local = arg("--local"), github = arg("--github");
  const m = metrics({
    rows: loadLedger({ local, github }),
    labels: arg("--labels") ? readJsonl(arg("--labels")) : [],
    localRuns: local ? readJsonl(join(local, "local-runs.jsonl")) : [],
    githubRuns: github ? readJsonl(join(github, "github-runs.jsonl")) : [],
    prs: github ? readJsonl(join(github, "github-prs.jsonl")) : [],
  });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "triage.jsonl"), m.triageRows.map((r) => JSON.stringify(r)).join("\n") + (m.triageRows.length ? "\n" : ""));
  delete m.triageRows;
  writeFileSync(join(out, "metrics.json"), JSON.stringify(m, null, 2) + "\n");
  writeFileSync(join(out, "report.md"), report(m));
  console.log(join(out, "report.md"));
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
