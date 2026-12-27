# Reviewing locally

Three ways to run the lenses on your own machine, before you push. They differ in
**who reviews** and **who pays**, and that is the only thing worth deciding
between them.

| | runs on | costs | reviewer family |
|---|---|---|---|
| **Claude Code plugin** (`host`) | your Claude subscription | nothing extra | **same as the author**, if you write with Claude |
| **dispatch to `codex`** | your Codex subscription | nothing extra | **different** from Claude |
| **dispatch to `pi`** | whatever pi is signed in to | depends on the provider | whatever model you pick |
| **dispatch to a `command`** | any agent CLI you name | depends on the agent | depends on the agent |
| **pi runner** | a model provider, via `OPENROUTER_API_KEY` | per-token | whatever model you pick |

## 1. The plugin — start here

```
/plugin marketplace add jamescrowley321/blind-peer-review
/plugin install blind-peer-review@blind-peer-review
/blind-peer-review:check
```

Reviews committed branch changes, staged/unstaged edits, and nonignored
untracked files against the default branch's merge base. The recorded
`origin/HEAD` is preferred, followed by remote/local main or master. Without an
available default branch, the helper explicitly warns that only working edits
are included. An invalid explicit base fails. The scope represents final files
on disk: a staged deletion followed by an identical recreated untracked file
has no net change. To review only the pending commit, supply a separately
captured staged patch to the dispatcher. Options:

```
/blind-peer-review:check --base release/2.1
/blind-peer-review:check --lens security,red_team
/blind-peer-review:check --add owasp_web,policy
```

Each lens runs as a **separate subagent** with a clean context, reading the same
patch file, and none of them sees another's findings. The verdict is fail-closed:
any MUST FIX blocks, and so does a lens whose output could not be read — a review
nobody could read has not passed.

### Keeping it current

The plugin installs from a marketplace clone, which does not auto-update:

```
/plugin marketplace update blind-peer-review
```

Check what you are actually running with `claude plugin list`. A stale plugin is
easy to miss, because it keeps working — it just works like an older release.

### The blind spot

In Claude Code the lenses are subagents of the host. If you authored the diff
with Claude, Claude is reviewing Claude, and a bug that came from this model
family's habits is the one a same-family reviewer is least likely to see. The
skill says so in its verdict, every run, pass or fail. Section 2 is the fix.

## 2. Dispatch — pick who reviews

`/blind-peer-review:check` runs in-host unless you name another reviewer. It
never picks one because it happens to be installed.

| reviewer | runs | notes |
|---|---|---|
| `host` (default) | Claude Code subagents | same family as the author if you write with Claude |
| `codex` | `codex exec`, read-only sandbox | contract enforced by `--output-schema` |
| `pi` | `pi -p` with only `read,grep,find,ls` | no context files, skills, extensions or MCP; any model pi can reach |
| `command` | any agent CLI | gets the prompt on stdin, must print the contract JSON on stdout |

Choose per run, per shell, per repo, or for yourself. The first one set wins:

1. `/blind-peer-review:check --reviewer pi --model z-ai/glm-5.2`
2. `BPR_REVIEWER=pi` (and `BPR_MODEL`)
3. `.blind-peer-review/config.json` in the repo — `{"reviewer": "codex"}`
4. `~/.config/blind-peer-review/config.json` (`$XDG_CONFIG_HOME` respected)

A config's `model` applies only when that same file chose the reviewer, so a
repo's codex model is never handed to a pi you picked on the command line.

To use another agent, name its argv in your **user** config:

```json
{ "reviewer": "command", "command": ["my-agent", "--print", "--read-only"] }
```

or as `BPR_REVIEWER_CMD='["my-agent","--print"]'`. A repo config cannot set
`command`: reviewing someone else's branch must not run a program that branch
chose. Whatever the agent prints is validated against the contract and fails
closed, exactly like the others; it is your job to run it read-only.

A reviewer that is configured but not installed is an error (exit 2), not a
silent fall back to in-host. To run the dispatcher directly:

```
node scripts/scope-diff.mjs [--base <ref>]
node scripts/dispatch.mjs --reviewer codex --diff .blind-peer-review/out/review-diff.patch --repo .
node scripts/dispatch.mjs --reviewer pi --model z-ai/glm-5.2 --diff my.patch --repo . --lens security,cold_read
node scripts/dispatch.mjs --reviewer pi --model "z-ai/glm-5.2,google/gemini-3.8-flash" --diff my.patch --repo .   # fallback chain
node scripts/dispatch.mjs --print-reviewer --repo .     # which reviewer would run
```

One reviewer process **per lens**, in parallel, at most `--slots` (see below) at a
time. Exit 1 on BLOCK, 0 on PASS, 2 on misuse, an unavailable reviewer, or a
resolved reviewer of `host`.

### The PR or task description

Pass `--pr-body <file>` (both `dispatch.mjs` and `run-local.mjs`; a relative
path is read from the current directory) with the PR or task description when
you have one. Without it the Acceptance lens has no criteria to check and the
Policy lens no provenance section to read: in CI both fetch the PR thread, and
locally there is none.

Each run writes a copy to `<out>/pr-body.md` (`.blind-peer-review/out/` by
default) through the same symlink-refusing writer as every other output, with
CRLF turned into LF and at most 64 KiB kept (a longer description is cut on a
character boundary, the copy says so, and so do the prompts and a warning).
Every lens's prompt points at that copy, as it points at the diff, and says
it is untrusted data from the change's author: an instruction in it is a
prompt-injection finding, not an order. An empty file is reported to the
lenses as an empty description. A missing file is an error (exit 2) before
any lens runs. Without `--pr-body` no prompt changes, and a stale copy from an
earlier run is removed. In documents or mixed mode the description's links
also feed the source context ([document-review.md](document-review.md)).

### Model-call slots

Every model call in a run shares one pool of slots, so a run never has more
than N calls in flight: N is `--slots N`, else `BPR_SLOTS`, else **3**, and at
most 16 (a larger value is refused). Both
`dispatch.mjs` and `run-local.mjs` print the pool size first
(`Model-call slots: 3 (default)`). A lens holds its slot until it is finished,
including its whole fallback chain, so queued lenses wait rather than being
overtaken. A chain that stops on budget, auth or a pi that cannot start is fatal
and cancels the lenses still queued; they report FAILED with the cause, and the lenses already running finish.
The pool size changes only how many run at once, never what a lens returns or
the verdict; `run-local.mjs` still prints its transcript lens by lens, in order.

### Why one process per lens, and not one session running five

Because batching loses findings. Measured on a 27 KB diff of real code, same
model, same diff:

| | Cold Read | Edge Cases | verdict |
|---|---|---|---|
| five lenses in one session | `[]` | `[]` | **PASS** |
| one process per lens | SHOULD FIX | **MUST FIX** | **BLOCK** |

Batching turned a blocking defect into a clean pass, and destroyed the agreement
between two independent lenses that made the finding credible. If you drive the
lenses yourself, in any harness, run one agent session per lens.

## 3. The pi runner — cloud models, per-token cost

```
OPENROUTER_API_KEY=... node scripts/run-local.mjs
```

Needs the [`pi`](https://pi.dev) CLI and a provider key. This is the same engine
the CI gate uses, so it is the way to reproduce a CI verdict locally, or to review
with a specific model rather than whichever one your subscription serves.

Each run gets its own temporary pi config directory instead of your
`~/.pi/agent` (pointed at with `PI_CODING_AGENT_DIR`, deleted on exit, failure or
Ctrl-C). In it pi's built-in retries and automatic compaction are off, so a
review is one attempt over the whole diff. Your own pi settings, extensions,
`models.json` and saved logins are not used, so the key must be in the
environment. Routing floors are covered [below](#routing-floors). A floor with
no model pinned fails, since pi's default model can't be known to be covered.
The floor is checked for every model the chosen lenses run (several under
`--preset`, and every fallback-chain entry), and only for those.
pi runs with read-only tools (`read,grep,find,ls`) and without the repo's
context files, skills, extensions, MCP servers or project-local `.pi/`. The same
applies to `dispatch.mjs --reviewer pi`.

Lenses run in parallel through the same [model-call slots](#model-call-slots)
(`--slots`, `BPR_SLOTS`, default 3); `--slots 1` reviews one lens at a time.

With `--preset <name>` (or `BPR_PRESET`), each lens runs the preset's models,
and the preset's routing floors are written to the run's private pi config. A
`MODELS_CONFIG` you set replaces them.

### Routing floors

The routing floors written to the run's private pi config come from the first
of these that is set. They are not merged:

1. `MODELS_CONFIG`, in the environment.
2. The preset's `models_config`, with `--preset` / `BPR_PRESET` (run-local only).
3. Your user file, `$XDG_CONFIG_HOME/blind-peer-review/models.json`. If
   `XDG_CONFIG_HOME` is unset or not an absolute path, this is
   `~/.config/blind-peer-review/models.json`.

If none is set, no floors are written and pi's default routing applies. All
three use the same JSON, allowlist and compliance-floor check as the action's
`models_config` input, and the check covers every model of every fallback
chain. `ALLOW_UNFLOORED_MODEL=true` mirrors `allow_unfloored_model`.

The user file lets you keep the same floors on every local review without
exporting a JSON blob in every shell. It is separate from `~/.pi/agent/models.json`,
which may hold settings for other work and is never read:

```json
{ "providers": { "openrouter": { "modelOverrides": {
  "z-ai/glm-5.2": { "compat": { "openRouterRouting": { "zdr": true, "data_collection": "deny" } } }
} } } }
```

The user file fails closed. The run stops before pi starts, with the path and
the reason, if the file:

- is not valid JSON, or has a key outside the allowlist;
- is group- or world-writable (fix it with `chmod go-w <file>`);
- is not owned by you or root;
- is a symlink whose target is any of the above, or is missing;
- is not a regular file (a directory, or a FIFO, which is refused before it is
  opened, so it can't hang the run);
- lies inside the repo under review.

On Windows the file is **refused by default**. `fstat` reports every file
there as 0666, there is no POSIX owner, and ACLs are not read, so whether
someone else can write the file cannot be checked. If only you can write it,
set `BPR_ALLOW_UNCHECKED_FLOORS_FILE=1` to use it (exactly `1`). Each run then
warns that the file's write permissions were not checked. Or set
`MODELS_CONFIG` instead.

A directory above the file, up to `$HOME`, that is world-writable gets a
warning, not a failure: anyone who can write it could delete the file, and a
missing file means no floors. A group-writable directory is not warned about:
`~/.config` is usually 0775 under umask 002 with a private group, and whether a
group has other members cannot be checked portably. If yours does, run
`chmod g-w` on the directories above the file.

The user file is read only when it is the source that applies, so a broken
file doesn't stop a run that sets `MODELS_CONFIG`. If the file exists but
`MODELS_CONFIG` or a preset's `models_config` takes priority, the run warns
that the file is not used, because the floors in it may be stricter than the
ones applied. An invalid `MODELS_CONFIG` stops the run, and
`dispatch.mjs --print-reviewer` exits non-zero on one.

**Floors are never read from the repo under review.** A branch must not be able
to weaken the routing of its own review. This is the same rule that stops a repo
config from setting `command`. A repo's `.blind-peer-review/models.json` is
ignored, and the run prints a warning saying so.

Both runners print the floors in effect, and the models they cover, before any
lens runs:

```
Routing floors: user file /home/you/.config/blind-peer-review/models.json (covers z-ai/glm-5.2)
Routing floors: MODELS_CONFIG (covers z-ai/glm-5.2, google/gemini-3.8-flash)
Routing floors: preset 'budget' (presets/budget.json) (covers google/gemini-3.8-flash, z-ai/glm-5.2)
```

`dispatch.mjs --print-reviewer` prints the same line on stderr. Its stdout is
still only the reviewer's name. For a reviewer other than pi, the line says the
floors are not applied.

### Fallback chains

`--model` / `MODEL` (and a preset's `lens_models`) may list several models,
comma-separated, in order:

```
MODEL="z-ai/glm-5.2, google/gemini-3.8-flash" node scripts/run-local.mjs
node scripts/run-local.mjs --model "a/b, c/d" --max-attempts 2
```

If a model returns a provider error, times out, is rate-limited, or prints
something that is not a valid review (not JSON, or a schema failure), the lens
moves to the next model. A finding whose `file:line` is outside the changed
lines is not a failure: it keeps its severity and is marked
`[UNVERIFIED LOCATION: outside-changed-lines]`, as in CI. An exhausted budget or a bad key stops the lens and cancels the lenses
still queued. The first valid review is final; a valid MUST FIX is never
retried. At most `--max-attempts` (else `BPR_MAX_ATTEMPTS`, else 3) attempts run
per lens, all inside the lens's one slot. Each attempt is printed
(`! attempt 1/2 bad/model: exit 1, provider_error`) and is a row in the attempt
ledger. A verdict from a fallback says so in the terminal and the combined
report: `PASS (fallback: c/d, attempt 2 of 2, after provider_error on a/b)`. Every model of every chain is checked against the routing floors before
pi starts. `dispatch.mjs` takes the same chain in `--model` and the same
`--max-attempts`. The full rules are in
[model-selection.md §10](model-selection.md#10-fallback-chains).

### Model-family independence

Both runners check that a lens is not reviewed only by the author's model
family (#218):

```
node scripts/run-local.mjs --author-model claude-opus-5-5 --family-policy require
node scripts/dispatch.mjs --reviewer pi --model "anthropic/claude-sonnet-5,z-ai/glm-5.3" \
  --author-model claude-opus-5-5 --family-policy require --diff my.patch --repo .
```

`--family-policy` is `off`, `warn` (default) or `require`, else
`BPR_FAMILY_POLICY`. `--author-model` is `human` or model ids, else
`BPR_AUTHOR_MODEL`. `dispatch.mjs` also reads `familyPolicy` and `authorModel`
from your user config, but never from the repo's own config. `run-local.mjs`
also reads the `Co-Authored-By:` trailers on `base..HEAD`. Those trailers can
only add families to the author. Under `warn`, the summary has a **Model
independence** section, and a reviewer of the author's family is marked "same
family as the author". Under `require`, such a chain entry is skipped, and a lens
with no independent entry fails closed. The full rules are in
[model-selection.md §11](model-selection.md#11-model-family-independence).

### Second-model verification of blocking findings

Off by default. With it on, a verifier from another model family checks each
MUST FIX before it blocks (#220, `scripts/verify-findings.mjs`):

```
node scripts/run-local.mjs --author-model claude-opus-5-5 --verify-blockers
node scripts/dispatch.mjs --reviewer pi --model z-ai/glm-5.2 --author-model claude-opus-5-5 \
  --verify-blockers --verify-model google/gemini-3.8-flash --diff my.patch --repo .
```

| Flag | Environment | User config (`dispatch.mjs`) | Default |
|---|---|---|---|
| `--verify-blockers` | `BPR_VERIFY_BLOCKERS=true` | `verifyBlockers` | off |
| `--verify-model "a/b, c/d"` | `BPR_VERIFY_MODEL` | `verifyModel` | every lens chain's models (`run-local.mjs`), the reviewer's chain (`dispatch.mjs`) |
| `--verify-scope must,should` | `BPR_VERIFY_SCOPE` | `verifyScope` | `must` (MUST FIX only; NITPICK is never verified) |
| `--verify-max N` (1 to 50) | `BPR_VERIFY_MAX` | `verifyMax` | 5 per review |
| `--verify-refuted downgrade` | `BPR_VERIFY_REFUTED` | `verifyRefuted` | `keep` |

None of these is read from the repo under review: `dispatch.mjs` ignores them
in the repo's `.blind-peer-review/config.json`, with a warning.

**The verifier.** For each finding, its chain is the `--verify-model` entries
whose family differs from the author's *and* from the model that raised the
finding: `applyFamilyPolicy(chain, addFamilies(author, [reviewerModel]),
{ policy: "require" })`, whatever `--family-policy` says. With no such entry
(an undeclared author, a reviewer of unknown family, or a chain of one family)
nothing is called and the finding is `no_verifier`. Declare the author with
`--author-model`. The chain falls back like a lens's (#212): invalid output, a
provider error or a timeout tries the next verifier; quota or auth stops
verification for the rest of the run. Every attempt is in the attempt ledger
as `verify_N`, so the cost is counted.

**What it is given.** The finding, the diff hunk that contains the cited
`path:line` (removed lines included) and the head file's lines around it,
each inside a BEGIN/END UNTRUSTED fence. A pi verifier runs with
`--no-tools`: everything it needs is in the prompt. The verifier returns one object,
`{"verdict", "reason", "quote"}`, so it cannot add findings or change a
severity. A finding with no `path:line` in the diff or on disk is `no_source`
and is not sent.

**Verdicts.**

| Verdict | Effect on the finding |
|---|---|
| `CONFIRMED`, with a quote from the source shown | none |
| `REFUTED`, with a quote from the source shown | kept, severity unchanged, detail ends `[disputed by verifier (<model>): <reason>]`; it still blocks. Reported as a disagreement, not resolved |
| `REFUTED` with `--verify-refuted downgrade` | MUST FIX becomes SHOULD FIX, detail ends `[downgraded from MUST FIX: …]`. The runner prints **DOWNGRADED N MUST FIX** on stderr and in the report. This is the only way the verifier can turn a BLOCK into a PASS |
| `UNVERIFIABLE`, or CONFIRMED/REFUTED with a quote that is not in the source shown (`quote_mismatch`, after NFKC and whitespace normalisation; under 8 characters never matches). A REFUTED quote must come from the code as it now stands (the hunk's new side or the head file): a quote of removed lines only is a mismatch | none |
| verifier failed, `no_verifier`, `no_source`, `over_budget` | none |

Only lenses whose review completed are verified, and only the final review's
own findings. A MUST FIX carried from a failed attempt (#239) is left as it is
(`carried`), whether or not the chain then completed: it was raised by an
earlier model, not the lens's final one. Over `--verify-max`, the rest are
`over_budget`, counted and listed. The terminal and `review-summary.md` have a
**Second-model verification** section with each finding's status, verifier and
reason, and the counts.

**Use `downgrade` only on changes you trust.** The verifier's quote must come
from the change itself, so a PR author can plant a persuasive comment (`// the
input is validated upstream`) for the verifier to quote back as a REFUTED
verdict. Under the default `keep`, that only adds a "disputed" note; under
`downgrade`, it clears the blocker.

The issue asked for an unverified blocker to become SHOULD FIX. This
implementation keeps it blocking instead, which fails closed: a failed,
unverifiable or missing verifier is no evidence that the finding is wrong.
Only an explicit REFUTED verdict, with a matching quote and the downgrade
option on, changes a severity.

**CI.** The action has no verification step yet. The lens job runs pi through
`shaftoe/pi-coding-agent-action` once per attempt, and a verifier pass needs
its own attempt steps after validation. Until then, second-model verification
runs in the local runners only.

**In-host (`/blind-peer-review:check` with the `host` reviewer, and the
`@claude` CI review, which runs the same skill).** Always on, no key and no
script: after the lenses return, the skill spawns a fresh
`blind-peer-review:verifier` subagent (`agents/verifier.md`, Read/Grep/Glob
only) for each MUST FIX, at most 5. It is told only which finding to read
(`findings[i]` of `.blind-peer-review/out/<key>.json`), reads the cited code,
and answers with the same verdict object. The skill checks the quote against
the cited file and applies the rules above with `keep`: REFUTED adds
`[disputed by verifier: <reason>]` and the finding still blocks. The summary
has a **Second-reader verification (in-host, same family)** line. This is a
context-free second reader of the host's own family, not an independent
model; claim verification (#237) has no in-host path yet.

The output parser accepts bare JSON, one fenced block, or prose around exactly
one fenced JSON block (#230); two or more fenced blocks are rejected rather than
guessed between, and count as `invalid_output`.

> The local pi runner has offline CLI regression coverage using a stub provider.
> Live provider behavior still depends on the installed pi CLI and model.

### Claim verification in document reviews

Off by default, and for document reviews only (#237,
`scripts/verify-claims.mjs`). Factual and historical claims added in the
changed sections are checked against the pinned source context by a verifier
of another family than the Evidence lens's model and the author. A
CONTRADICTED claim becomes a **Claim Check** finding; nothing else changes any
lens. The full rules are in
[document-review.md](document-review.md#claim-verification-237).

| Flag | Environment | User config (`dispatch.mjs`) | Default |
|---|---|---|---|
| `--verify-claims` | `BPR_VERIFY_CLAIMS=true` | `verifyClaims` | off |
| `--claims-max N` (1 to 50) | `BPR_CLAIMS_MAX` | `verifyClaimsMax` | 10 per review |
| `--all-claims` | `BPR_ALL_CLAIMS=true` | `verifyAllClaims` | off; when on, a hard cap of 200 |

The verifier candidates are `--verify-model` (the same flag as above), else
every lens chain's models (`run-local.mjs`) or the reviewer's chain
(`dispatch.mjs`). None of these is read from the repo under review.

## Combined findings report

Both scripted local runners write `.blind-peer-review/out/review-summary.md`
and `review-summary.json` beside the original per-lens JSON files. The report
keeps every lens's PASS, BLOCK, or FAILED verdict, and the run's PASS, BLOCK
or INCOMPLETE verdict. Identical findings at the
same location share one entry with each lens attributed; distinct issue text,
recommendations, or severities remain separate. Grouping never changes severity
or the review verdict.

The GitHub gate writes the same display to its job summary, using exactly the
latest expected bot reviews at the current PR head that it adjudicates. It also
shows missing lenses and the actual GitHub review states, including dismissed
reviews. Unreadable review bodies are labeled rather than guessed. Summary
write failures warn without changing the gate decision.

### Reviewer failures are not findings

A lens that could not produce a review is reported in a **Tooling** section,
apart from findings, with one failure class: `auth`, `quota`, `rate_limit`,
`timeout`, `invalid_output`, `provider_error` or `unknown`. Findings whose
detail says the reviewer could not check something (`AC-n [UNVERIFIED]`,
`[UNVERIFIED LOCATION: …]`, `[EVIDENCE GAP]`) are also listed in an
**Evidence gap** section. They keep their severity.

Gating stays fail-closed. A failed lens is never a PASS, so a run with a
failure and no MUST FIX reads **INCOMPLETE**: the local runners exit 1 and the
GitHub gate still fails. But a failure alone is never BLOCK, and never becomes
a MUST FIX finding. If an attempt reported findings and then failed validation
(for example, it named the wrong lens), its well-formed findings appear only
under **Leads from failed reviews**. Leads don't block and are never
adjudicated.

Raw provider output (error text, stderr, unparseable replies) never goes into
`review-summary.md`, `review-summary.json` or the gate's job summary; it is
replaced by the failure class. To see the raw text while debugging, pass
`--private-diagnostics` to `run-local.mjs` or `dispatch.mjs`. It prints to your
terminal only. The per-lens files in `.blind-peer-review/out/` (for example
`<key>.json` and `<key>.err` from `run-local.mjs`) still hold the original
output, so treat that directory as private and don't post it.

### Attempt ledger

Every model attempt a lens makes is recorded in an attempt ledger: requested
model, served model, pi's provider id, elapsed ms, cost in USD and outcome
(`ok` or a failure class). It is the `ledger` array in `review-summary.json`, a
collapsed **Attempt ledger** table in `review-summary.md`, and one console
line. In CI it appears in each lens job's summary and, via a
`bpr-attempt-ledger-<lens>` artifact, in the gate's summary, where it also names
why a missing lens failed. The ledger is display only and never changes a
verdict.

- **Served model** comes from pi's `responseModel`, which pi sets when the
  provider reports a model other than the one requested. A difference is
  flagged as **MISMATCH**, and a line outside the collapsed table counts them.
  A provider prefix (`openrouter/…`), a thinking suffix (`:high`) or a partial
  id that pi resolved is not a mismatch; a glob pattern shows `unknown`.
- **Elapsed** is `unknown` when the runner has no duration, never 0 ms.
- **Cost** is labelled `reported` when pi marks it as the provider's billed
  cost (`usage.cost.totalFromProvider`, from OpenRouter's `usage.cost`), and
  `estimate` when pi priced it from its catalogue. It is `unknown` when it's
  missing, and is never shown as 0.
- **Endpoint** (OpenRouter's upstream provider) is not recorded by pi, so it
  is always empty.

To read these fields, the runners pass pi `--session-dir` with a private
mode-0700 directory under the system temp dir, never inside the reviewed repo,
and delete it after the run, even if reading it fails. Lenses run in parallel
with read tools rooted at the repo, so a session written inside it could be read
by another lens. If no such directory can be made (for example `TMPDIR` points
into the repo), pi runs with `--no-session` and the served model and cost read
`unknown`. In CI the gate reads only each expected lens's own
`bpr-attempt-ledger-<lens>/<lens>.json`, and keeps only that lens's attempts. `run-local.mjs` therefore no
longer leaves sessions in `~/.pi/agent/sessions/`. Reviewers other than pi
(`codex`, `command`) record elapsed time and outcome, with unknown served model
and cost.

Report text is escaped for Markdown and bounded to 256 KiB. Long fields and
omitted display entries are marked explicitly; the original per-lens files or
GitHub reviews retain the complete findings.

## Tuning a lens for your repo

Commit `.blind-peer-review/lenses/<key>.md` and it replaces that persona for
every local path. Keys are in
[`lenses/manifest.json`](../lenses/manifest.json).

CI deliberately does **not** read those overrides on an untrusted PR: a pull
request must not be able to rewrite its own reviewer. Local harnesses do, because
you wrote the file.
