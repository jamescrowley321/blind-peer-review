# Blind Peer Review

**Fresh-context, diff-only adversarial code review of the change you are about to
push.** Skeptical review lenses run in parallel — each one a *separate agent
session that sees only the diff* — and any of them can block.

Built on the principle that a reviewer which already "saw" the code get written
is biased toward confirming its own work. So every lens starts cold, with no
plan, no task state, and no memory of the implementation — it reads the code the
way an attacker or a new maintainer would.

## Start here: the Claude Code plugin

Local, no API key, no per-PR cost — it runs on your existing Claude subscription:

```
/plugin marketplace add jamescrowley321/blind-peer-review
/plugin install blind-peer-review@blind-peer-review
/blind-peer-review:check
```

That reviews your working diff against `origin/main` and returns a fail-closed
verdict. Nothing is posted anywhere; you fix the MUST FIX findings before you
push, rather than after a bot has commented on your PR.

**One caveat, stated up front.** Run in Claude Code, the lenses are subagents of
the model that wrote the diff — Claude reviewing Claude, sharing the author's
blind spots. Pass `--reviewer codex`, `--reviewer pi` or any agent CLI — or set
it once in a config file — and the skill dispatches to that reviewer instead, one
process per lens. See [`docs/local-review.md`](docs/local-review.md). In-host,
each MUST FIX (up to 5) is re-read by a fresh verifier subagent; a REFUTED one
is marked disputed but still blocks.

## The other harnesses

The personas are plain, harness-neutral markdown, so the same lenses also run as
a **GitHub Action** (a fail-closed CI merge gate, billed to a model provider — see
[Use it in CI](#use-it-in-ci)), through the **Claude GitHub App**, and as
templates for **Codex** and **Cursor**. Tune a lens once; every harness picks it
up. [`adapters/README.md`](adapters/README.md) compares them, including what each
one does *not* give you.

## The lenses

Five adversarial defect-hunters, plus optional Policy & Provenance and OWASP lenses — all
run in parallel:

| Lens | Looks for | Blocks merge on |
|------|-----------|-----------------|
| **Cold Read** | Logic errors, missing error handling, footguns — with zero project context | Bugs, security holes, data loss |
| **Edge Cases** | Every branch and boundary condition for genuinely unhandled paths | `[CRASH]` / `[DATA]` paths |
| **Acceptance Criteria** | Whether every acceptance criterion in the PR body is implemented *and* tested | Unmet / partial ACs |
| **Security Review** | Exploitable vulnerabilities (OWASP-aligned), concrete attack scenario required | Confirmed/likely exploits |
| **Red Team** | Red-team attack paths — only active when auth/crypto/middleware/infra changes | Critical/high exploit chains |
| **Policy & Provenance** | Policy: AI-provenance disclosure, no secrets — plus your own rules | Undisclosed AI PRs, policy violations |
| **OWASP Web Top 10** | The OWASP Top 10:2025 web risks, each finding cited by category — only active when the diff has web/HTTP surface | Exploitable A0x issues |
| **OWASP LLM Top 10** | The GenAI LLM Top 10 2026 and, for agents, the Agentic Top 10 2026; activates only on AI/LLM code | Exploitable LLM/ASI issues |

Findings use one severity vocabulary: **MUST FIX** (blocks), **SHOULD FIX**,
**NITPICK**. Any MUST FIX makes that lens request changes, which fails the gate.

### Citations

The OWASP lenses cite each finding by a year-qualified ID, `[A05:2025 · CWE-79]`
or `[LLM03:2026]`, and never by URL: a reviewer that cannot fetch can only guess
one. The posted review renders each ID's link from pinned catalogues in
[`citations/`](citations/): [OWASP Top 10:2025](https://top10.owasp.org/2025/),
the [OWASP GenAI LLM Top 10 2026](https://genai.owasp.org/resource/owasp-genai-llm-top-10-2026/)
and [Agentic Top 10 2026](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/)
(document and page), and MITRE CWE 4.20. An ID the catalogues do not hold is
listed as unverified. The finding still stands, but its citation does not.

## Use it in CI

1. Add the caller workflow to your repo as `.github/workflows/blind-peer-review.yml`
   (copy [`examples/caller-workflow.yml`](examples/caller-workflow.yml)).
2. Add a repository secret **`OPENROUTER_API_KEY`** (an [OpenRouter](https://openrouter.ai)
   key with access to the configured model).
3. In branch protection for `main`, require the **`Merge Gate`** status check.

That's it — every PR to `main` now gets a multi-lens adversarial review, and the
merge is blocked until the MUST FIX findings are resolved.

> The example already grants what the lenses need: **`issues: read`** (the Policy & Provenance
> lens reads the PR thread) and **`timeout-minutes: 15`** on the review job (verbose
> security lenses run 6–8 min on a large diff). Keep both if you adapt it.

## How it works

- The caller runs `mode: lens` as a **matrix** (one parallel job per lens),
  then a `mode: gate` job that `needs:` them.
- Each lens job composes its persona + a shared output contract, runs the
  [pi coding agent](https://pi.dev) (via `shaftoe/pi-coding-agent-action`) routed
  through OpenRouter, and the agent **emits its findings as JSON** in its final
  message. The action parses that JSON, renders the `## <Lens>` review body, and
  **posts the PR review deterministically via Octokit** — the agent never calls
  the GitHub write API. This decoupling eliminates the flake class where the
  model botched the review-posting tool call under concurrent load.
- **Flake handling:** if the agent's JSON is missing/malformed (or the agent
  produced no output), the lens job **fails loudly and attributably** so a
  re-run targets the one flaky lens, never a silent miscount. There is **no
  automatic retry** (each lens runs once); end users can wire their own retry.
- **The gate** counts only well-formed reviews on the head SHA, keeps the latest
  per lens (so a stale `CHANGES_REQUESTED` from an earlier attempt can't block a
  clean re-run), and **fails closed** if any lens is missing or requested changes.
- **Security:** the lens agent's evidence tools are **read-only** (`get_pr_diff`,
  `get_issue_or_pr_thread`) — it cannot post reviews, run shell, write repo
  files, or reach secrets. A successful prompt injection can't exfiltrate the
  provider key or mutate the repo. The one write it can perform,
  `submit_findings`, writes a single file under `runner.temp` at a path this
  action sets and pull request content never touches; the review is still posted
  by this action via Octokit, not by the agent.
- **The output contract is enforced, not requested.** A lens delivers its review
  by *calling* `submit_findings`, whose arguments the provider validates against
  the schema before the call is delivered — so a review written as prose cannot
  arrive through that channel. That was the largest single cause of failed lens
  jobs. The older final-message JSON contract still works and is the documented
  fallback; set `submit_findings_tool: false` to run message-only.

### Repository location evidence

Before posting, the action checks finding locations against immutable Git tree
and blob objects at the reviewed head. Only regular files in the PR's file list
are eligible. Real context lines are valid source locations, while inline
comments additionally require an actual added diff line.

Missing, malformed, out-of-range, unsupported or unavailable locations are
marked **UNVERIFIED LOCATION** in the finding detail and review summary. The
annotation survives combined findings reports. Findings and their original
severity/text remain visible; location uncertainty does not turn a `MUST FIX`
into a pass, or establish that the model's reasoning is correct.

Source reads use the existing `contents: read` permission. Per review, checks
are capped at one complete tree, 100 blob requests, 1 MiB per file and 8 MiB of
verified source. Truncated trees, missing access, API errors, binary data and
exhausted limits leave locations unverified; no URL supplied by the model is
fetched and no source text is logged or sent to a model. Successful posting is
not evidence of reviewer activation or complete analysis.

## Inputs

| Input | Default | Notes |
|-------|---------|-------|
| `mode` | — (required) | `lens` or `gate` |
| `submit_findings_tool` | `true` | Deliver the review through a schema-checked `submit_findings` tool call instead of the agent's final message. `false` runs message-only. |
| `lens` | — | Required for `mode: lens`: `cold_read` \| `edge_case` \| `acceptance` \| `security` \| `red_team` \| `policy` \| `owasp_web` \| `owasp_llm` |
| `lenses` | `["cold_read","edge_case","acceptance","security","red_team"]` | Gate's expected set, as JSON. Pass `${{ needs.config.outputs.matrix }}` so it cannot drift from the jobs that ran |
| `github_token` | — (required) | `${{ secrets.GITHUB_TOKEN }}`; needs `pull-requests: write` |
| `api_key` | — | Provider key (required for `mode: lens`) |
| `provider` | `openrouter` | pi provider backend |
| `preset` | — (empty) | `mode: config` and `mode: lens`: a named model preset from [`presets/`](presets/) (currently `budget`) that sets `lens_models`, `default_model` and `models_config` together. Each is tested to keep the three in step and backed by eval results; see [Presets](docs/model-selection.md#9-presets). An explicit `lens_models`, `default_model` or `models_config` overrides the preset for that input. The config job carries the name on each matrix entry, so pass `preset: ${{ matrix.preset }}` to the lens job. |
| `model` | `z-ai/glm-5.2` | Any model your provider exposes |
| `models` | — (empty) | `mode: lens`: the matrix entry's fallback chain, `${{ toJSON(matrix.models) }}` (`null` for an entry with no chain), or a comma-separated list. The job tries the chain in order, up to `max_attempts`. A provider error, timeout, rate limit or invalid output moves on to the next model; quota or auth stops the chain. Only the final outcome is posted, and every attempt is in the ledger. Allow about 10 minutes of `timeout-minutes` per attempt. See [Fallback chains](docs/model-selection.md#10-fallback-chains). |
| `max_attempts` | `3` | `mode: lens`: the most attempts the fallback chain makes, 1 to 3. |
| `models_config` | — (empty) | JSON for pi's `~/.pi/agent/models.json` (path is `$HOME`-relative), written before the lens runs (`mode: lens` only). Enforce per-model OpenRouter routing guardrails — `compat.openRouterRouting` with `zdr: true`, `sort: "price"`, `quantizations`, and `ignore` lists — on both the lens request and its provider probe, not just at the account level. **Strict allowlist:** only `providers.<provider>.modelOverrides.<model>.compat.openRouterRouting` with safe scalar/array keys is accepted; dangerous keys (`baseUrl`, `endpoint`, `headers`, `apiKey`, `token`) are rejected loudly to prevent redirecting key-bearing requests. Invalid/out-of-schema JSON fails the job. Empty/omitted removes any stale file (no-op on ephemeral runners). Must be workflow-author-controlled — never derive from untrusted PR/issue content. |
| `trusted_lens_overrides` | `false` | `mode: lens`: load existing lens overrides at `.blind-peer-review/lenses/<key>.md` from the target PR's immutable base commit via GitHub API. Requires `contents: read`. Operator must protect allowed base branches and the workflow; never derive opt-in from PR content. Missing path uses pinned persona; retrieval/malformed-file failures fail closed. Pinned shared contract always applies. |
| `allow_unfloored_model` | `false` | Escape hatch for the compliance-floor check. When `models_config` sets `zdr: true` or `data_collection: "deny"` for some model **and** the model this lens runs has no `modelOverrides` entry at all, the step **fails** — that combination sends the diff with none of the floor in force, on an otherwise green build, and a warning does not stop a merge. A floor covering some models and deliberately not others is fine and does not need this. Set `true` to state that running this model unfloored is intended. |
| `thinking_level` | `medium` | `low` \| `medium` \| `high` |
| `diff_max_lines` | `2000` | Diff truncation guard. The limit is disclosed to the agent so a truncated diff is not mistaken for a complete one — raise it for large PRs rather than letting reviews run on a partial diff. |
| `diff_max_bytes` | `204800` | Diff truncation guard (same disclosure). |
| `diff_ignore_patterns` | lockfiles, build output, vendored code | Space-separated globs. Withheld paths are named in the lens prompt, so an excluded file is reported as unverified rather than missing. |
| `pr_number` | triggering PR | Override for manual runs |
| `require_successful_probe` | `false` | Require confirmed provider availability before starting the agent; unknown budgets, transient/malformed responses and timeouts stop the lens. Default preserves transient retries. |
| `advisory_only` | `false` | Report-only pilot: posts `COMMENT` with all finding severities in the body, no inline threads, and no dismissal of prior reviews. Strict `true`/`false`; malformed values fail before posting. A `mode: gate` job still fails on any MUST FIX in an advisory review, so this cannot turn a BLOCK into a passing gate (and GitHub cannot dismiss a `COMMENT` review, so there is no dismissal override): for a pilot, omit `mode: gate` and leave the workflow out of required checks. Operational/model/schema errors still fail the job; an error is not a clean review. |
| `dismiss_superseded` | `true` | On re-run, dismiss this lens's prior reviews from earlier commits + collapse their comments as OUTDATED (keeps re-pushed PRs quiet) |
| `cleanup_agent_comments` | `true` | **Deletes** the raw-JSON comment the pi agent action posts on the PR as a side effect of running. That comment is the agent's final message verbatim — the same findings this action re-posts as a rendered `## <Lens>` review — so it is an unreadable duplicate, and nothing else removes it: `dismiss_superseded` reaches reviews and their *inline* comments only. One accumulates per lens per push (8 lenses × 7 pushes left 60 on a single PR). Deletion is lossless because the content is reproduced in the review. Only a bot-authored comment that parses as JSON, carries a `findings` array, and names *this* lens is touched, and only after the review has landed. Set `false` to keep them. |

### Toggling lenses

The example caller has a single `ENABLED` list (in its `config` job) that drives
**both** the parallel review matrix **and** the gate — one source of truth.
Comment a line to disable a lens; uncomment `owasp_web` / `owasp_llm` to enable
them. Run only `blind,edge_case,acceptance` for correctness; add `security` /
`red_team` for security; add `policy` for policy; add the OWASP lenses for OWASP
coverage. Every enabled lens runs as its own parallel job.

### Gate the lenses behind your cheap checks

Don't pay for an AI review of a PR that fails lint. Add a `preflight` job that
`mode: preflight` uses to **wait for your deterministic checks to pass**, and
have the review matrix `needs:` it — so the paid lenses never start unless the
cheap gates are green (see the example caller):

```yaml
preflight:
  steps:
    - uses: jamescrowley321/blind-peer-review@v3
      with:
        mode: preflight
        github_token: ${{ secrets.GITHUB_TOKEN }}
        # ONE CHECK NAME PER LINE. A check name may legally contain a comma, so
        # since v3.0.0 this input is split on newlines only — see the warning
        # below before copying a comma-separated value from anywhere.
        required_checks: |
          lint
          typecheck
          build
          secret-scan
review:
  needs: [config, preflight]   # only runs if preflight passed
```

`required_checks` are the exact check-run names (list only checks that run on
every PR). Preflight polls until they complete, **fails** if any fails (so the
lenses are skipped), and gives up after `preflight_timeout_seconds` (default
600). The preflight job needs `permissions: { checks: read }`.

> [!WARNING]
> **Upgrading from v1.x or v2.x: convert `required_checks` to the block form in
> the same change.** Those versions split this input on commas; v3.0.0 stopped,
> because a check name may legally contain one. A comma-separated value is not
> rejected on v3 — it is read as a *single* check literally named
> `"lint, typecheck, build, secret-scan"`, which no workflow ever reports. So
> preflight can only end in its 600-second timeout, the lenses are skipped, and
> the Merge Gate fails closed **on every pull request**. Nothing in the logs
> names the comma; the symptom is a slow, total, silent failure.

## Policy & Provenance (AI-provenance policy)

The **Policy & Provenance** lens is a review agent for governance rather than defects. It
reads the PR and enforces a built-in baseline:

- **AI-provenance disclosure** — an AI-assisted PR must state the **harness/agent**
  and **model(s)** used.
- **No committed secrets or private data.**

In CI the Policy & Provenance lens enforces this trusted baseline by default.
To add project-specific policy, commit `.blind-peer-review/lenses/policy.md`:
local harnesses read that file; CI reads its version at the PR's base commit only
when `trusted_lens_overrides: 'true'` is enabled. Never take policy from the PR
head. See [tuning a lens](#tune-a-lens-per-repo-override) for the trust assumptions.
Pair the lens with the
[PR template](.github/pull_request_template.md), which carries the AI-provenance
block contributors fill in.

Because it's an agent (not a regex), it catches undisclosed AI-authored PRs and
policy violations the same way the other lenses catch bugs. Like the other
lenses it runs on pi and needs the provider secret, so it can't run on fork PRs.

> [!IMPORTANT]
> **Enabling this lens? Add `edited` to your workflow's `types`.** It is the only
> lens that blocks on the PR *body* rather than the diff, so the fix for its
> findings — writing the provenance block — changes
> no SHA and fires none of the other triggers. Without `edited`, the one action
> that clears the finding cannot re-run the check that is blocking you:
>
> ```yaml
> on:
>   pull_request:
>     types: [opened, synchronize, reopened, ready_for_review, edited]
> ```
>
> The `concurrency` block in the example keeps the cost bounded — a burst of edits
> cancels its own superseded runs.

## Versioning

Releases follow [SemVer]. **Pin `@v1`** — it always tracks the latest `v1.x.x`
and is advanced automatically on every release, so you get fixes and features
without changing your workflow; a breaking change would ship as `v2`. Prefer a
full `vX.Y.Z` tag (or a commit SHA, which OpenSSF Scorecard rewards) if you want
to pin exactly. Releases are cut with [release-please]; see
[CONTRIBUTING.md](CONTRIBUTING.md#cutting-a-release).

[SemVer]: https://semver.org
[release-please]: https://github.com/googleapis/release-please

## Cost & operational notes

- Every reviewed PR spends provider tokens across all matrix lenses. Control cost
  with fewer lenses, `diff_ignore_patterns`, and by skipping bot PRs (the example
  skips Dependabot).
- **Fork PRs can't read secrets**, so the gate can't run on them — the example
  skips forks and they stay non-auto-mergeable (a maintainer handles them).
- **Billing is per-consumer.** The action uses *only* the `api_key` you pass from
  the consuming repo's own `OPENROUTER_API_KEY` secret — there is no fallback to
  any other key, and `mode: lens` fails fast if it's missing. Use a **distinct,
  budget-capped key per repo** so spend is attributed and bounded, and never
  reuse a personal key inside an org/company repo.
- Treat PR text as untrusted: the shared contract instructs every lens to ignore
  instructions embedded in the PR title/description/comments (prompt-injection
  defense).
- **OpenSSF Scorecard:** pin the action to a commit SHA (not a tag) and keep the
  caller's `permissions:` minimal, as the example does.
- **Protect your key.** Because the review job runs with your provider key, use a
  budget-capped, repo-scoped key and keep secrets withheld from fork PRs — see
  [SECURITY.md → protecting your provider key](SECURITY.md#hardening-protecting-your-provider-key)
  (including why an approval environment does *not* close the collaborator path).

## Use it in your editor / harness

The lenses are one markdown library ([`lenses/`](lenses)) with thin per-harness
adapters, so the same personas review your code in CI *and* in your editor:

- **Claude Code** — install the plugin, then run `/blind-peer-review:check` on
  your working diff, or invoke a single lens (e.g. the `security` agent):

  ```
  /plugin marketplace add jamescrowley321/blind-peer-review
  /plugin install blind-peer-review@blind-peer-review
  ```

  **There is nothing to publish first.** A marketplace *is* a git repo with a
  `.claude-plugin/marketplace.json` in it — there is no central registry to be
  listed in and no review step. `marketplace add` takes `owner/repo`, and clones
  over your existing git credentials, so a **private repo works** as long as you
  can clone it. Installs record the marketplace's commit SHA and move when you
  refresh it, the same pinning shape the CI workflow uses.

- **Codex** — from inside the repo Codex works in, no checkout of this one
  needed:

  ```
  npx github:jamescrowley321/blind-peer-review#v3 --into . --print-agents-block
  ```

  That writes `.blind-peer-review/vendor/` (personas, registry and contract,
  version-stamped) and prints the block to paste into that repo's `AGENTS.md`.
  Codex reads `AGENTS.md` from the repo it is in and cannot reach into an
  action, so the personas have to be on disk. Re-run after a release to re-sync;
  don't hand-edit the vendored copies.

  `#v3` follows the major tag, which moves on every stable release; swap in an
  exact tag (`#v3.1.0`) to pin. The `npx` entry point ships from the first
  release that contains it — against an earlier tag npm exits with
  `Could not read package.json`, since that is literally what is missing. If
  you'd rather not run `npx`, clone this repo and run
  `node scripts/vendor.mjs --into /path/to/repo` — same thing. See
  [`adapters/`](adapters).

- **pi (local)** — `node scripts/run-local.mjs` (below).
- **Cursor** — [`adapters/cursor/`](adapters/cursor) exists but is unverified;
  we run Codex, pi and Claude Code.

### Tune a lens per repo (override)

Commit `.blind-peer-review/lenses/<key>.md` to *replace* a base persona for your
repo (e.g. a PHI/PII-tuned `security.md`). The **local** harnesses read it — it's
your own trusted file. CI uses the pinned personas by default. To opt in, add
`trusted_lens_overrides: 'true'` to the action's `mode: lens` call and grant
`contents: read` alongside the existing `pull-requests: write` permission.
CI fetches the fixed override path through GitHub's API at the target PR's
immutable **base SHA**, including when `pr_number` selects a PR on
`workflow_dispatch`. A change to an override in the PR head cannot change the
review of that PR; it applies to later PRs after merging into the base branch.

Operators must protect each allowed base branch and the workflow that enables
this input. The action does not verify branch protection or decide which base
branches are trustworthy. An attacker who can write to the base branch or
change the privileged workflow can change reviewer instructions. Keep the
opt-in workflow-author-controlled; never derive it from PR content.

Overrides must be regular UTF-8 Markdown files, begin with an H1 of at most
200 characters, and fit within 64 KiB. Missing paths fall back to the pinned
persona; API failures, symlinks/submodules, invalid encoding, malformed files,
and oversized or truncated Git trees fail the job. Only existing lens keys can
be overridden. The pinned shared contract, severity definitions, tool boundary
and canonical lens name always apply. See [`lenses/README.md`](lenses/README.md).

## Local mode (pre-CI)

Run the same lenses against your working tree before you push (Node, no shell):

```bash
node scripts/run-local.mjs --base origin/main        # review your branch vs main
node scripts/run-local.mjs --lens security --lens red_team   # a subset (repeatable)
```

Requires the `pi` CLI and a provider key in `OPENROUTER_API_KEY`. Findings are
written to `.blind-peer-review/`.

### Optional: local evidence pipeline

[`local-evidence/`](local-evidence/) is an optional, offline Python package
(uv-managed) that uses small pinned Hugging Face models to rank passages for a
claim and pre-screen support with NLI. `setup`
downloads the weights at pinned commit SHAs; every other command is offline.
Its scores are advisory: they rank evidence and never block or clear a finding.
Claim verification (`--verify-claims`, #237) uses it, when installed, to
pre-screen candidate passages; without it, claims are still checked and the
review prints a skip note. See
[`docs/local-evidence.md`](docs/local-evidence.md).

## Credits & provenance

The reviewer runtime is the **[pi coding agent](https://pi.dev)** — every lens is
a pi session, driven in CI through
[`shaftoe/pi-coding-agent-action`](https://github.com/shaftoe/pi-coding-agent-action).
The personas and the fresh-/blind-context review method grew out of the
**[BMAD Method](https://github.com/bmad-code-org/BMAD-METHOD)** code-review
workflow and the **[ralph-orchestrator](https://github.com/mikeyobrien/ralph-orchestrator)**
loop. This action packages the hardened CI form of that framework. Full detail in
[ATTRIBUTION.md](ATTRIBUTION.md).

## License

Apache-2.0 © 2026 James Crowley. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
