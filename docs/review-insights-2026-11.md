# Review insights — first cycle, November 2026

> First run of the process in [`review-insights.md`](review-insights.md). This
> page uses **public GitHub data only**: blind-peer-review, codecite,
> identity-model and identity-stack. Local Claude Code runs were harvested too,
> but they mostly come from private repositories, so their results stay local
> (see Privacy in the process doc).

## The data

| | |
|---|---|
| PRs scanned / with review output | 1,353 / 497 |
| Findings (deduped across inline, JSON, rendered and markdown copies) | 5,573: 672 MUST FIX · 2,178 SHOULD FIX · 2,709 NITPICK · 14 posted with a non-standard severity (8 PASS, 4 PARTIAL, 2 SCOPE CREEP) |
| Window | 2026-03-27 → 2026-11-28 |
| Cycle run | `runs/2026-11-28-first` in the local archive (not committed); GitHub sources filtered to `visibility: public` by `run.mjs` |
| Labelled with the taxonomy (deterministic sample, Sonnet via `claude -p`) | 447 public findings |
| Harvest gaps | codecite stopped at 68 PRs after a network error (re-run needed) |

Outcome rates below count only findings that **more commits followed**, so a
single-round PR (where nothing *could* change) is not read as "ignored".

## What the data says

### 1. 15% of all findings are acceptance-criterion passes

823 of 5,573 findings are `AC-n [PASS]: verified at …` lines. The persona asks
for them: `lenses/acceptance.md:50` maps **PASS → NITPICK**. 40% of acceptance
NITPICKs are re-raised on every later round (740 followed findings), because a
passing AC passes again. The classifier labels 40% of the acceptance lens's
findings `restates_pass`. Every consumer then filters them back out (the ralph
loop prompts already carry "an Acceptance Criteria NITPICK that only restates a
pass needs nothing").

### 2. Cold Read is the noisy blocker; Edge Cases is the reliable one

| Lens | MUST FIX followed by commits | lines changed | file untouched | actionable (labelled) | speculative |
|---|---|---|---|---|---|
| Edge Cases | 29 | **45%** | **7%** | 71% | 20% |
| Red Team | 30 | 33% | 23% | 33% | 37% |
| Cold Read | 71 | 24% | **44%** | 63% | 20% |
| Policy | 43 | 19% | 42% | 64% | 0% |

- Cold Read is the only blocker on **28 PRs that merged anyway**, and accounts
  for **86 of the 198** merged-but-unaddressed MUST FIX findings.
- Sampled Cold Read MUST FIXes that shipped are a mix of false positives (for
  example, a prompt-injection flag on a PR whose content *is* prompt text, a case the
  contract already exempts) and what look like **real escaped defects** (for
  example, identity-stack#211 maps any non-`enabled` Descope status to inactive;
  identity-model#433 calls the signing step outside the `try`).
- Edge Cases requires a concrete `Trigger` and `Consequence`, and tags blocking
  findings `[CRASH]` / `[DATA]`. Cold Read requires neither.

### 3. MUST FIX is inflated, according to the classifier

The classifier judged **54 of 68** labelled public MUST FIXes `too_high`.
Treat this as a lead, not a fact: it is one model's judgement, from the same
family that wrote most of the code, and it hasn't been hand-calibrated. It is
consistent with the outcome data (#2) and with how often merges override the gate (#4).

### 4. The gate is overridden on 115 merged PRs, and policy caused most of it

- **115** PRs merged with a blocking verdict on their final round. **64** of
  them were blocked by policy alone; another 28 by Cold Read alone.
- Policy was the **last blocker on 95 PRs**, more than any other lens.
  **55 of its 73 MUST FIXes** were the human-accountability rule, which #192
  removed. The data supports that decision. The next cycle should show the
  policy last-blocker count collapse; if it doesn't, the remaining rules need the same look.

### 5. Speculative findings cluster in the context-hungry lenses

Red Team (37%), OWASP Web (36%) and OWASP LLM (30%) have the highest
`speculative` shares: findings that hinge on code the lens could not see. The
shared contract already says "where a finding depends on code outside the diff …
say so and lower the severity". The labels suggest the lenses say so but
don't lower the severity.

### 6. Findings repeat across rounds

592 findings were re-raised in a later round. For blocking findings that is
correct; for unchanged NITPICKs and SHOULD FIXes it's noise that grows with
every round. 18 PRs went 6+ rounds.

### 7. The data format itself loses information

1,700 findings (30%) can't be attributed to a lens, mostly from summary
comments where lens names appear only in prose. 30% of those are labelled
`vague`. Seven distinct posting formats have accumulated (rendered reviews,
inline comments, JSON comments, `@claude` job summaries, ralph pastes,
local per-lens posts, multilayer triage summaries).

### 8. What our code gets wrong, by repo (actionable findings, small samples)

| Repo | Top categories |
|---|---|
| identity-stack | authn_authz (10), error_handling (9), docs_drift (8) |
| identity-model | test_gap (17), error_handling (7), docs_drift (5) |
| codecite | logic (12), input_validation_injection (5), docs_drift (5) |
| blind-peer-review | config_deploy (10), logic (9), input_validation_injection (8) |

## Proposals, ranked by expected value per effort

Each is a hypothesis. Validate it with eval fixtures before it ships, and
re-measure in the next cycle (see "Validating a proposal" in the process doc).

| # | Change | Evidence | Validate with | Metric to watch |
|---|---|---|---|---|
| 1 | **Acceptance lens: stop emitting PASS as findings.** Put the pass tally in `summary` (`"AC-1–AC-4 pass; AC-5 partial"`); keep FAIL / PARTIAL / UNVERIFIED as findings. One-line persona change at `lenses/acceptance.md:50`. | #1 | Existing acceptance fixtures (FAIL/PARTIAL must still block); add a must-not-block fixture asserting zero findings when every AC passes | AC-pass share → ~0; acceptance re-raise rate |
| 2 | **Hand-triage the 198-item queue**, Cold Read first. Each item becomes a must-not-block fixture (false positive) or a follow-up issue (escaped defect). This also calibrates the classifier. | #2, #3 | n/a, this *is* the ground truth | % false positive vs escaped, per lens |
| 3 | **Give Cold Read Edge Cases' evidence bar for MUST FIX**: a concrete trigger and consequence, or it's SHOULD FIX. | #2 | Fixtures from step 2 (both kinds); `falsePositiveRate` must stay 0 and `mustBlockRecall` must not drop | Cold Read MUST untouched % (44% now); merged-while-blocked-by-Cold-Read (28) |
| 4 | **Enforce the outside-the-diff rule** in Red Team / OWASP lenses: a finding whose `detail` says the relevant code wasn't visible can't be MUST FIX. Persona text, plus a check in adjudication that flags (doesn't silently demote) violations. | #5 | Speculative fixtures from step 2 | `speculative` share; MUST too-high share |
| 5 | **Emit a machine-readable block in every posted review** (a hidden `<!-- bpr:findings {…} -->` JSON payload with lens, severity, location, finding id), on every harness. Harvesting becomes exact, and finding ids make cross-round tracking reliable. | #7 | Contract test that every renderer emits the block | Unattributed findings → 0 |
| 6 | **Don't re-post unchanged non-blocking findings on later rounds**; report "N still open from round k" instead. Depends on #5's ids. | #6 | Multi-round fixture | Re-raised NITPICK/SHOULD FIX count |
| 7 | **Record local adjudication.** `skills/check` writes one JSON line per finding (fixed / dismissed + reason) when the session acts on it. Local outcome then becomes as strong as the GitHub git signal. | process doc, Known limitations | Skill eval | Local findings with a recorded outcome |
| 8 | **Prevent recurring categories upstream.** Add each repo's top 2–3 categories to its CLAUDE.md / implementer prompts as explicit checks (for example, identity-model: "every new public function gets a failing-first test"). Cheaper than catching it in review. | #8 | Next cycle | That category's share in that repo |
| 9 | **Measure #192.** No change needed; confirm in the next cycle. | #4 | n/a | Policy last-blocker count (95 now) |

## Operational follow-ups

- **Schedule the weekly local archive run** (`run.mjs --skip-github`). Local
  transcripts only reach back to 2026-10-29 because Claude Code deletes them
  after `cleanupPeriodDays` (default 30). Consider raising that setting.
- **Re-run the codecite harvest** to close the gap.
- **Hand-label 50 classifier outputs** before the next cycle relies on
  `severity_fit` / `quality`.
