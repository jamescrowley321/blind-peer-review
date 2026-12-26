#!/usr/bin/env node
// Harvest local blind-peer-review lens runs from Claude Code transcripts into a
// findings ledger. Read-only against ~/.claude/projects; writes one new dir.
//
//   node evals/insights/harvest-local.mjs --out <new-dir> [--projects ~/.claude/projects]
//
// A local lens run is a subagent whose meta.json names a `blind-peer-review:*`
// agent type. Its last assistant message is the review envelope
// (contracts/review.schema.json). The parent session supplies the outcome
// signal: whether the orchestrating session later edited the file a finding
// points at ("acted"), which is evidence, not ground truth.
//
// Output stays local: transcripts include private repositories, so the ledger
// is written outside the repository and never committed.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const WRITES = /\bsed\s+-i|>\s*[\w./-]+\.\w+|\bopen\([^)]*['"]w|write_text|writeFileSync|\bpatch\b|git\s+apply|\btee\b/;
const PATHLIKE = /[\w./-]+\.[A-Za-z]{1,5}\b/g;

export function readJsonl(path) {
  const out = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* torn final line of a live session */ }
  }
  return out;
}

const textOf = (content) => typeof content === "string"
  ? content
  : (content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");

/** Pull the review envelope out of a lens's final message; null if absent or malformed. */
export function parseEnvelope(text) {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/);
  const candidates = [fenced?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)].filter(Boolean);
  for (const c of candidates) {
    try {
      const j = JSON.parse(c);
      if (j && Array.isArray(j.findings)) return j;
    } catch { /* try next */ }
  }
  return null;
}

/** `src/a.ts:42` -> { file: "src/a.ts", line: 42 }. Tolerates ranges and missing lines. */
export function parseLocation(location) {
  const m = String(location ?? "").match(/^(.*?)(?::(\d+)(?:[-–]\d+)?)?$/);
  return { file: m?.[1]?.trim() || null, line: m?.[2] ? Number(m[2]) : null };
}

/** Did a later edit in the parent session touch this finding's file? */
export function actedOn(finding, edits, after) {
  const { file } = parseLocation(finding.location);
  if (!file || !after) return null;
  // Path-suffix match only: a bare basename match would credit an edit to
  // other/index.ts against a finding in src/a/index.ts.
  return edits.some((e) => e.at > after && (e.path === file || e.path.endsWith("/" + file)));
}

/**
 * Edits anywhere in the session tree: the orchestrator often delegates fixes to
 * implementer subagents, so the parent transcript alone undercounts.
 */
function sessionEdits(sessionFile) {
  const sub = join(sessionFile.replace(/\.jsonl$/, ""), "subagents");
  const files = [sessionFile, ...(existsSync(sub) ? readdirSync(sub).filter((f) => f.endsWith(".jsonl")).map((f) => join(sub, f)) : [])];
  const edits = [];
  let cwd = null, branch = null;
  for (const file of files) {
    if (!existsSync(file)) continue;
    for (const d of readJsonl(file)) {
    if (file === sessionFile) { cwd ??= d.cwd ?? null; branch ??= d.gitBranch ?? null; }
    const c = d.message?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b?.type === "tool_use" && EDIT_TOOLS.has(b.name)) {
        const path = b.input?.file_path ?? b.input?.notebook_path;
        if (path) edits.push({ path, at: d.timestamp, via: b.name });
      } else if (b?.type === "tool_use" && b.name === "Bash" && WRITES.test(b.input?.command ?? "")) {
        // Bash edits (sed -i, heredocs, python rewrites) are common in bypass mode.
        for (const path of (b.input.command.match(PATHLIKE) ?? [])) edits.push({ path, at: d.timestamp, via: "Bash" });
      }
    }
    }
  }
  return { edits, cwd, branch };
}

export function harvestRun(agentFile, meta, parent) {
  const lines = readJsonl(agentFile);
  const assistant = lines.filter((d) => d.type === "assistant");
  const last = assistant.at(-1);
  const envelope = parseEnvelope(textOf(last?.message?.content));
  const stamps = lines.map((d) => d.timestamp).filter(Boolean).sort();
  const usage = assistant.reduce((acc, d) => {
    const u = d.message?.usage ?? {};
    acc.input += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    acc.output += u.output_tokens ?? 0;
    return acc;
  }, { input: 0, output: 0 });
  const finishedAt = stamps.at(-1) ?? null;
  // One malformed finding (null, a bare string) must not abort the whole harvest.
  const raw = Array.isArray(envelope?.findings) ? envelope.findings : [];
  const good = raw.filter((f) => f && typeof f === "object" && !Array.isArray(f));
  return {
    source: "local",
    runId: basename(agentFile, ".jsonl"),
    session: basename(dirname(dirname(agentFile))),
    project: basename(dirname(dirname(dirname(agentFile)))),
    cwd: parent.cwd,
    branch: parent.branch,
    lens: meta.agentType.replace(/^blind-peer-review:/, ""),
    model: last?.message?.model ?? null,
    startedAt: stamps[0] ?? null,
    finishedAt,
    durationMs: stamps.length > 1 ? Date.parse(finishedAt) - Date.parse(stamps[0]) : null,
    toolCalls: assistant.flatMap((d) => d.message?.content ?? []).filter((b) => b?.type === "tool_use").length,
    usage,
    parsed: Boolean(envelope),
    skippedFindings: raw.length - good.length,
    findings: good.map((f) => ({
      severity: f.severity ?? null,
      location: f.location == null ? null : String(f.location),
      detail: String(f.detail ?? ""),
      recommendation: String(f.recommendation ?? ""),
      acted: actedOn(f, parent.edits, finishedAt),
    })),
  };
}

export function* lensRuns(projectsDir) {
  if (!existsSync(projectsDir)) return; // fresh machine: no transcripts yet
  for (const project of readdirSync(projectsDir)) {
    const pdir = join(projectsDir, project);
    if (!statSync(pdir).isDirectory()) continue;
    for (const session of readdirSync(pdir)) {
      const sub = join(pdir, session, "subagents");
      if (!existsSync(sub)) continue;
      for (const f of readdirSync(sub)) {
        if (!f.endsWith(".meta.json")) continue;
        let meta;
        try { meta = JSON.parse(readFileSync(join(sub, f), "utf8")); } catch { continue; }
        if (!String(meta.agentType ?? "").startsWith("blind-peer-review:")) continue;
        const agentFile = join(sub, f.replace(/\.meta\.json$/, ".jsonl"));
        if (existsSync(agentFile)) yield { agentFile, meta, sessionFile: join(pdir, `${session}.jsonl`) };
      }
    }
  }
}

export function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const out = arg("--out");
  if (!out) throw new Error("Use --out <new-dir>");
  if (existsSync(out)) throw new Error(`Refusing to overwrite ${out}; use a new directory`);
  const projects = resolve(arg("--projects") ?? join(homedir(), ".claude", "projects"));
  const parents = new Map();
  const runs = [];
  let failedRuns = 0;
  for (const { agentFile, meta, sessionFile } of lensRuns(projects)) {
    // One unreadable transcript is skipped and counted: transcripts expire, so
    // aborting the weekly harvest would lose every other run with it.
    try {
      if (!parents.has(sessionFile)) parents.set(sessionFile, sessionEdits(sessionFile));
      runs.push(harvestRun(agentFile, meta, parents.get(sessionFile)));
    } catch (e) {
      failedRuns++;
      console.error(`${agentFile}: skipped (${String(e.message).slice(0, 200)})`);
    }
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "local-runs.jsonl"), runs.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const summary = { runs: runs.length, parsed: runs.filter((r) => r.parsed).length, findings: runs.reduce((n, r) => n + r.findings.length, 0), skippedFindings: runs.reduce((n, r) => n + r.skippedFindings, 0), failedRuns, harvestedAt: new Date().toISOString() };
  writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
