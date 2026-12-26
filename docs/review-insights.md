# Review insights: harvesting review data to improve the review process

> **Scope.** How to collect every blind-peer-review finding the project has
> produced (in CI on pull requests and locally in Claude Code), measure which
> findings were worth raising, find recurring patterns, and turn those into
> changes to lenses, gates and the agents that write the code. `docs/evals.md`
> asks *is this lens right on a known fixture*. This document asks *what did the
> lenses actually do across real work, and what should change*.

## Why this exists

The eval suite measures lenses on a curated set of fixtures. Real use produces far
more evidence than that: thousands of findings, each followed by a fix, a
dismissal, a repeat, or a merge that went ahead anyway. That evidence answers
questions fixtures cannot:

- Which lenses produce findings that get fixed, and which produce findings that get ignored?
- Which severities are miscalibrated?
- Which defects do *our* coding agents keep writing (so they can be prevented upstream, not caught downstream)?
- What does each lens cost per finding that mattered?

## The pipeline

```
 Claude Code transcripts ──► harvest-local ──┐
 (~/.claude/projects)                        │      ┌──────────────┐
                                             ├────► │ findings     │──► classify ──► analyze ──► report.md
 GitHub PRs ──► corpus/harvest ──► ledger-github    │ ledger       │   (taxonomy)               metrics.json
               (frozen snapshots)  (+ git outcomes) └──────────────┘
```

| Stage | Script | Cost | Output |
|---|---|---|---|
| Harvest local | `evals/insights/harvest-local.mjs` | free, ~2 s | `local-runs.jsonl`: one row per lens subagent run, with findings, model, tokens, duration |
| Harvest GitHub | `evals/corpus/harvest.mjs` (existing) | free, GitHub API | frozen per-PR snapshots: review rounds, reviewed SHA, body at review time |
| Ledger + outcomes | `evals/insights/ledger-github.mjs` | free, one compare call per round (cached) | `github-findings.jsonl` with a git outcome per finding, `github-runs.jsonl` (CI cost), `github-prs.jsonl` (verdicts per round) |
| Classify | `evals/insights/classify.mjs` | Claude subscription, via `claude -p` | `labels.jsonl`: category, quality, severity fit, per finding id |
| Analyze | `evals/insights/analyze.mjs` | free | `metrics.json`, `report.md` |
| All of it | `evals/insights/run.mjs` | as above | `~/.local/share/review-insights/runs/<stamp>/` |

```bash
# A full cycle. The corpus config is the one evals/corpus/harvest.mjs uses, kept outside the repo.
node evals/insights/run.mjs --config ~/.config/review-corpus.json --classify-sample 600

# Local transcripts only (fast; good for a weekly archive run)
node evals/insights/run.mjs --skip-github
```

### What counts as a finding's outcome

Outcomes are **evidence, not ground truth**. Every report says which signal it is using.

| Outcome | Source | Meaning |
|---|---|---|
| `changed` | GitHub + git | The flagged lines (±5) changed between the reviewed head and the PR's final head. The finding was probably acted on. |
| `file_only` | GitHub + git | The file changed, but not near the flagged line. Ambiguous. |
| `untouched` | GitHub + git | The file didn't change after the review, even though later commits landed. Probably dismissed. |
| `reraised` | GitHub | The same lens raised a matching finding in a later round. It wasn't fixed (or the fix didn't satisfy the lens). |
| `final_unaddressed` | GitHub | Raised on the final head; nothing followed it. If the PR merged, the finding shipped unaddressed. |
| `unknown` | GitHub | No reviewed SHA, no location, a failed compare, a PR with more than 100 commits (the harvest's cap, so the final head isn't known), or a compare that hit GitHub's 300-file or 250-commit cap (flagged `compare_truncated`; a file past the cap would otherwise read as `untouched`). |
| `touched_weak` / `untouched_weak` | transcripts | Some later edit in the session tree mentioned the file. **Weak.** Agents edit through Bash as often as through Edit, and they delegate fixes, so this over- and under-counts. Never use it for decisions on its own. |

### The taxonomy (classify)

Each finding gets three labels from a frozen prompt (its hash is stored with every label, so a prompt change starts a new series):

- **category**: the defect class (logic, error_handling, concurrency, authn_authz, test_gap, docs_drift, ...). This says what our code gets wrong.
- **quality**: `actionable`, `restates_pass`, `speculative`, `out_of_scope`, `duplicate_of_lens`, `vague`. This says whether the lens did its job.
- **severity_fit**: `right`, `too_high`, `too_low`.

Acceptance-criterion passes reported as findings (`AC-n [PASS]: ...`) are labelled deterministically (`isAcPass`) and not sent to the model.

Run classification on a **deterministic sample** (`--sample N --seed S`) rather than everything; labelling the whole ledger needs an explicit `--all`. `--max-cost-usd` (default $10, also accepted by `run.mjs`) stops the run once the reported cost reaches the ceiling, and a run where any batch failed, including one that returned no valid labels, exits non-zero (rerun to resume). Ids already labelled are removed *before* the sample is drawn, so each cycle labels a full sample of new findings. Proportions stabilise at a few hundred labels, and the sample is reproducible. Labels accumulate in the archive, and reruns skip ids already labelled.

Before trusting the labels for a decision, hand-label 50 of them blind and measure agreement. This is the same discipline as `docs/superpowers/specs/2026-10-15-review-corpus-design.md` §5.

## Cadence

| When | What | Why |
|---|---|---|
| **Weekly** (cron or `/schedule`) | `run.mjs --skip-github` | Claude Code deletes transcripts after `cleanupPeriodDays` (default **30**). An unarchived month of local reviews is gone for good. The archive is cumulative and deduped by run id. |
| **Monthly** | full cycle with `--classify-sample 600` | Enough new PRs to move the numbers; the classification cost stays bounded. |
| **After any lens, gate or model change** | full cycle, then compare `metrics.json` with the previous run | That's how a change gets measured on real work, not only on fixtures. |

Raising `cleanupPeriodDays` in `~/.claude/settings.json` (to 365, say) is a cheap belt-and-braces fix. It's a user setting, so the pipeline doesn't change it.

## From metrics to proposals

The report produces numbers; these rules turn numbers into candidate changes. Each candidate is then **validated before it ships** (next section).

| Signal in the report | Threshold (starting point) | Candidate change |
|---|---|---|
| A lens's `restates_pass` share (`restatesPassPct`: its AC passes plus the labelled sample's restates_pass rate applied to the rest) | > 20% of its findings | Move passes out of `findings` into `summary` (persona and contract change). |
| A lens's GitHub *ignored %* (untouched + final_unaddressed + reraised) | > 60%, with `actionable` < 50% | Tighten that lens's reporting bar, or demote it from blocking. |
| A lens's *MUST addressed %* | < 25% | Its MUST FIX bar is miscalibrated. Check `severity_fit = too_high` and adjust the persona's severity rubric. |
| `reraised` share for NITPICKs | > 15% | NITPICKs nobody acts on. Stop re-posting unchanged NITPICKs on later rounds, or drop NITPICK from that lens. |
| A conditional lens's empty-run rate | > 60% | It mostly self-skips after spending a full agent run. Gate it before dispatch (path/diff heuristics; see #166). |
| One lens is the *last blocker* on many PRs, with a low addressed rate | top blocker, ignored > 60% | It blocks for reasons people override. Review what it blocks on (the policy lens's human-accountability rule was exactly this; it was dropped in #192). |
| *Merged while blocked* count rising | trend | The gate is being bypassed. Find out whether it's a false-positive lens or a process gap. |
| A defect category recurring as `actionable` in one project | top 3 per project | Prevent it upstream: add a rule to that repo's CLAUDE.md / agent prompts, a lint rule, or a test template. It's cheaper than catching it in review every time. |
| Cost per *addressed* MUST FIX for a lens | outlier vs other lenses | Try a cheaper model for that lens, or merge it into another lens. |

## Validating a proposal

A proposal is a hypothesis drawn from correlational data. Before it ships:

1. **Turn the evidence into fixtures.** Take the real findings behind the signal (both the noise you want gone and the real defects you must keep) and add them to `evals/fixtures/` as must-not-block / must-block cases, via the corpus slice process.
2. **Run the eval A/B** (`docs/evals.md`) on the changed persona against the current one. `falsePositiveRate` must not rise, and `mustBlockRecall` must not fall.
3. **Ship, then re-measure** with the next insights cycle. The metric that motivated the change should move, and the others should hold.

## Privacy

Transcripts and PRs include private repositories. Everything the pipeline writes goes to `~/.local/share/review-insights/`, never into this repository. GitHub harvesting here uses public sources only; private sources stay on the corpus pipeline's pseudonymised path. Classification sends finding text to Claude through the user's own Claude Code subscription, the same place the review itself ran. Don't commit reports that name private projects; summarise them first.

## Known limitations

- **Outcome is inferred.** A `changed` finding might have been fixed for another reason; an `untouched` one might have been wrong *or* deferred to a follow-up PR.
- **Local outcome is weak.** See the table above. The fix is to have the orchestrating session record its adjudication (fixed / dismissed + reason) in a machine-readable line, which would make local outcome as strong as GitHub's. That's a proposed change to `skills/check`.
- **Merges from the base branch.** The compare runs from the reviewed head to the final head, so when main is merged into the PR in between, files main changed can count as `changed` / `file_only`. Those rows carry the `merge_in_range` flag; filter on it when the addressed rate matters. (Compares cached before the flag existed don't record it.)
- **Some formats are recognised by their text alone.** Local per-lens posts, summary comments and lens JSON pastes have no fixed author, so anyone who can comment on a public PR can post text in those formats and it is counted. Each GitHub row records the comment's `author`; check it before acting on a surprising triage item. To exclude them, pass `--trusted-authors login1,login2` to `run.mjs` or `ledger-github.mjs`: only outputs from those logins and the CI apps (`github-actions`, `claude`) count, findings and verdicts alike, and the number dropped is printed. List your own login so your local per-lens posts still count.
- **Harvest gaps.** `evals/corpus/harvest.mjs` stops a repo on any API error and marks it `incomplete`. Re-run it for those repos.
- **Lens names drifted.** Historical names are folded via `LENS_ALIASES` in `ledger-github.mjs`. Add new aliases there when a lens is renamed.
