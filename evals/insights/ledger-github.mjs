#!/usr/bin/env node
// Normalize review-corpus harvest snapshots (evals/corpus/harvest.mjs output)
// into the findings ledger, and link each finding to a git outcome.
//
//   node evals/insights/ledger-github.mjs --harvest <dir> --out <new-dir> --repo-owner <owner> [--cache <dir>] [--no-git]
//        [--trusted-authors login1,login2]
//
// Outcome per finding (evidence, not ground truth):
//   changed    the flagged lines (±WINDOW) changed between the reviewed head and
//              the PR's final head: the finding was probably addressed.
//   file_only  the file changed, but not near the flagged line.
//   untouched  the file did not change after the review.
//   reraised   the same lens raised a matching finding in a later round.
//   final_unaddressed  raised on the PR's final head; nothing followed it.
//   unknown    no reviewed SHA, no location, the compare failed, the
//              commit list was truncated (final head not known), or the
//              compare hit GitHub's 300-file / 250-commit cap (compare_truncated).
// --trusted-authors keeps only outputs from the listed logins plus the CI bots
// (TRUSTED_BOTS); the count of dropped outputs is printed.
// A round whose compare range contains a merge commit is flagged merge_in_range.
// Compare results are cached under <out>/compare-cache so reruns are free.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const WINDOW = 5;

/** Lens names drifted across releases; fold them to the current id. */
export const LENS_ALIASES = [
  [/^(cold read|blind hunter)/i, "cold_read"],
  [/^edge case/i, "edge_case"],
  [/^acceptance/i, "acceptance"],
  [/^(security review|sentinel|security auditor)/i, "security"],
  [/^(red team|viper)/i, "red_team"],
  [/^(policy|compliance)/i, "policy"],
  [/^owasp web/i, "owasp_web"],
  [/^owasp (genai|llm)/i, "owasp_llm"],
];
export const canonicalLens = (name) => {
  if (!name) return null;
  for (const [re, id] of LENS_ALIASES) if (re.test(name.trim())) return id;
  return "other";
};

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Decode HTML entities in ONE pass. Chained replaces double-unescape: `&#38;lt;`
 * would become `&lt;` and then `<`, so text would not round-trip.
 */
export const decode = (s) => String(s ?? "").replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (m, dec, hex, name) => {
  if (name) return ENTITIES[name.toLowerCase()];
  const code = dec ? Number(dec) : parseInt(hex, 16);
  return code <= 0x10ffff ? String.fromCodePoint(code) : m;
});

const SEV = /\[(MUST FIX|SHOULD FIX|NITPICK)\]/;

/** `[SEV] detail\n\nFix: rec` inline comment body. */
export function parseInline(body) {
  const m = decode(body).match(/^\s*\[(MUST FIX|SHOULD FIX|NITPICK)\]\s*([\s\S]*)$/);
  if (!m) return null;
  const [detail, recommendation = ""] = m[2].split(/\n\s*Fix:\s*/);
  return { severity: m[1], detail: detail.trim(), recommendation: recommendation.trim() };
}

/** `- [SEV] <code>loc</code> — detail` lines from a rendered lens review. */
export function parseRendered(body) {
  const out = [];
  for (const line of decode(body).split("\n")) {
    const m = line.match(/^\s*[-*]\s*\[(MUST FIX|SHOULD FIX|NITPICK)\]\s*(?:<code>([^<]*)<\/code>|`([^`]*)`)?\s*[—–-]?\s*(.*)$/);
    if (m) out.push({ severity: m[1], location: (m[2] ?? m[3] ?? "").trim() || null, detail: m[4].trim(), recommendation: "" });
  }
  return out;
}

/**
 * Older and hand-posted formats: severity comes from a heading (`### MUST FIX`,
 * `#### SHOULD FIX`) or a bold tag (`- **SHOULD FIX** \`loc\` — detail`), and the
 * finding is the bullet or bold item under it. Covers local per-lens posts, the
 * ralph lens pastes and the multilayer triage summaries.
 */
export function parseMarkdownFindings(body) {
  const out = [];
  let sev = null;
  let cur = null;
  let lens = null; // set by a lens-named heading in multi-lens bodies
  const flush = () => { if (cur?.detail) out.push(lens && !cur.lens ? { ...cur, lens } : cur); cur = null; };
  const codeLoc = (s) => {
    // Prefer `path:line`, then something path-shaped; `ast.Name` is not a file.
    const cands = [...s.matchAll(/`([^`\s]+\.[A-Za-z0-9]+(?::\d+(?:-\d+)?)?)`/g)].map((m) => m[1]);
    return cands.find((c) => /:\d+/.test(c)) ?? cands.find((c) => c.includes("/")) ?? null;
  };
  for (const raw of decode(body).split("\n")) {
    const line = raw.trimEnd();
    const h = line.match(/^#{2,6}\s*(?:\*\*)?(MUST FIX|SHOULD FIX|NITPICK|NITPICKS?)\b/i);
    if (h) { flush(); sev = h[1].toUpperCase().startsWith("NIT") ? "NITPICK" : h[1].toUpperCase(); continue; }
    if (/^#{1,6}\s/.test(line)) {
      flush(); sev = null;
      const name = line.replace(/^#+\s*/, "").replace(/\*\*/g, "").replace(/^(?:Review:|Blind peer review\s*—)\s*/i, "").trim();
      // A heading that names no lens ends the previous lens's section.
      lens = canonicalLens(name) !== "other" ? name : null;
      continue;
    }
    const tagged = line.match(/^\s*[-*]\s*\*\*(MUST FIX|SHOULD FIX|NITPICK)\*\*\s*(.*)$/i);
    if (tagged) { flush(); cur = { severity: tagged[1].toUpperCase(), location: codeLoc(tagged[2]), detail: tagged[2].replace(/^`[^`]*`\s*[—–-]?\s*/, "").trim(), recommendation: "" }; continue; }
    if (!sev) { if (cur && /^\s+→/.test(line)) cur.recommendation = line.replace(/^\s+→\s*/, ""); continue; }
    const item = line.match(/^\s*(?:[-*]\s+(?!\*\*(?:File|Issue|Fix|Trigger|Consequence)\*\*)|\*\*\[[A-Z]\d+\]\s*)(.*)$/);
    const field = line.match(/^\s*[-*]\s*\*\*(File|Issue|Fix)\*\*:\s*(.*)$/);
    if (field && cur) {
      if (field[1] === "File") cur.location ??= codeLoc(field[2]) ?? field[2].replace(/`/g, "").trim();
      if (field[1] === "Issue") cur.detail = `${cur.detail} ${field[2]}`.trim();
      if (field[1] === "Fix") cur.recommendation = field[2].trim();
      continue;
    }
    if (item && /^\s*[-*]\s/.test(line) && raw.match(/^\s*/)[0].length <= 1 && !/^(?:\*\*)?(?:Fix|Evidence|Recommendation|Note|Files?|Location)\b/i.test(item[1])) {
      flush();
      const text = item[1];
      cur = { severity: sev, location: codeLoc(text), detail: text.replace(/^\[?`[^`]*`\]?\s*[—–-]?\s*/, "").trim(), recommendation: "" };
    } else if (/^\s*\*\*\[[A-Z]\d+\]/.test(line)) {
      flush();
      cur = { severity: sev, location: codeLoc(line), detail: line.replace(/\*\*/g, "").replace(/^\s*\[[A-Z]\d+\]\s*/, "").trim(), recommendation: "" };
    }
  }
  flush();
  return out;
}

/** A lens named inside a summary finding: `**Edge Cases**: …` or `(Edge Cases, \`f:1\`)`. */
export function findingLens(detail) {
  const text = String(detail);
  const cands = [text.match(/^\*\*([^*]+)\*\*\s*[:(,]/)?.[1], ...[...text.matchAll(/\(([A-Z][A-Za-z &/]+?)(?:,|\s*\))/g)].map((m) => m[1])];
  return cands.find((c) => c && canonicalLens(c) !== "other") ?? null;
}

/** Model / time / tokens / cost from the pi action footer, when present. */
export function parseFooter(body) {
  const m = decode(body).match(/Model:\s*([^|]+)\|\s*Time:\s*([\d.]+)s\s*\|\s*Tokens:\s*([\d.]+)([KM]?)\s*\|\s*Cost:\s*\$([\d.]+)/);
  if (!m) return null;
  const mult = { "": 1, K: 1e3, M: 1e6 }[m[4]];
  return { model: m[1].trim(), seconds: Number(m[2]), tokens: Math.round(Number(m[3]) * mult), costUsd: Number(m[5]) };
}

const fingerprint = (f) => `${(f.location ?? "").split(":")[0]}|${f.detail.toLowerCase().replace(/[^a-z0-9 ]/g, "").split(/\s+/).slice(0, 10).join(" ")}`;
const topicKey = (lens, f) => `${lens}|${(f.location ?? "").split(":")[0]}|${f.detail.toLowerCase().match(/[a-z_]{6,}/g)?.slice(0, 4).join(" ") ?? ""}`;

/** One ledger row per distinct finding in a review round. */
export function roundFindings(round) {
  const seen = new Set();
  const rows = [];
  const add = (lens, f, via, author) => {
    const lensId = canonicalLens(lens);
    const key = `${lensId}|${fingerprint(f)}`;
    if (seen.has(key) || !f.detail) return;
    seen.add(key);
    rows.push({ lens: lensId, lensName: lens, via, author: author ?? null, ...f });
  };
  // Most structured first, so duplicates resolve to the richest copy.
  for (const o of round.outputs) {
    if (o.kind === "inline") {
      const p = parseInline(o.body);
      if (p) add(o.lens, { ...p, location: o.path ? `${o.path}${o.line ? `:${o.line}` : ""}` : null }, "inline", o.author);
    }
  }
  for (const o of round.outputs) {
    for (const f of o.findings ?? []) add(o.lens ?? f.lens, { severity: f.severity, location: f.location ?? null, detail: decode(f.detail ?? ""), recommendation: decode(f.recommendation ?? "") }, "json", o.author);
  }
  for (const o of round.outputs) {
    if (o.kind === "inline") continue;
    const lens = o.lens ?? decode(o.body).match(/^##\s+(.+)$/m)?.[1];
    for (const f of parseRendered(o.body)) add(lens, f, "rendered", o.author);
  }
  for (const o of round.outputs) {
    if (o.kind === "inline" || o.findings) continue;
    const body = decode(o.body);
    const heading = body.match(/^#{2,3}\s+(?:Review:\s*|Blind peer review\s*—\s*)(.+)$/m)?.[1] ?? null;
    const outputLens = o.lens ?? (canonicalLens(heading) !== "other" ? heading : null);
    for (const { lens: sectionLens, ...f } of parseMarkdownFindings(body)) add(findingLens(f.detail) ?? sectionLens ?? outputLens, f, "markdown", o.author);
  }
  return rows;
}

/** Per-lens verdicts in a round, from structured fields or the summary table. */
export function roundVerdicts(round) {
  const v = {};
  for (const o of round.outputs) {
    if (o.lens && o.verdict && o.kind !== "inline") v[canonicalLens(o.lens)] = o.verdict;
    for (const lv of o.lensVerdicts ?? []) if (lv.lens) v[canonicalLens(lv.lens)] ??= lv.verdict ?? lv.result ?? null;
  }
  return v;
}

/** Hunks of a unified patch as old-side line ranges. */
export function oldRanges(patch) {
  const out = [];
  for (const m of String(patch ?? "").matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
    const start = Number(m[1]);
    out.push([start, start + Math.max(Number(m[2] ?? 1), 1) - 1]);
  }
  return out;
}

export function outcomeFor(finding, compare) {
  if (!compare) return "unknown";
  const [file, lineStr] = String(finding.location ?? "").split(":");
  if (!file) return "unknown";
  const hit = compare.find((c) => c.filename === file || c.filename.endsWith("/" + file) || c.previous_filename === file);
  if (!hit) return "untouched";
  const line = Number.parseInt(lineStr, 10); // "12-15" → 12, not NaN
  if (!line || !hit.patch) return "file_only";
  return oldRanges(hit.patch).some(([a, b]) => line >= a - WINDOW && line <= b + WINDOW) ? "changed" : "file_only";
}

// GitHub's compare API lists at most 300 files and 250 commits, unpaginated.
export const COMPARE_FILE_CAP = 300;

/**
 * A compare that hit a cap: a flagged file past it would read as `untouched`,
 * and a merge commit past it would hide from merge_in_range. Older cache
 * entries are a bare file list, so their length is the only evidence.
 */
export function compareTruncated(cmp) {
  if (!cmp) return false;
  const files = Array.isArray(cmp) ? cmp : cmp.files ?? [];
  if (cmp.truncated || files.length >= COMPARE_FILE_CAP) return true;
  return Number.isFinite(cmp.totalCommits) && Number.isFinite(cmp.commits) && cmp.commits < cmp.totalCommits;
}

const COMPARE_JQ = "{files: [.files[] | {filename, previous_filename, patch}], merged: any(.commits[]; (.parents | length) > 1), commits: (.commits | length), totalCommits: .total_commits}";
const ghCompare = (repo, base, head) => execFileSync("gh", ["api", `repos/${repo}/compare/${base}...${head}`, "--jq", COMPARE_JQ], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] });

/** A cache entry, or null when it is missing or unreadable (a torn write is a miss, not a crash). */
function readCache(path) {
  if (!existsSync(path)) return null;
  try {
    const cached = JSON.parse(readFileSync(path, "utf8"));
    return cached && typeof cached === "object" ? cached : null;
  } catch {
    return null;
  }
}

/**
 * Files changed between two SHAs, cached by SHA pair (compares are immutable).
 * `run` is the gh call, injectable for tests. A failure is never cached; a
 * success is written to a temp file and renamed, so an interrupted run cannot
 * leave a half-written entry behind.
 */
export function compareFiles(repo, base, head, cacheDir, { run = ghCompare } = {}) {
  const path = join(cacheDir, `${repo.replace("/", "__")}__${base.slice(0, 12)}__${head.slice(0, 12)}.json`);
  const cached = readCache(path);
  if (cached) return cached;
  let files = null;
  try {
    // `merged`: a merge commit in the range means files from the base branch
    // can show up as changed, so outcomes for that round are flagged.
    files = JSON.parse(run(repo, base, head));
    if (!files || typeof files !== "object") return null;
  } catch {
    return null; // transient (network, rate limit) or gone (force-pushed SHA): never cache a failure
  }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(files));
  renameSync(tmp, path);
  return files;
}

// CI pipelines post as these apps; the corpus format detectors already require them.
export const TRUSTED_BOTS = ["github-actions", "claude"];
const login = (author) => String(author ?? "").replace(/\[bot\]$/, "").toLowerCase();

/** `--trusted-authors a,b` → Set of lowercased logins; null when the flag is absent. */
export function parseTrustedAuthors(value) {
  if (value == null) return null;
  const names = String(value).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!names.length) throw new Error("--trusted-authors needs at least one login");
  return new Set(names);
}

/**
 * With `trustedAuthors`, only outputs posted by a listed login or a CI bot
 * count: anyone can comment on a public PR, and a fake findings list or
 * verdict table would otherwise feed the metrics that decide lens demotion.
 * Without it every output counts (the historical behaviour).
 */
export function snapshotRows(snapshot, { repo, compare = () => null, trustedAuthors = null }) {
  const rows = [];
  const runs = [];
  let untrustedOutputs = 0;
  if (trustedAuthors) {
    const ok = (o) => TRUSTED_BOTS.includes(login(o.author)) || trustedAuthors.has(login(o.author));
    snapshot = { ...snapshot, rounds: snapshot.rounds.map((r) => {
      const outputs = r.outputs.filter(ok);
      untrustedOutputs += r.outputs.length - outputs.length;
      return { ...r, outputs };
    }) };
  }
  // The harvest fetches at most 100 commits; past that the last one is not the head.
  const finalHead = snapshot.flags?.includes("commits_truncated") ? null : snapshot.commits?.at(-1) ?? null;
  const rounds = [...snapshot.rounds].sort((a, b) => String(a.reviewedAt).localeCompare(String(b.reviewedAt)));
  const later = rounds.map((_, i) => new Set(rounds.slice(i + 1).flatMap((r) => roundFindings(r).map((f) => topicKey(f.lens, f)))));
  rounds.forEach((round, i) => {
    // [] = reviewed the final head (nothing followed); null = can't tell (no SHA).
    const cmp = !round.headSha || !finalHead ? null : round.headSha === finalHead ? [] : compare(repo, round.headSha, finalHead);
    // Older cache entries are a bare file list; newer ones also say whether the range has a merge.
    // A capped compare can't say a file was untouched: the whole round is unknown.
    const truncated = compareTruncated(cmp);
    const files = truncated ? null : Array.isArray(cmp) || cmp === null ? cmp : cmp.files;
    const flags = [...(round.flags ?? []), ...(cmp?.merged ? ["merge_in_range"] : []), ...(truncated ? ["compare_truncated"] : [])];
    for (const o of round.outputs) {
      const footer = o.kind !== "inline" ? parseFooter(o.body) : null;
      if (footer) runs.push({ source: "github", repo, pr: snapshot.number, round: i, lens: canonicalLens(o.lens), ...footer, at: o.createdAt });
    }
    for (const f of roundFindings(round)) {
      const reraised = later[i].has(topicKey(f.lens, f));
      rows.push({
        source: "github",
        repo,
        pr: snapshot.number,
        prState: snapshot.mergedAt ? "merged" : snapshot.state?.toLowerCase(),
        round: i,
        rounds: rounds.length,
        finalRound: i === rounds.length - 1,
        reviewedAt: round.reviewedAt,
        headSha: round.headSha,
        flags,
        ...f,
        // A finding in the last round was never followed by more commits: if the
        // PR merged anyway, it shipped unaddressed (overridden or a false positive).
        outcome: reraised ? "reraised" : files && files.length === 0 ? "final_unaddressed" : outcomeFor(f, files),
      });
    }
  });
  const verdicts = rounds.map((r) => ({ round: r.reviewedAt, headSha: r.headSha, verdicts: roundVerdicts(r) }));
  return { rows, runs, verdicts, untrustedOutputs };
}

function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const harvest = arg("--harvest"), out = arg("--out");
  const owner = arg("--repo-owner");
  if (!harvest || !out || !owner) throw new Error("Use --harvest <dir> --out <new-dir> --repo-owner <owner>");
  if (existsSync(out)) throw new Error(`Refusing to overwrite ${out}; use a new directory`);
  // Compares are immutable (SHA to SHA), so a shared cache makes reruns free.
  const cache = arg("--cache") ?? join(out, "compare-cache");
  mkdirSync(out, { recursive: true });
  mkdirSync(cache, { recursive: true });
  const git = !argv.includes("--no-git");
  const trustedAuthors = parseTrustedAuthors(arg("--trusted-authors"));
  const all = { rows: [], runs: [], prs: [], untrustedOutputs: 0 };
  for (const file of readdirSync(harvest).filter((f) => f.endsWith(".json")).sort()) {
    const snapshot = JSON.parse(readFileSync(join(harvest, file), "utf8"));
    if (!Array.isArray(snapshot.rounds)) continue;
    const repoName = file.replace(/-\d+\.json$/, "");
    const repo = `${owner}/${repoName}`;
    const { rows, runs, verdicts, untrustedOutputs } = snapshotRows(snapshot, { repo, trustedAuthors, compare: git ? (r, b, h) => compareFiles(r, b, h, cache) : () => null });
    all.untrustedOutputs += untrustedOutputs;
    all.rows.push(...rows);
    all.runs.push(...runs);
    all.prs.push({ repo, pr: snapshot.number, state: snapshot.mergedAt ? "merged" : snapshot.state?.toLowerCase(), createdAt: snapshot.createdAt, mergedAt: snapshot.mergedAt, rounds: verdicts });
  }
  const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
  writeFileSync(join(out, "github-findings.jsonl"), jsonl(all.rows));
  writeFileSync(join(out, "github-runs.jsonl"), jsonl(all.runs));
  writeFileSync(join(out, "github-prs.jsonl"), jsonl(all.prs));
  return { prs: all.prs.length, findings: all.rows.length, costedRuns: all.runs.length, compareTruncated: all.rows.filter((r) => r.flags.includes("compare_truncated")).length, ...(trustedAuthors ? { untrustedOutputsDropped: all.untrustedOutputs } : {}) };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
