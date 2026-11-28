#!/usr/bin/env node
// One-command review-insights cycle: harvest → ledger → (classify) → analyze.
//
//   node evals/insights/run.mjs --config <corpus-config.json> [--home <dir>] [--classify-sample N] [--skip-github]
//
// --config is the review-corpus config (evals/corpus/harvest.mjs), kept outside
// the repo. --home (default ~/.local/share/review-insights) holds everything:
//
//   <home>/archive/local-runs.jsonl   cumulative local lens runs, keyed by runId.
//                                     Claude Code deletes transcripts after
//                                     cleanupPeriodDays (30 by default), so this
//                                     archive is the only durable copy.
//   <home>/archive/labels.jsonl       cumulative classifications (resumable).
//   <home>/runs/<stamp>/              this cycle's harvest, ledger and report.
//
// Nothing here writes to the repository; outputs include private sources.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readJsonl } from "./lib/ledger.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const node = (script, args) => execFileSync(process.execPath, [join(HERE, script), ...args], { stdio: ["ignore", "inherit", "inherit"] });

/**
 * Fold a fresh local harvest into the archive, keyed by runId. A run harvested
 * while it was still in progress is replaced when a later harvest sees it finish
 * later; otherwise the archived copy wins (its transcript may since be deleted).
 * Returns how many runs were added or updated. Always leaves the archive file in place.
 */
export function mergeArchive(archiveFile, freshFile) {
  const rows = new Map(readJsonl(archiveFile).map((r) => [r.runId, r]));
  let changed = 0;
  for (const r of readJsonl(freshFile)) {
    const old = rows.get(r.runId);
    if (!old || String(r.finishedAt ?? "") > String(old.finishedAt ?? "")) { rows.set(r.runId, r); changed++; }
  }
  if (changed || !existsSync(archiveFile)) {
    const tmp = `${archiveFile}.tmp`;
    writeFileSync(tmp, [...rows.values()].map((r) => JSON.stringify(r)).join("\n") + (rows.size ? "\n" : ""));
    renameSync(tmp, archiveFile);
  }
  return changed;
}

function main(argv) {
  const arg = (k, d = null) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const home = arg("--home", join(homedir(), ".local", "share", "review-insights"));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const run = join(home, "runs", stamp);
  const archive = join(home, "archive");
  mkdirSync(archive, { recursive: true });
  mkdirSync(run, { recursive: true });

  console.error("1/4 harvest local transcripts");
  node("harvest-local.mjs", ["--out", join(run, "local-fresh")]);
  const added = mergeArchive(join(archive, "local-runs.jsonl"), join(run, "local-fresh", "local-runs.jsonl"));
  mkdirSync(join(run, "local"), { recursive: true });
  writeFileSync(join(run, "local", "local-runs.jsonl"), readFileSync(join(archive, "local-runs.jsonl")));
  console.error(`   ${added} local runs added or updated in the archive`);

  let github = null;
  if (!argv.includes("--skip-github")) {
    const config = arg("--config");
    if (!config) throw new Error("Use --config <corpus-config.json> or --skip-github");
    console.error("2/4 harvest GitHub PRs (evals/corpus/harvest.mjs)");
    // Redirect every source's output into this run so the corpus config stays untouched.
    const cfg = JSON.parse(readFileSync(config, "utf8"));
    const cycleConfig = join(run, "corpus-config.json");
    writeFileSync(cycleConfig, JSON.stringify({ ...cfg, sources: cfg.sources.filter((s) => s.visibility === "public").map((s) => ({ ...s, out: join(run, "harvest", s.name) })) }));
    execFileSync(process.execPath, [join(HERE, "..", "corpus", "harvest.mjs"), "--config", cycleConfig], { stdio: ["ignore", "inherit", "inherit"] });
    console.error("3/4 build GitHub ledger and git outcomes");
    const sources = JSON.parse(readFileSync(cycleConfig, "utf8")).sources;
    // One public source (one owner) per cycle; the ledger names repos owner/name.
    if (sources.length !== 1) throw new Error(`expected exactly one public source, got ${sources.length}`);
    github = join(run, "github");
    node("ledger-github.mjs", ["--harvest", sources[0].out, "--out", github, "--repo-owner", sources[0].owner, "--cache", join(archive, "compare-cache")]);
  }

  const sample = arg("--classify-sample");
  if (sample) {
    console.error(`   classify a ${sample}-finding sample (Claude subscription, headless)`);
    node("classify.mjs", ["--local", join(run, "local"), ...(github ? ["--github", github] : []), "--out", join(archive, "labels.jsonl"), "--sample", sample]);
  }

  console.error("4/4 analyze");
  node("analyze.mjs", ["--local", join(run, "local"), ...(github ? ["--github", github] : []), ...(existsSync(join(archive, "labels.jsonl")) ? ["--labels", join(archive, "labels.jsonl")] : []), "--out", join(run, "analysis")]);
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
