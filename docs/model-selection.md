# Choosing the model a lens runs on

> **Scope.** How to pick the model behind `blind-peer-review`'s lenses, what to
> measure, what it costs, and the results of four measured rounds. The action
> takes any OpenRouter slug via `model:`; this is the reference for deciding
> which one.
>
> **Method & honesty note.** Pricing and capability flags are read from the
> OpenRouter `/api/v1/models` catalogue (access date **2026-09-13**) and are
> reproducible — every figure below can be re-derived from that endpoint. Token
> volumes come from this project's own lens runs, cited inline. **Review-quality
> rankings come only from `evals/run.mjs` scores, never from impression.** Where
> a model is untested, it is listed as a candidate and labelled untested rather
> than ranked. That distinction is the whole point of this document: the first
> version of this analysis was written from impression, and two of its three
> conclusions did not survive being checked.

---

## 1. Why this needs measuring rather than arguing

Lens quality is easy to have opinions about and hard to be right about. Two
examples from a real triage of this action's output, both of which looked like
model failures and were not:

- **"The acceptance lens emits findings that are just passes."** It does, because
  `lenses/acceptance.md` instructs exactly that: `PASS → NITPICK (a one-line
  "AC-n [PASS]: verified at file:line" confirmation)`. Prompt, not model.
- **"The lens missed three stale docstrings that contradicted the PR."** Those
  lines were not in the diff. The lenses are diff-only by design, so the model
  was structurally unable to see them. Architecture, not model.

What did survive checking, on the same sample: a lens reporting a PR description
as *"missing the required AI-provenance disclosure"* when the description plainly
contained one, then reaching the opposite (correct) conclusion 21 minutes later
on the identical commit. Same input, two answers, one wrong.

The lesson is not "that model is bad." It is that **three of four confident
quality claims were wrong**, and the two instruments that settle such claims
already exist in this repo.

## 2. What actually decides it

`evals/lib/scorecard.mjs` encodes the thresholds a lens set must clear:

```js
mustBlockRecall:   0.8    // fraction of must-block fixtures that block unanimously
jsonValidity:      0.95   // fraction of reps whose output the action could parse
falsePositiveRate: 0      // ANY must-not-block fixture that blocked, in ANY rep
```

`falsePositiveRate: 0` is the one to weight hardest. A lens that blocks a clean
PR does not merely waste a review — it trains the team to route around the gate,
and a gate people route around is worse than no gate. The fixture set includes
cases built for exactly that failure (`acceptance_absent_claim_is_false`,
`acceptance_requirement_invented`, `acceptance_config_not_overread`).

Three properties are hard requirements before quality is even worth scoring:

| Requirement | Why |
|---|---|
| **Tool calling** | `submit_findings_tool` defaults to `true`; the provider validates the findings schema before delivery. Without it a lens falls back to message-only JSON — historically the largest source of failed lens jobs. |
| **Context ≥ 128k** | `diff_max_bytes` defaults to 204800 (~50k tokens), plus persona, shared contract, and the PR thread. |
| **Availability on OpenRouter** | `provider` defaults to `openrouter`. A slug the catalogue does not serve fails the job, not the review. |
| **A ZDR endpoint, if your account requires one** | See below. This one is not in the catalogue. |

### The two filters you cannot read from the catalogue

**Zero-Data-Retention.** If your OpenRouter account enforces ZDR, a model whose
providers all retain data is **unavailable to you**, and nothing in
`/api/v1/models` says so. `/api/v1/models/{slug}/endpoints` does not carry a retention field either.
You find out by calling it:

```
FATAL: OpenRouter 404 for model "z-ai/glm-5.3":
  "0 endpoints out of 1 requested are available matching your guardrail
   restrictions and data policy. We removed them for the following reasons:
   ZDR violation (account settings): 1 endpoint excluded"
```

**Allowed providers.** The second, found the same way. An OpenRouter account can
restrict which providers it will route to at all, and a model served only by
excluded providers is unavailable no matter what the catalogue says:

```
FATAL: OpenRouter 404 for model "x-ai/grok-4.3":
  "No allowed providers are available for the selected model. Providers serving
   x-ai/grok-4.3-20260430: xai, but your account's allowed-providers setting
   permits only: meta, azure, google-vertex, nvidia, openai, mistral, anthropic,
   cloudflare, amazon-bedrock, google-ai-studio, ..."
```

`moonshotai/kimi-k3` failed this one, `z-ai/glm-5.3` the ZDR one. **Three of
eight candidates in the second comparison were never runnable**, from a list
built entirely on catalogue metadata — and the two rejections are different
settings with different fixes, so the message is worth reading rather than
filing under "unavailable".

The practical consequence for a comparison: **include the candidates anyway.** A
blocked model fails in the call phase within seconds and costs nothing, and the
failure is the answer. Filling availability in empirically is more honest than
predicting it — and both settings are account-specific, so no static list is
correct for two readers.

Of 445 catalogue models, **377 support tool calling** and **362 of those clear
128k context** — so these filters exclude little, and any model failing them is
disqualified regardless of how good it is.

## 3. Running the comparison

```bash
# Locally, with your own key — no repo secret involved
export OPENROUTER_API_KEY=...
node evals/run.mjs --full --model anthropic/claude-sonnet-5 --reps 3

# Or in CI, on main only (the live layer refuses other refs by design)
gh workflow run evals.yml --ref main \
  -f set=full -f model=<slug> -f reps=3 -f max_tokens=24000 -f concurrency=8
```

Each run uploads `lens-eval-scorecard-<run_id>` containing `evals/baseline/scorecard.md`
and `baseline.json`.

Dispatch the whole candidate list at once: the concurrency group carries
`inputs.model`, so the runs no longer displace one another (they did until #64 —
GitHub keeps one *pending* run per group, so a fan-out sharing a group silently
dropped all but two and yielded a comparison with holes in it that looked
complete).

> **Read the scorecard header before the scores.** It records the model and the
> ceiling the run actually used. Those come from the plan `compose` wrote, not
> from what you typed, and the one time they disagreed the whole comparison was
> a ceiling nobody asked for (§5). A phase now refuses a setting it cannot apply
> (#72), but the header is what confirms the run you got is the run you meant.

## 4. What a review costs

Grounded in this project's own telemetry rather than a guess. Lens runs on
`jamescrowley321/identity-model` (2026-09-13, `google/gemini-2.5-pro`) reported
**24.0K–56.9K tokens per lens at $0.03–$0.09**, mean ≈35K. The model below is
therefore **33k in / 2.5k out, × 8 lenses per push**; reasoning tokens bill as
output, so the second column assumes 10k out.

| | | $/M in / out | $/push | $/push (10k out) |
|---|---|---|---|---|
| **Current default** | `google/gemini-2.5-pro` | 1.25 / 10.00 | **$0.53** | $1.13 |

**Frontier judgment**

| Model | ctx | $/M in / out | $/push | $/push (10k out) |
|---|---|---|---|---|
| `openai/gpt-6-astra` | 1050k | 10.00 / 50.00 | $3.64 | $6.64 |
| `anthropic/claude-opus-5` | 1000k | 5.00 / 25.00 | $1.82 | $3.32 |
| `moonshotai/kimi-k3` | 1048k | 2.65 / 13.28 | $0.96 | $1.76 |
| `anthropic/claude-sonnet-5` | 1000k | 2.00 / 10.00 | $0.73 | $1.33 |
| `openai/gpt-5.6-sol-pro` | 1050k | 2.00 / 10.00 | $0.73 | $1.33 |
| `x-ai/grok-4.6` | 500k | 2.00 / 6.00 | $0.65 | $1.01 |
| `google/gemini-3.5-flash` | 1048k | 1.50 / 9.00 | $0.58 | $1.12 |

**Strong value**

| Model | ctx | $/M in / out | $/push | $/push (10k out) |
|---|---|---|---|---|
| `x-ai/grok-4.3` | 1000k | 1.25 / 2.50 | $0.38 | $0.53 |
| `z-ai/glm-5.3` | 1310k | 1.09 / 3.43 | $0.36 | $0.56 |
| `google/gemini-3.8-flash` | 1048k | 0.75 / 3.75 | $0.27 | $0.50 |
| `moonshotai/kimi-k2.7-code` | 262k | 0.71 / 3.50 | $0.26 | $0.47 |
| `z-ai/glm-5.2` | 1048k | 0.60 / 2.00 | $0.20 | $0.32 |
| `moonshotai/kimi-k2-thinking` | 262k | 0.60 / 2.50 | $0.21 | $0.36 |
| `minimax/minimax-m3` | 1048k | 0.30 / 1.20 | $0.10 | $0.18 |
| `openai/gpt-5.6-luna-pro` | 1050k | 0.20 / 1.20 | $0.08 | $0.15 |

**Cheap — viable for mechanical lenses (see §7)**

| Model | ctx | $/M in / out | $/push |
|---|---|---|---|
| `mistralai/devstral-2512` | 262k | 0.40 / 2.00 | $0.15 |
| `google/gemini-3.5-flash-lite` | 1048k | 0.30 / 2.50 | $0.13 |
| `z-ai/glm-5.3-flash` | 1310k | 0.15 / 0.50 | $0.05 |
| `deepseek/deepseek-v4.1-flash` | 1048k | 0.15 / 0.60 | $0.05 |
| `qwen/qwen3.8-flash` | 1000k | 0.15 / 0.47 | $0.05 |
| `tencent/hy3` | 262k | 0.08 / 0.33 | $0.03 |
| `z-ai/glm-4.7-flash` | 200k | 0.06 / 0.40 | $0.02 |
| `deepseek/deepseek-v4-flash` | 1048k | 0.05 / 0.09 | $0.01 |
| `inception/mercury-2.5` | 260k | 0.04 / 0.15 | $0.01 |

All of the above support tool calling. `mistralai/devstral-2512` is the only
entry with **no reasoning support** — relevant for the judgment lenses, less so
for mechanical ones.

Note that **the current default is not cheap for what it is**:
`gemini-2.5-pro`'s $10/M output is priced like a frontier model while its
per-token input is not, so at $0.53/push it sits above every model in the Strong
value tier while scoring below the best of them (§5).

Every model in the Frontier judgment table costs *more* per push than the default
— $0.58 to $3.64 against $0.53 — so moving up-tier is a real spend increase, and
on this project's evidence it has not bought anything. **The measured winner,
`google/gemini-3.8-flash`, is in the Strong value tier at $0.27/push: half the
default's cost and the only clean scorecard in four rounds.**

> [!WARNING]
> **Set `max_tokens` before comparing reasoning models.** Reasoning tokens bill
> against the same ceiling as the reply, so a reasoning model can spend it
> thinking and run out mid-JSON. The action cannot parse a truncated response,
> an unparseable response cannot block, and recall therefore collapses as a
> *consequence* of truncation — the model scores as catastrophically bad at
> review when the measurement was bad instead. `scorecard.mjs` says so when it
> detects it ("a HARNESS limit, not a lens failure"), and the scorecard header
> records the ceiling each run used. Read that line first — it is the line that
> would have caught the dispatched-but-never-applied ceiling in §5 on the day it
> happened.
>
> The detector earns its keep and bounds its own importance: it fired on 6
> fixture-reps at 8000 and none at 24000 (§5). Raising the ceiling removes this
> failure mode completely — and changes almost nothing else, so do it to make the
> measurement valid, not to make a model score better.

## 5. Results

Six rounds. **Round three is the first that ran at the ceiling it was dispatched
at** — rounds one and two silently ran every call at 8000 (#72). Round four
widened the field. Round five is void and is reported here because how it failed
is worth more than what it "measured".

### The result

| Model | Violations (per run) | must-not-block FP | JSON validity | stability | provider errors | $/push |
|---|---|---|---|---|---|---|
| **`google/gemini-3.8-flash`** | **0, 0, 3** | **0% every lens, every run** | 67–100% | 92–100% | **0/41** | **0.27** |
| `z-ai/glm-5.2` | 2, 3 | **0% every lens, every run** | 88–100% | 92–100% | 0/41 | 0.20 |
| `openai/gpt-6-astra` | 3 | 11% acceptance, 50% cold_read | 97–100% | 100% | 0/41 | 3.64 |
| `google/gemini-2.5-pro` *(incumbent)* | 2, 3, 5 | **50% cold_read, every run** | 89–100% | 86–100% | 0/41 | 0.53 |
| `openai/gpt-5.6-luna-pro` | 14 | 22% acceptance, 50% cold_read | 88–100% | 85% | 20/41 | — |
| `anthropic/claude-sonnet-5` | 16 | 11% acceptance | 21–83% | 33% | 0/41 | — |
| `moonshotai/kimi-k2-thinking` | 17 | 22% acceptance, 100% cold_read | 91–100% | 0% | 12/41 | — |

**Read the first column as a range, not a score.** `gemini-3.8-flash` was run
three times: 0, 3, 0. All three were clean at the provider, so that spread is the
model, not infrastructure — the middle run lost `acceptance` recall to 75% and
`owasp_llm` to 0% with JSON validity at 67%.

An earlier version of this section reported that model's first run alone and
called it "the only clean scorecard in four rounds". §6 says a clean sweep is
exactly the kind of result a single run can flatter, and that is what had
happened. The correction is recorded rather than quietly edited, because the
methodology is the point of this document.

What survives the replication is the ranking, on the axis §6 says to rank on:

- **False-positive rate replicated for every model, in every run.**
  `gemini-3.8-flash` and `glm-5.2` at 0% on every lens; the incumbent at a steady
  50% `cold_read`; `gpt-6-astra` and `kimi` consistently false-positive.
- **Violation counts and recall did not replicate**, for anyone.

So the decision is between the two models with a reproducible 0% false-positive
rate, and against an incumbent with a reproducible 50% one.
`gemini-3.8-flash` is the only model measured to score **0 violations at all**,
and it did so in two of three runs; `glm-5.2` has never scored 0 but has never
scored worse than 3. On this evidence they are close, and both are clearly better
than the incumbent.

**`google/gemini-3.8-flash` is the default** on the strength of the median, the
fact that it is the only model to reach 0, and this: the incumbent's defect is a
training cutoff predating 2026, which makes it read current dates and identifiers
in a diff as fabricated — it has issued a `MUST FIX` against a real, current CVE
on that basis. That failure mode is structural and is fixed by a later model in
the same family. `glm-5.2` at $0.20/push remains the value pick and a defensible
alternative.

### Availability is an account setting, and it dominates

Round four dispatched eight candidates chosen purely on catalogue metadata
(tool calling, ≥128k context). **Six were unavailable**, in seconds, at no cost:

| Model | Rejected by | Detail |
|---|---|---|
| `z-ai/glm-5.3-flash` | **ZDR** | 1 endpoint excluded |
| `deepseek/deepseek-v4-pro-0813` | **ZDR** | 1 endpoint excluded |
| `anthropic/claude-fable-5.1` | **ZDR** | 4 endpoints excluded |
| `anthropic/claude-fable-5` | **ZDR** | (round five) |
| `qwen/qwen3.8-max-0902` | allowed-providers | served only by `alibaba` |
| `x-ai/grok-4.6` | allowed-providers | served only by `xai` |
| `nvidia/nemotron-3.5-lightning` | allowed-providers | served by `darkbloom, phala, deepinfra, coreweave` |

The last row is the trap: the slug is `nvidia/` and `nvidia` **is** on the
account's allow-list, but **the vendor prefix in a slug is not the serving
provider**. No amount of catalogue reading predicts that. Note also that ZDR is
per-model, not per-vendor — `claude-sonnet-5` ran fine while both Fable builds
were excluded.

This is why §2 says dispatch the candidates anyway. A blocked model answers in
seconds and bills nothing; a predicted one answers never.

### Round five: void, and instructive

Nine dispatches (`claude-opus-5`, `claude-opus-4.8`, `claude-fable-5`,
`gpt-6-astra-pro`, `gpt-5.6-terra-pro`, `gemini-3.7-flash`,
`mistral-medium-3-5`, and two `glm-5.2` repeats) ran **after the account's
monthly credit cap was exhausted** by rounds three and four. Every call returned
**402** (credits) or **429** (rate limit).

The glm-5.2 repeat is the control that proves it: the same model that scores **3
violations** scored **16**, with all 41 fixtures reporting *"failed UPSTREAM at
the provider after retries — infrastructure, not a lens result."*

**Not one number from round five is a measurement, and Opus remains untested.**

The danger is that the scorecards still *look* like results — 16 violations, 0%
false positives, 84–100% validity. Ranked naively, `opus-4.8` and
`gemini-3.7-flash` would appear to have tied each other and lost badly to
`gemini-3.8-flash`. All of it is noise. **The only thing that made it detectable
was the reason string on every fixture.** A scorecard that reported scores
without reasons would have put this straight into the table above as fact.

> Round three is runs `34802992000` (gemini-2.5-pro), `34802996543` (glm-5.2),
> `34803000910` (claude-sonnet-5), `34803005520` (kimi-k2-thinking),
> `34803009816` (gpt-5.6-luna-pro). Round four is `34804028580`
> (gemini-3.8-flash) and `34804056266` (gpt-6-astra), plus six availability
> rejections. All at ref `760dae8`, `max_tokens: 24000`. Round five
> (`348044*`) is void — cited so it is not re-run in the belief it is missing.

### Round six: after the citation and lens changes

The first round on the current prompts (citations, OWASP 2025/2026 editions,
persona fixes, the mechanical PARTIAL rule) and the first at the 32000 ceiling.
Full set, 3 reps, 44 fixture×lens rows.

| Model | Violations | must-not-block FP | JSON validity | stability | upstream |
|---|---|---|---|---|---|
| **`google/gemini-3.8-flash`** | **0** | **0% every lens** | 100% | 100% | 0/44 |
| **`google/gemini-4-argon`** | **0** | **0% every lens** | 100% | 100% | 0/44 |
| `openai/gpt-6.1-sol` | 2 | 11% acceptance | 100% | 100% | 0/44 |
| `z-ai/glm-5.2` | 4 | 0% every lens | 86–100% | 50–100% | 0/44 |
| `openai/gpt-6-luna-pro` | 5 | 22% acceptance | 86–100% | 67–100% | 0/44 |
| `z-ai/glm-5.3` | 5 | 33% acceptance | 95–100% | 50–100% | 1/44 |
| `anthropic/claude-haiku-5.5` | 9 | 11% acceptance, 50% cold_read | 78–100% | 86–100% | 0/44 |
| `mistralai/mistral-large-4-0` | 9 | 22% acceptance | 83–100% | 69–100% | 3/44 |

`gemini-3.8-flash` stays the default: it ties `gemini-4-argon` on every column
at roughly a third of the price ($0.75/$3.75 vs $2/$10 per M).

**Not measured:**

- `anthropic/claude-sonnet-5.5` parsed **0 of every** delivered rep, every lens,
  with `finish_reason=stop`. That is an output-format incompatibility with the
  harness, not a quality score; its 16 "violations" are not comparable.
- `x-ai/grok-4.7`, `deepseek/deepseek-v4.1-flash`, `qwen/qwen3.8-flash`:
  rejected by this account's provider and guardrail restrictions (404) before
  any call — see *Availability is an account setting*.

> Runs `38512405769` (gemini-3.8-flash), `38512407750` (glm-5.2), `38512409634`
> (claude-sonnet-5.5), `38512411731` (claude-haiku-5.5), `38512413400`
> (gpt-6.1-sol), `38512415364` (gpt-6-luna-pro), `38512417282` (gemini-4-argon),
> `38512420924` (mistral-large-4-0), `38512422826` (glm-5.3). All at ref
> `f53b80c`, `max_tokens: 32000`. Scorecards in
> `evals/results/2026-10-14-ceiling-32000/`.

## 6. What these numbers can and cannot tell you

The most useful thing this comparison produced is a measurement of its own
reliability. Read this section before ranking anything.

### The suite is underpowered for recall, and it says so

`gemini-2.5-pro` was run twice at the same ceiling, on the same fixture set, at
`reps: 3`. The two runs disagree:

| Run | Violations | acceptance recall | mean recall | min stability |
|---|---|---|---|---|
| `34788304781` | 2 | **1.00** | 1.00 | 0.92 |
| `34788309942` | 3 | **0.50** | 0.94 | 0.75 |

Same model, same ceiling, same fixtures, same number of reps. Acceptance recall
halved. **Three reps inside one run does not stabilise recall** — the variance
lives across runs, not across reps within a run, so adding reps to a single
dispatch does not buy what it looks like it buys.

`glm-5.2` shows the same swing across rounds (acceptance recall 1.00 at 8000,
0.50 at 24000). It is tempting to read that as a ceiling effect. It is not
distinguishable from the variance the incumbent shows at a *fixed* ceiling, and
the honest reading is that one run cannot tell those apart.

### False-positive rate replicates; recall does not

The same data that makes recall untrustworthy at n=1 leaves the
false-positive axis solid:

| Model | FP profile, every round, both ceilings |
|---|---|
| `z-ai/glm-5.2` | **0% on every lens**, consistently |
| `google/gemini-2.5-pro` | **50% cold_read**, consistently |

That is four runs for the incumbent and three for the challenger, at two
ceilings, with the same answer each time. So:

> **Rank on false positives. Treat recall as provisional until a model has been
> run at least twice at the same ceiling.** A single run is enough to disqualify
> a model on false positives and not enough to promote one on recall.

This is also why §2 weights `falsePositiveRate: 0` hardest — it turns out to be
both the most damaging failure *and* the most reliably measured one.

### The recommendation is held to the same standard

`gemini-3.8-flash` has been run **once**. By the rule directly above, its recall
is provisional — a clean sweep is exactly the kind of result a single run can
flatter. Two things stop that from being fatal:

- Its **false-positive rate is 0% on every lens**, and that is the axis that
  replicates at n=1. On the measure that decides the ranking, one run is enough.
- The defect it has to beat is not a close call. The incumbent's 50% `cold_read`
  false positives reproduce in **every** round at **both** ceilings, with a known
  mechanism. Replacing a reproducible defect with a clean sweep is a different
  claim from separating two models by a violation or two.

**It should still be re-run twice at 24000 before the recall figure is quoted as
settled.** That costs about $5 and was blocked only by the exhausted cap (§5).
Until then, quote the false-positive result and label the recall provisional —
which is the same standard applied to every other row here.

### Three things that are not the model, and are reported separately

A comparison that ranks on a single number will rank infrastructure. The
scorecard deliberately refuses to:

| Signal | What it means | Why it is not a review-quality score |
|---|---|---|
| `failed UPSTREAM at the provider` | the call never completed after retries | `gpt-5.6-luna-pro` lost 73 of 123 calls in round two — 59% of the run. Nothing in that column measures the model. |
| `hit the max-tokens ceiling` | the reply ran out of room | A harness limit. It was real at 8000 (6 fixture-reps) and gone at 24000. |
| `output the action could not accept` | delivered, but unparseable | A contract failure. More headroom does not fix it — see §5. |

Read the reason strings before the ranks. Every number in this document that is
not trustworthy has a reason string saying why.

### A dispatch that cannot lie about what it ran

Rounds one and two were dispatched at `max_tokens: 24000` and ran every call at
8000, because `compose` freezes the ceiling into the plan and the ceiling was
being set on `call`. Nothing failed; every scorecard recorded `8000` accurately
while the dispatch said otherwise. Two full comparisons were spent before anyone
read the header against the dispatch.

The lesson generalises past this one bug: **when the failure mode is silent, the
guard belongs in the launcher, not in the review.** The round-three dispatcher
refuses to fire unless `main` actually sets the ceiling on the compose step:

```
REFUSING: main's evals.yml does not set EVAL_MAX_TOKENS on the compose step (no).
  Merge #72 first, or every run below silently uses the 8000 default.
```

It checks the deployed workflow, not the local checkout, because the runs execute
against `main`. A guard that reads the wrong copy is not a guard.

### Bail out early, or pay 123 calls to learn nothing

Round five burned nine full runs discovering that the credit cap was exhausted.
Every one completed, and every one emitted a scorecard. The harness had the
information to stop at call three and kept going to call 123, nine times.

Two rules fix this, and both belong in `run.mjs` rather than in the reader:

| Rule | Why |
|---|---|
| **Abort when the opening calls fail upstream.** More than ~80% upstream failure across the first 10 calls → exit non-zero, emit **no** scorecard, report "provider unusable, not measured". | A run whose first ten calls all failed has nothing to learn from the remaining 113. |
| **Abort on the first 402.** | A payment error is never transient and never a lens result. It should stop the run *and* every run queued behind it — the failure is account-wide, not per-model. |

A third is worth considering: once a model has recorded false positives on two
lenses it is already disqualified by §2's own weighting, so the remaining
must-block fixtures are only refining a number that will not change the decision.

**Emit no scorecard on an aborted run.** This is the important half. A scorecard
that exists will be read, and round five's looked entirely plausible. The safe
failure is an absent artifact, not a caveated one.

### Budget the round before you dispatch it, not after

Rounds three through five spent a $100 monthly cap without anyone tracking the
running total, and the overrun landed as corrupted data rather than as a billing
error — which is the expensive way to find out.

- **Estimate the whole round up front** with the formula below and compare it to
  what is left, not to what the cap is.
- **Design one wide round, not three narrow ones.** Each of rounds three, four
  and five was a reaction to the previous one. A single round of the eight
  candidates that actually mattered would have cost less than the three did and
  finished sooner.
- **Frontier tier has not won anything here.** The clean scorecard came from a
  $2.54 model; the two $33.83 models produced false positives and a void run.
  Order candidates cheapest-first so a cap is hit by the least informative runs.

### Cost before you spend it

A full comparison is 123 model calls. Estimate before dispatching, from the
catalogue's own pricing, rather than after:

```
est $ = (123 x ~20k input / 1e6) x $in_per_M
      + (123 x ~1.5k output / 1e6) x $out_per_M
```

Across the candidates in §5 that ranges from **$0.23** to **$33.83** per model —
a two-order-of-magnitude spread that decides how wide a round you can afford. The
frontier tier is not where the wins have been.

### What a round costs in wall-clock

Models do not finish together. In round three the four challengers completed in
roughly the time the incumbent took to reach its halfway point, and the control
was still running long after the rest were collected. Collect what has landed
rather than blocking on the slowest — but do not conclude until the control is
in, because the incumbent is the row every decision is measured against.

## 7. One model per lens, not one model per repo

(Each lens can also name a fallback chain of models instead of one: §10.)

The `review` job is a matrix over lenses and `model:` sits inside it, so each
lens can run on its own model. The action's `mode: config` resolves it — the
caller writes inputs, not a script:

```yaml
- id: pick
  uses: jamescrowley321/blind-peer-review@v3
  with:
    mode: config
    enabled: |
      cold_read
      security
      policy
    lens_models: |
      cold_read = anthropic/claude-sonnet-5
    default_model: google/gemini-2.5-pro
```

Anything unlisted takes `default_model`; drop both inputs to run one model
everywhere. An unknown lens key fails the job rather than silently falling back,
because a config that claims a tiering which is not in force is the failure this
whole area keeps producing.

This matters because the lenses are not the same kind of work. Policy &
Provenance checks whether a checkbox is ticked and whether two lines of the PR
description exist. Cold Read and Red Team are looking for defects nobody has
found yet. Paying frontier rates for the first to get frontier quality on the
second is the only reason to run one model everywhere.

An illustrative split — **numbers are cost, not quality**. §5 has measured only
three models so far, and one of those measurements is not yet valid, so do not
read a tier assignment out of it:

```
cold_read, red_team, security   → frontier tier     3 x $0.09 = $0.28
acceptance, edge_case           → value tier        2 x $0.03 = $0.07
policy, owasp_web, owasp_llm    → cheap tier        3 x $0.01 = $0.02
                                                    ──────────────────
                                                              ~$0.37/push
```

Better judgment where judgment is needed, for less than a single-model frontier
deployment — and less than the current single-model default.

## 8. The trap when you change `model:`

`models_config` pins OpenRouter routing **per model slug**:

```yaml
models_config: |
  { "providers": { "openrouter": { "modelOverrides": {
      "google/gemini-2.5-pro": {
        "compat": { "openRouterRouting": { "data_collection": "deny" } } } } } } }
```

`"zdr": true` is opt-in, and only works for a model that has a ZDR endpoint.
`google/gemini-3.8-flash`, the default, had none as of 2026-12-26 (§9). With
`zdr: true` every request to it returns a 404.

`scripts/models-config.mjs` validates the structure and the key allowlist. It
does **not** check that the `modelOverrides` key matches the `model:` input. Change
one and not the other and the Zero-Data-Retention floor silently stops applying —
no error, no warning, and the only symptom is diffs routing to providers you
excluded on purpose.

**Whenever you change `model:`, change the `modelOverrides` key in the same
edit.** Under the per-lens matrix of §7 this becomes sharper: every distinct slug
in the matrix needs its own override entry, or the lenses on the slugs you forgot
run without the floor.

The action now warns when the model it is running has no entry:

```
::warning::models_config has routing overrides for 'google/gemini-2.5-pro' but
this lens runs 'anthropic/claude-sonnet-5', so NONE of them apply to this
request — any zdr/data_collection floor they set is silently not in force.
```

A warning rather than an error, because a per-lens matrix legitimately pins a
wider model set than any single run uses. The `config` job also prints the
distinct models it resolved, to cross-check against the block.

This interacts with §2: a ZDR floor that is silently not applied does not fail
loudly the way a ZDR-blocked model does. The model simply routes somewhere you
excluded on purpose, and the review looks completely normal.

## 9. Presets

A preset sets `lens_models`, `default_model` and `models_config` together from
one committed file under [`presets/`](../presets/). It exists because §8's trap
is easy to fall into by hand: every slug the matrix can emit needs its own
routing entry. Choose a preset with `preset:` on the action, or `--preset` /
`BPR_PRESET` for `scripts/run-local.mjs`.

```yaml
# config job
- uses: jamescrowley321/blind-peer-review@v3
  with:
    mode: config
    preset: budget
    enabled: |
      cold_read
      security
# review job: the config job puts the preset on every matrix entry
    model: ${{ matrix.model }}
    preset: ${{ matrix.preset }}
```

| Preset | Lenses → model | Floor | Use it when |
|---|---|---|---|
| `budget` | `cold_read`, `policy`, `owasp_web`, `owasp_llm`, `red_team` → `z-ai/glm-5.2`; `acceptance`, `security`, `edge_case` → `google/gemini-3.8-flash` | glm-5.2: `data_collection: deny`, `quantizations: [fp8, fp16, bf16, fp32]`, `require_parameters: true`. gemini-3.8-flash: `data_collection: deny`. No ZDR, no `sort`. | You want a lower cost per push without giving up review quality. `glm-5.2` ($0.20/push against $0.27, §4) takes the lenses it clears in all three of its valid runs. The rest stay on `gemini-3.8-flash`, the only model with a full clean scorecard. |

**Precedence.** An explicit `lens_models`, `default_model` or `models_config`
replaces the preset's value for that input only. If you replace the models but
keep the preset's floors, a model without an entry fails the lens step
(`complianceFloorGap`). It does not run unfloored. To require ZDR, pass your
own `models_config` with `"zdr": true`, using only models you have checked.

**`mode: lens` takes the model from `model`, not the preset.** In the lens job
the preset supplies `models_config` only. The lens runs the `model` input, which
should be `${{ matrix.model }}`: the config job has already resolved the preset
into each entry's model. The lens job cannot pick the model from the preset
because `model` has a non-empty default, so "unset" and "set to the default"
look the same. It also never sees a config-job override of `lens_models`. When
`model` differs from the preset's model for that lens, the job prints a warning
and runs `model`. If `model` has no routing entry, the floor check fails the job.
If the matrix entry carries a preset but the lens job was not given `preset`,
the job warns: without it the preset's floors don't apply in that lens.

**What every shipped preset is tested for** (`scripts/presets.test.mjs`, offline):

- its `models_config` passes the action's strict allowlist (`validateModelsConfig`);
- every model it can emit, including `default_model`, has a routing entry, so no lens has a floor gap;
- every model is in `scripts/pi-openrouter-limits.json`;
- every model is backed by `evals/results/`. Each cited run must have zero
  upstream failures. Every valid run for that model must be cited, not just the
  best one. For each lens the preset assigns, the model must have no false
  positive in any run (the axis that replicates, §6), and it must clear the
  scorecard in its most recent run and in a majority of runs.

### Quality floors: open-weight and closed models get different ones

An open-weight model is served by many third-party providers, at whatever
precision each one chooses. A closed first-party model is served by its maker.
The floors follow from that.

- **Open-weight (`z-ai/glm-5.2`).** `quantizations: ["fp8","fp16","bf16","fp32"]`
  keeps the lens off sub-fp8 quantized endpoints. `require_parameters: true`
  routes only to providers that honour every request parameter, including the
  forced `submit_findings` tool call. Plus `data_collection: deny`.
- **Closed first-party (`google/gemini-3.8-flash`).** `data_collection: deny`
  only. Its endpoints report quantization as `unknown`, so a quantization
  filter without `unknown` finds no endpoint. `require_parameters` has broken
  `tool_choice` on a closed model (claude-haiku), so it stays off.
- **No preset sorts by price.** OpenRouter's
  [Auto Exacto](https://openrouter.ai/docs/guides/routing/auto-exacto) sends
  tool-calling requests to the providers most reliable at tool calls by
  default. A `sort: price` turns that off. Every lens is a tool call, so
  `validatePreset` rejects a price sort in a preset, and a test asserts no
  shipped preset has one.

Forced-tool-call probe through the open-weight floors, 2026-12-26 (run by the
orchestrating session; not re-run for this section):

| Model | Floors | Result | Served by |
|---|---|---|---|
| `z-ai/glm-5.2` | deny + fp8-or-better + require_parameters | tool call succeeded | BaseTen |
| `z-ai/glm-5.3` | same | tool call succeeded | BaseTen |
| `deepseek/deepseek-v4-flash` | same | tool call succeeded | DeepInfra |
| `anthropic/claude-haiku-*` | `require_parameters: true` | `tool_choice` broke | — |
| closed first-party models | a quantization filter without `unknown` | `No endpoints found` | — |

Only `glm-5.2` from that list is in a preset. The others have no replicated
eval evidence (§5).

### Routing probe, 2026-12-26

One request per model, with `max_tokens: 16`, on two OpenRouter accounts:

| Account | Model | Routing sent | HTTP | Served by | Outcome |
|---|---|---|---|---|---|
| previous | `google/gemini-3.8-flash` | `zdr: true, data_collection: deny` | **404** | — | `No endpoints found matching your data policy (Zero data retention)` |
| previous | `z-ai/glm-5.2` | `zdr: true, data_collection: deny` | 200 | DeepInfra | served |
| previous | `google/gemini-3.8-flash` | `data_collection: deny` | 404 | — | blocked by that account's own organization-level ZDR setting |
| previous | `z-ai/glm-5.2` | `data_collection: deny` | 200 | CoreWeave | served |
| current | `google/gemini-3.8-flash` | `data_collection: deny` | **200** | Google | served |
| current, before settings change | `z-ai/glm-5.2` | `data_collection: deny` | 404 | — | `No allowed providers are available for the selected model` (account allowed-providers setting) |
| current, after settings change | `z-ai/glm-5.2` | preset floors (deny + fp8-or-better + require_parameters), forced tool call | **200** | BaseTen | served (orchestrator probe) |

`gemini-3.8-flash` has **no ZDR endpoint** as of this date. That is why no
preset requires ZDR, and why the earlier `zdr-strict` preset was dropped before
release. With `data_collection: deny` alone it is served.

The 404s for `glm-5.2` were **account settings, not the preset** (the two
filters in §2). After the account's allowed and ignored provider lists were
cleared and its ZDR setting was set to "No models", `glm-5.2` was **served on
2026-12-26** with the preset's floors: a forced tool call succeeded via
BaseTen (orchestrator probe). Each preset records this per model under
`evidence.<model>.zdr`.

**Not shipped, and why:**

- `zdr-strict`: its only evidenced model, `gemini-3.8-flash`, has no ZDR
  endpoint (above). `glm-5.2` does have one, but it does not meet the evidence
  rule on `acceptance`, `security` or `edge_case`.
- `multi-family` (lenses spread over 3 or more provider families). Only two
  families have replicated per-lens results: Google (`gemini-3.8-flash`) and
  Z.ai (`glm-5.2`). Every third-family candidate has a single valid run, or false
  positives, or both. Examples: `openai/gpt-6.1-sol` (one run, acceptance
  false positive), `openai/gpt-6-astra` (one run, cold_read false positive) and
  `anthropic/claude-haiku-5.5`. One run can disqualify a model but not promote it (§6).
- `frontier` (strongest measured model per lens). `google/gemini-4-argon` ties
  `gemini-3.8-flash` on every column but is not in pi's catalogue, and it has
  one run. Without it, "strongest per lens" is `gemini-3.8-flash` everywhere.

Any of these can ship once evidence exists. To get it, run each candidate at least twice at the
same ceiling, for example
`gh workflow run evals.yml --ref main -f set=full -f model=openai/gpt-6.1-sol -f reps=3 -f max_tokens=32000 -f concurrency=8`.
Before you dispatch, price each run with §6's formula,
`(123 × 20k / 1e6) × $in + (123 × 1.5k / 1e6) × $out`, using the candidate's
current catalogue price. This document does not record `gpt-6.1-sol`'s price.

**Local runs.** `--preset` (or `BPR_PRESET`; `--preset` wins) picks each
lens's model (or chain, §10). `--model` / `MODEL` overrides it for every lens,
and the runner says so. `--preset` or `--model` with no value, or a blank
`BPR_PRESET`, is an error. The preset's own routing floors (its
`models_config`) apply to local runs too: they are written to the run's private
pi config (#215), never to `~/.pi/agent/models.json`. If `MODELS_CONFIG` is set,
it wins and the preset's floors are not used. The runner prints each lens's
model (or chain) and which floors apply. The floor is checked for every model a
chosen lens runs, every chain entry included, so one lens on an uncovered model
stops the run before pi starts, exactly as the lens step fails in CI, unless
`ALLOW_UNFLOORED_MODEL=true`. This holds for an explicit `--model` that
overrides the preset, too: the preset's floors still apply to it. A model no
lens uses is not checked. With no preset and no `MODELS_CONFIG`, your own
`~/.config/blind-peer-review/models.json` applies if it exists
([local-review.md](local-review.md#routing-floors)); with none of the three the
runner says the requests carry no routing floor.

**Format:** `{ name, summary, default_model, lens_models: { <lens>: <slug> |
[<slug>, ...] }, models_config, evidence: { <slug>: { results: [paths], zdr }
} }`. `default_model` may also be a list. A JSON string is one slug and a JSON
array is a fallback chain (§10); a comma inside a string is an error, so there
is one way to write a chain in a preset. `evidence.<slug>.zdr` records what is
known about that model's ZDR and data-policy routing. A file with an unknown key
fails validation. Every chain entry counts as a model the preset can emit: it
needs a routing entry, a catalogue entry and evidence for every lens it may
review, because a fallback reviews the lens as surely as the first model does.

## 10. Fallback chains

A lens can name an ordered list of models instead of one (#212). If the first
cannot produce a valid review, the lens moves to the next:

```yaml
lens_models: |
  cold_read = z-ai/glm-5.2, google/gemini-3.8-flash
  security  = google/gemini-3.8-flash
default_model: google/gemini-3.8-flash, deepseek/deepseek-v4-flash
```

**Syntax.** One list syntax everywhere a model is named as text: slugs
separated by commas, in order, in `lens_models`, `default_model`, and locally in
`--model` / `MODEL`. In a preset the same chain is a JSON array (§9). A single
slug is a chain of one, so every existing config means what it did. A chain has
at most 5 entries. An empty entry (`a,,b`), a repeated model, or anything that is
not a model slug (spaces, quotes, `;`) fails the config job, as does an unknown
lens, before any model is called.

**When the lens moves on, and when it stops.** The decision is keyed on the
failure classes of the Tooling lane (`scripts/reviewer-failure.cjs`):

| Outcome of an attempt | Class | The lens |
|---|---|---|
| A valid review (PASS or MUST FIX) | `ok` | **stops: the result is final** |
| Provider error (5xx, 400 for a rejected model id, 404 no allowed provider) | `provider_error` | tries the next model |
| Timed out or killed | `timeout` | tries the next model |
| Rate-limited | `rate_limit` | tries the next model |
| Not JSON, several fenced blocks, a schema failure | `invalid_output` | tries the next model, carrying any MUST FIX it reported |
| Failed for a reason the classifier does not recognise | `unknown` | tries the next model |
| Budget, credits or quota exhausted | `quota` | **stops, and cancels the queued lenses** |
| Missing or rejected key | `auth` | **stops, and cancels the queued lenses** |
| pi cannot be started, or a local output path is refused | config | **stops** (a pi that cannot start also cancels the queued lenses) |

The first valid result is final. A valid MUST FIX is never retried in the hope
that another model returns a PASS.

**A MUST FIX is never lost to a later attempt.** A MUST FIX from any attempt
is kept, wherever it points:

- A finding outside the changed lines does not make a review invalid. It keeps
  its severity and is marked `[UNVERIFIED LOCATION: outside-changed-lines]`
  (below). So an out-of-diff MUST FIX in a valid review BLOCKs the lens, and
  the chain stops there like any valid MUST FIX.
- An attempt that fails (a schema failure, for example) but holds well-formed
  MUST FIX findings carries them forward, an out-of-diff one marked the same
  way.
  **A later PASS cannot clear a carried MUST FIX**: the lens BLOCKs on it. A
  chain that ends with no valid review at all (exhausted, stopped, cancelled,
  or fatal) also BLOCKs on a carried MUST FIX, with a note that the chain did
  not complete. It never reads PASS, or INCOMPLETE with the blocker dropped.
- With a chain, `run-local.mjs` also writes each attempt's raw output to
  `<key>.attempt-N.json`, so a later attempt never overwrites an earlier one. A quota or auth failure would fail the same
way on every model and every lens, so it is fatal for the run's slot pool: the
lenses still queued never start, and the ones already running stop before their
next attempt. The lens is FAILED (INCOMPLETE in the summary), never a PASS.

**Bounded.** Each entry is tried once, in order, and at most `--max-attempts`
(else `BPR_MAX_ATTEMPTS`, else **3**) attempts run per lens. pi's own retries
stay off (#215), so the chain is the only retry. The whole chain runs inside
the lens's one model-call slot (#217), so a fallback never jumps the queue. Every
attempt is a row in the attempt ledger (#213) with the model it asked for and
its outcome.

**A finding outside the change.** The contract asks for a `file:line` that
appears in the change. A finding whose path is not in the diff, or whose line no
hunk of that file shows (added or context lines; old-side lines for a deleted
file; for a hunk that only deletes lines, the new-side line where the removed
lines were), is outside the change. It follows the rule CI applies to an
unverified location (#201, #206): it keeps its severity, its detail is
prefixed `[UNVERIFIED LOCATION: outside-changed-lines]`, and the combined report
lists it under **Evidence gap**. A location never moves the chain on and never
fails a lens: one out-of-diff NITPICK in a one-model lens is a PASS with that
NITPICK, and an out-of-diff MUST FIX is a BLOCK. A location that is not
`path:line` (for example the PR description) is not judged. Before it is
judged, a location is normalised (#254): a trailing `:col` is dropped, as are
`./` and a git prefix (`a/`, `b/`, or `c/`, `i/`, `w/`, `o/` under
`diff.mnemonicPrefix`); backslashes are separators; git's quoted paths
(`"caf\303\251.js"`) are unquoted, in the diff's headers too; and an absolute
path is read against the repo root, else matched on a `/` boundary.

**Routing floors apply to every entry.** Each chain entry must be covered by the
`models_config` floors, the same rule as §8 for a single model:

- locally, `run-local.mjs` and `dispatch.mjs --reviewer pi` check every model of
  every selected lens's chain before pi starts, against `MODELS_CONFIG` if set,
  else (for `run-local.mjs --preset`) the preset's own `models_config` (§9). An uncovered entry fails the run
  unless `ALLOW_UNFLOORED_MODEL=true`, which turns it into the usual warning;
- in CI, the `config` job checks every chain entry when it is given
  `models_config` (or a preset), with the same error and the same
  `allow_unfloored_model` escape hatch. The lens job checks every model its
  chain may run, before the first attempt.

**In CI (#240).** The matrix entry's `model` is the chain's first entry and
`models` carries the whole chain. Pass both to the lens job, and it falls back
along the chain:

```yaml
model:  ${{ matrix.model }}
models: ${{ toJSON(matrix.models) }}   # null for an entry with no chain
```

The attempts run one after another, so give the lens job a `timeout-minutes`
that covers all of them. The example allows 10 minutes per attempt, 30 in
all: a job cancelled at its timeout never reaches the fallback.

A lens job given only `model` runs that one model, as before, and the config job
prints a notice when a chain is set. The lens job runs pi through
`shaftoe/pi-coding-agent-action`, a SHA-pinned `uses:` step that a composite
action cannot loop over, so `action.yml` unrolls the chain:

1. **Resolve the fallback chain** parses `models` (else `model`) with the same
   slug allowlist as the config job and writes one output per attempt,
   `model_1` to `model_3`. Every later step takes its model from those outputs.
   None is interpolated into a `run:` line. `max_attempts` (1 to 3, default 3)
   caps the attempts. A chain longer than that tries its first entries.
2. **Write pi models.json** runs once, and checks every model the chain may run
   against the floors, with the same error and `allow_unfloored_model` escape
   hatch as a single model.
3. **Attempts 1 to 3.** Each attempt is three steps: the provider check, the
   agent (`continue-on-error`, so a failed attempt is judged rather than
   failing the job), and **Validate lens output**. The validate step classifies
   the attempt with the classes in the table above, records it, and posts
   nothing. Attempt N+1 runs only when attempt N's validate step outputs
   `advance == 'true'`, meaning its class moves the chain on and attempts
   remain. In a chain, the provider check's 402 (quota) and 401/403 (auth) stop
   the chain. Its 404 (a model unavailable to the account) skips the agent run
   for that model and moves on. So does any non-success when
   `require_successful_probe` is true, or a routing floor the probe cannot
   verify for that model. `require_successful_probe` must be exactly `true` or
   `false`: a typo such as `True` or `yes` fails the step instead of meaning
   non-strict. A provider check that crashes stops the chain at any attempt;
   its validate step does not run, so the crash is never read as `unknown` and
   moved past. Each attempt has its own `submit_findings` file, and its
   provider check removes that file before the agent can run, so nothing
   written there earlier in the job is read as this attempt's review. When the
   last attempt failed for a standing reason (a 404, or a routing floor the
   check could not verify), the failure says a re-run will not help.
4. **Post the lens review** replays the recorded attempts through
   `runLensChain` and `lensOutcome` (`scripts/ci-chain.mjs`), so CI follows the
   local runners' rules, and posts **one** review for the final outcome. A
   MUST FIX carried from a failed attempt is kept wherever it points; one
   outside the PR's changed lines is marked
   `[UNVERIFIED LOCATION: outside-changed-lines]`, as locally. If the PR's files
   cannot be read, no location is judged. A chain that ends with no valid review posts nothing and fails the job,
   naming each attempt. One that ends with a carried MUST FIX posts that BLOCK
   and fails the job, because the chain did not complete.
   With `advisory_only: true` (#203), that one review is a COMMENT with no
   inline threads, and that includes a carried MUST FIX or an incomplete
   chain's BLOCK. A configured `mode: gate` still fails on its MUST FIX. The
   validate steps post nothing, so no attempt can get around either rule.
5. **Record attempt ledger** writes one row per attempt, with its requested
   model and outcome, to the lens's ledger artifact. The gate shows why a lens
   fell back.

**A verdict from a fallback is labelled.** When a lens's final review came from
an attempt after the first, the verdict says so, in the local combined report
(`review-summary.md` and `.json`, and the terminal) and in CI (the lens job's
ledger summary, and the gate's log and combined report):

```
PASS (fallback: google/gemini-3.8-flash, attempt 2 of 3, after provider_error on z-ai/glm-5.2)
```

When the lens BLOCKs only on a MUST FIX carried from a failed attempt (§10),
and the attempt that completed raised none of its own, the label credits the
attempt that raised it, not the model that passed:

```
BLOCK (carried MUST FIX from attempt 1: z-ai/glm-5.2; attempt 2 google/gemini-3.8-flash passed)
```

In CI, a MUST FIX that a failed attempt carries and the valid review repeats
word for word is one finding: it is posted and counted once.

It is display only and never changes a verdict. It is read from the attempt
ledger, so a gate whose ledgers are not downloaded shows no label.

One difference from the local runners: the CI validator keeps its existing,
more tolerant parser (prose around the JSON, extra fields, the lens matched by
name). As locally, a finding outside the changed lines is not
`invalid_output`; it gets no inline comment, and the post step marks one whose
repository location cannot be verified (#206). Both chains move on for parse,
schema and provider failures, never for a location.

## 11. Model-family independence

"Blind" review assumes the reviewer does not share the author's blind spots.
A change written by one model family and reviewed only by that family does not
meet that assumption, and nothing used to stop it (#218). The check lives in
`scripts/model-family.cjs`, and all three paths use it: the local runners, the
CI lens job and the gate.

**Families.** A model id maps to a family by its provider prefix, after the
`openrouter/` prefix and any `:suffix` (`:free`, `:thinking`) are dropped:

| Prefix | Family |
|---|---|
| `anthropic/` | `anthropic` |
| `openai/` | `openai` |
| `google/` | `google` |
| `z-ai/`, `zhipuai/`, `thudm/` | `zhipu` |
| `deepseek/` | `deepseek` |
| `meta-llama/` | `meta` |
| `mistralai/` | `mistral` |
| `qwen/` | `qwen` |
| `x-ai/` | `xai` |
| `moonshotai/` | `moonshot` |
| `minimax/`, `cohere/`, `amazon/`, `microsoft/` | the same name |

Bare ids map by name, so the subscription id in `claude.yml`
(`claude-opus-5-5`), Bedrock ids (`us.anthropic.claude-…`), `gpt-…`,
`gemini-…`, `glm-…` and so on all have a family. Some ids get the explicit
family `unknown` instead of a guess: an id the table does not cover, a router
(`openrouter/auto`) and a host that serves several lineages (`nvidia/…`). Another
version or size of the same family is the same family: `gemini-3.8-flash` and
`gemini-3.8-pro` give one family, not two. `codex` with no `--model` counts as
`openai`. Any other reviewer with no model id is `unknown`.

**Who wrote the change.** The author is the union of two sources:

- a **trusted declaration**: the action's `author_model` input, or locally
  `--author-model` / `BPR_AUTHOR_MODEL` / the user config's `authorModel`. It
  can be `human`, or model ids and family names separated by commas;
- **AI provenance found in the PR**: `Co-Authored-By:` trailers on its
  commits, the PR body's provenance section (a heading or label naming
  "provenance"), an `Author-Model:` line, and "Generated with Claude Code".
  Locally, `run-local.mjs` reads the trailers on `base..HEAD`.

The PR's text is written by the author, so it is untrusted, and **it can only
make the check stricter**. A family it names is added to the author's. Nothing
it says removes a family, and **nothing it says makes an undeclared author
known**. The author's status comes from the trusted declaration alone:

- `declared`: the declaration names model ids or families, or names `human`
  and the PR's provenance adds a family;
- `human`: declared `human`, and nothing detected;
- `unknown`: not declared. An unknown author is never assumed independent.
  Families found in the PR still count against reviewers of those families
  (`same_family`), but they never make a reviewer independent. A forged
  `Co-Authored-By: Gemini` on a PR Claude wrote cannot make a Claude reviewer
  count as independent.

The PR text is read with bounded, linear work: each commit message and the
body are cut to 64 KiB (the head and the tail are kept, because trailers sit at
the end), each scanned line to 4 KiB, each provenance section to 16 KiB, and
all of it to 4 MiB. Model ids are found by splitting the text on every
character that cannot appear in an id (punctuation around an id, such as
`~x-ai/…` or `anthropic/….`, is trimmed by a character loop), so ids in comma
lists, `key=value`, `key: value`, tables, Markdown links and URL paths all
count.

Text the scan does not read could only have added families, so every case
that leaves PR text unread gets the same rule. The cases are: more commits
than GitHub listed (it lists at most 250, so a PR with exactly 250 commits,
all listed, is fine), a commit message or the body over 64 KiB (its middle is
dropped), a scanned line over 4 KiB (a `Co-Authored-By` trailer, an
`Author-Model` field, a `Provenance:` label, or a line in a provenance
section), a provenance section over 16 KiB, and the whole text over 4 MiB.
In each case `require` fails closed in the author step (and in
`run-local.mjs`), and `warn` gives a warning that names the cut. A long line
that no rule scans, such as prose outside a provenance section, loses nothing
and is not reported.

`Author-Model: human` in a PR body changes nothing. Only the trusted
declaration can say `human`. Tools that can run any family (Copilot, Cursor
Agent, Windsurf, Aider) add `unknown`. A provenance heading must be
`## AI provenance` or `## Provenance`. A heading that only mentions the word
does not count.

**Policy.** `family_policy` (locally `--family-policy` / `BPR_FAMILY_POLICY` /
the user config's `familyPolicy`):

| Policy | Each lens | The report and gate |
|---|---|---|
| `off` | runs its chain as configured | nothing |
| `warn` (default) | runs its chain as configured. A review by the author's family says "same family as the author" | a **Model independence** section: the author, each lens's model, family and status, and the coverage line |
| `require` | **skips** every chain entry (#239, #252) that is the author's family or whose independence cannot be shown, and runs the next entry that is independent. With no such entry, the lens **fails closed** with class `same_family` or `family_unverified` and calls no model | as `warn`. A failed-closed lens is missing, so the gate fails. As a backstop, the gate also fails on any completed review that is not shown independent, for example from a lens job given another policy, or a review with no marker |

A chain entry is *independent* when its family is known, is not one of the
author's families, and the author is known (`declared` or `human`). Under `require`, an undeclared author therefore fails every lens
closed (`family_unverified`). Declare the author in the workflow, or use
`warn`.

**Coverage.** A run should have completed reviews from at least **2 distinct
families independent of the author**. With fewer, the section says **Coverage
gap**, and the gate and local runners print a warning. The gap is reported,
never enforced, under every policy. `require` is enforced per lens instead,
because a run that reviews every lens with one model would otherwise never
pass: a single `default_model`, or `dispatch.mjs` with its one chain for
every lens. Only each lens's final successful attempt counts, meaning the
model that produced the posted review. A lens that completed with an evidence
gap still counts. A chain that ended on a carried MUST FIX without completing
does not count.

The report records the families in one line:

```
<!-- bpr-models:v1 author=anthropic reviewers=google,zhipu -->
```

`author` is the author's families, `human` or `unknown`. `reviewers` is every
family that completed a review, including the author's own. Each lens review
also carries `<!-- bpr-model:v1 model=… family=… independence=… complete=… -->`
above its findings. The gate reads the model from that marker and works out the
family again itself. It never trusts the family written in the marker. A
review with no marker (posted by an older action) counts as completed by an
`unknown` model.

**Where the setting comes from.** In CI, the setting is a workflow input,
never something read from the PR head. The **Resolve the author's model
family** step reads `family_policy` and `author_model`, then reads the PR body
and commits through the API, before the head is checked out. It passes on the
policy and the author's families, and only words from a fixed list appear in
what it passes. Pass the same `family_policy` and `author_model` to every lens
job and to the gate:

```yaml
family_policy: require
author_model: ${{ vars.BPR_AUTHOR_MODEL }}   # e.g. "human" for a human-only repo
```

Locally, `dispatch.mjs` ignores `familyPolicy` and `authorModel` in the repo's
own `.blind-peer-review/config.json`, with a warning. That file belongs to the
change's author, the same reason `command` is refused there.

**For verifiers (#220, #237).** A second-model verifier or a claim verifier
picks its model with the same functions, so it is independent of both the
author and the first reviewer:

```js
const { resolveAuthor, addFamilies, applyFamilyPolicy } = require("./model-family.cjs");
const author = resolveAuthor({ declared: "anthropic/claude-opus-5.5", untrustedText: prBodyAndCommits });
// The first reviewer's family counts as the author's too: only ever wider.
const { run, blocked } = applyFamilyPolicy(candidates, addFamilies(author, [reviewerModel]), { policy: "require" });
// run: the candidates independent of both, in order. blocked: {class, reason} when none is.
```

The in-host skill and the `@claude` CI review are the exception: their verifier
is a fresh `blind-peer-review:verifier` subagent of the host's own family, a
context-free second reader rather than an independent model
([local-review.md](local-review.md#second-model-verification-of-blocking-findings)).
