# evals/insights — review-insights pipeline

Harvest every blind-peer-review finding (CI on PRs + local Claude Code runs), link
each to an outcome, label it, and report what to change. The process, the metric
definitions and the decision rules live in [`docs/review-insights.md`](../../docs/review-insights.md).

```bash
node evals/insights/run.mjs --config ~/.config/review-corpus.json --classify-sample 600
node evals/insights/run.mjs --skip-github          # weekly local archive run
node --test evals/insights/insights.test.mjs
```

| File | Stage |
|---|---|
| `harvest-local.mjs` | lens subagent runs from `~/.claude/projects` → `local-runs.jsonl` |
| `ledger-github.mjs` | `evals/corpus/harvest.mjs` snapshots → findings + git outcomes + CI cost + verdicts |
| `lib/ledger.mjs` | one ledger shape over both sources; stable finding ids; AC-pass detection |
| `classify.mjs` | taxonomy labels via headless `claude -p` (subscription, no tools, no persistence) |
| `analyze.mjs` | `metrics.json` + `report.md` |
| `run.mjs` | the whole cycle, with a cumulative local archive under `~/.local/share/review-insights/` |

Outputs never go in the repository: they include private sources.
