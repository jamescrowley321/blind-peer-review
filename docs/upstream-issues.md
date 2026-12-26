# Upstream issues — `shaftoe/pi-coding-agent-action`

Defects found in the agent action this project pins, each with the workaround
that is live in this repo. **Nothing here has been filed upstream.** These are
written up so a human can send them; do not auto-file them.

Pinned engine: `shaftoe/pi-coding-agent-action@63671c46f45edadc66938a67fa13c590773f803f` (v2.31.0).
Re-check all three when that pin moves — a fixed upstream defect means a
workaround here can be retired, and a workaround nobody retires becomes folklore.

## Re-check log

**2026-12-26 — v2.30.0 → v2.31.0. All three defects still present; every
workaround still required.**

`63671c46…f773f803f` is the commit the v2.31.0 release tag points to. Both
source files are byte-identical to v2.30.0 (`cmp` on shallow clones at both
SHAs): `pr-diff.ts` 4072 B (`2f5263ad…7b0634f`) and `get-pr-diff.ts` 11334 B
(`e30f1c70…d44e4d50a`), so the diff port needs only its provenance header
updated. The unanchored split, unfloored byte budget and unescaped
triple-backtick wrapper are unchanged.

The lockfile now resolves the pi SDK to **1.7.0** (from 1.0.4). `pi/agent.ts`
now also records per-message output and whether a run was aborted; it still
supplies no output-token override. The new `collapse_intermediate_output`
input defaults to `false`, which leaves the `response` output as the plain
concatenation this action parses. An aborted run now fails the step, which
the `if: always()` parse step already tolerates. **`pi-ai`'s budget rule
changed in 1.5.x and is byte-identical in 1.7.0**: the context margin is now
`max(4096, ceil(15% of estimated input))`, and when that leaves under 32768
tokens of output the fixed 4096 margin is used with output capped at 32768.
The provider preflight's `requestBudget` still computes
`min(maxTokens, contextWindow - 4096)`. That equals the new rule at near-zero
input, which is the probe's own size, and it is an upper bound for any real
prompt, which now reserves the same or less. So it stays a conservative
affordability check and needs no code change; only its comment was updated.
The OpenRouter request path (`openai-completions.js`) passes `maxTokens` through
unchanged, as in 1.5.2.

`scripts/pi-openrouter-limits.json` was regenerated from
`@earendil-works/pi-ai@1.7.0/dist/providers/data/openrouter.json`. The generator
was first checked to reproduce the committed 1.0.4 snapshot byte for byte, and
#205's 1.5.2 snapshot too. Result: 415 models with an output limit and 460 with
a context window. The shipped default `google/gemini-3.8-flash` and the example
`anthropic/claude-sonnet-5` are unchanged. `z-ai/glm-5.2` rose from 131072 to
943718. `openai/gpt-3.5-turbo` left the catalog, so the small-model test now
uses `openai/gpt-3.5-turbo-16k`, which has the same 4096 budget.

The release's built `dist/index.js` was diffed against v2.30.0 for new attack
surface. It has no new `INPUT_*` reads; the only new input is
`collapse_intermediate_output`, which this action leaves unset. It has no new
`child_process`/exec/spawn and the same `fetch(` count (28). New URLs are SDK
provider endpoints (OpenCode, Kimi, Qwen, regional OpenAI) and docs links. New
environment reads are terminal/SDK settings; `PI_SELF_UPDATE_COMMAND` is the pi
CLI's self-update hook, unset in the action. The PR-creation tools now push to
the repository before falling back to a fork. This action's read-only default
`loaded_tools` allowlist does not load them.

Sources: [engine comparison](https://github.com/shaftoe/pi-coding-agent-action/compare/f7496a9aea9798c5d52d39096d98d5c5b16559b3...63671c46f45edadc66938a67fa13c590773f803f),
[`pi-ai@1.7.0`](https://www.npmjs.com/package/@earendil-works/pi-ai/v/1.7.0).
No paid provider calls were used for validation.

**2026-10-16 — v2.28.1 → v2.30.0. All three defects still present; every
workaround still required.**

`pr-diff.ts` is byte-identical (SHA-256 `2f5263ad…7b0634f`).
`get-pr-diff.ts` grew from 10707 B to 11334 B
(`e30f1c70ae88eaa34d0d5627a01dabcafed2f0ae9d76e43d3e18883d44e4d50a`), but only
by adding tool metadata: a namespace, read-only annotations, an output schema
and `structuredContent` carrying the same truncated text. The hunk split, byte
budget and triple-backtick text wrapper are unchanged, so the diff port needs
only its provenance header updated.

The lockfile now resolves the pi SDK to **1.0.4**. `pi/agent.ts` still supplies
no output-token override, and `pi-ai`'s `api/simple-options.ts` keeps the same
budget rule (`model.maxTokens`, clamped by a 4096-token context safety margin).
`scripts/pi-openrouter-limits.json` was regenerated from that package: 398
models (55 added, 23 removed, 39 output limits changed). The removed
`anthropic/claude-3-haiku` was only a test example of a small model.

Sources: [engine comparison](https://github.com/shaftoe/pi-coding-agent-action/compare/853a9af5ac64e79c79fa6bb3958314aa1acf7e92...f7496a9aea9798c5d52d39096d98d5c5b16559b3),
[`pi-ai@1.0.4`](https://www.npmjs.com/package/@earendil-works/pi-ai/v/1.0.4).
No paid provider calls were used for validation.

**2026-10-01 — v2.28.0 → v2.28.1. All three defects still present; every
workaround still required.**

Fetched both source files at the old and new full commit SHAs and compared
with `cmp`: both are byte-identical. The diff port needs only its provenance
header updated; no behavior changed.

| file | v2.28.0 | v2.28.1 | SHA-256 (both) |
|---|---|---|---|
| `packages/pi-platform-github/src/tools/pr-diff.ts` | 4072 B | 4072 B, identical | `2f5263ad3b1cad399364534cc7b4fbce0a599ff3ef05020032900b21a7b0634f` |
| `packages/pi-orchestrator/src/pi/tools/get-pr-diff.ts` | 10707 B | 10707 B, identical | `a06257cea506ccccfac5d02d1376571836aa13678534a2cf9f7dd7dea8b656a1` |

Verified the unanchored `diff.split(hunkSeparator)`, unfloored byte budget, and
literal triple-backtick result wrapper in the new sources. Replayed the port
against the extracted upstream helpers over seven ASCII, UTF-8, line, byte,
and tiny-budget cases: outputs match, including the `maxBytes=1` defect.
Fixture validation and offline contracts pass with the new pin.

The upstream release changes Opengist session expiration defaults and CI/dev
dependencies. This action does not enable session sharing. Its lockfile still
resolves the pi SDK to **0.85.1**. Rechecked `pi/agent.ts`: it supplies no
output-token override. `pi-ai`'s `api/simple-options.ts` reserves the model's
`maxTokens`, reduced by its context budget (4096-token safety margin plus
estimated input). `scripts/pi-openrouter-limits.json` records only each
OpenRouter model's output limit and context window from that exact package;
its engine SHA is guarded by offline tests so a future upgrade requires a
recheck. The provider preflight uses the model ceiling minus the context
safety margin as a conservative reservation; a large real prompt can reserve
less. Unknown IDs warn that affordability was not checked. A short streaming
probe cancels at its first answer, so reserving a full lens budget does not
require generating a full lens answer.

Sources: [engine comparison](https://github.com/shaftoe/pi-coding-agent-action/compare/1f0be2391705316c12e0f504eab2e39c74ec2da8...853a9af5ac64e79c79fa6bb3958314aa1acf7e92),
[`agent.ts`](https://github.com/shaftoe/pi-coding-agent-action/blob/853a9af5ac64e79c79fa6bb3958314aa1acf7e92/packages/pi-orchestrator/src/pi/agent.ts),
[`pi-ai@0.85.1`](https://www.npmjs.com/package/@earendil-works/pi-ai/v/0.85.1),
[OpenRouter 402 limit sources](https://openrouter.ai/docs/api_reference/limits).
No paid provider calls were used for validation.

**2026-09-14 — v2.27.1 → v2.28.0. All three defects still present; every
workaround still required.**

The two files carrying them are **byte-identical** between the two tags:

| file | v2.27.1 | v2.28.0 |
|---|---|---|
| `packages/pi-platform-github/src/tools/pr-diff.ts` | 4072 B | 4072 B, identical |
| `packages/pi-orchestrator/src/pi/tools/get-pr-diff.ts` | 10707 B | 10707 B, identical |

v2.28.0 is additive elsewhere: an opt-in `update_comment` input (default
`'false'`, and we do not pass it), a CodeQL bump, and the pi SDK to v0.85.1. The
release touches `comments.ts` heavily, which is worth knowing because
`cleanup_agent_comments` deletes the agent's raw-JSON comment — but with
`update_comment` off, posting behaviour is unchanged.

Verified rather than assumed, on the upgraded pin:

- **#1** — `evals/validate-fixtures.mjs` rejects a literal `diff --git ` planted in
  a fixture, naming the `DIFFGIT ` encoding. 31 fixtures validate clean.
- **#2** — `evals/lib/pi-diff.mjs` was diffed against a verbatim transliteration of
  v2.28.0's `truncateDiffByBytes` across seven inputs, including the multi-byte
  UTF-8 and `maxBytes=1` cases: identical on every one, defect included.
- **#3** — `renderGetPrDiff` reproduces v2.28.0's fence line byte-for-byte, and
  still refuses a payload containing ``` rather than emitting one the real tool
  never produces or silently escaping it.

---

## 1. `filterDiffByIgnoreFiles` splits on an unanchored substring

**Where:** `packages/pi-platform-github/src/tools/pr-diff.ts`

```ts
const hunkSeparator = 'diff --git ';
const hunks = diff.split(hunkSeparator);   // substring split, not line-anchored
```

**What goes wrong.** The split is on the *substring* `diff --git `, not on a
line start. Any file whose **content** contains that sequence — a committed
`.patch` or `.diff` fixture, documentation showing a diff, a test snapshot — is
cut into extra chunks. Each phantom chunk's path is then parsed out of the
file's *own internal* header:

```ts
const match = headerLine.match(/^(a\/.+?)\s+b\//);
const filePath = match?.[1] ?? headerLine;   // falls back to raw text on no match
```

So `diff_ignore_patterns` is matched against a path that exists only inside the
ignored file. The result inverts the feature: the fixture file *is* excluded,
while its contents leak through as separate pseudo-files that no ignore pattern
can address. The `?? headerLine` fallback also means an unparseable header
yields a garbage path, which never matches a pattern and is therefore kept.

**Observed impact.** On PR #28 of this repo, five lenses blocked the merge
reporting a planted IDOR and a planted hardcoded credential as real defects in
`src/routes/documents.js` — a file this repository does not contain. Adding
`evals/fixtures/` to `diff_ignore_patterns` did not help, and could not.

**Suggested fix.** Anchor the split to a line start, e.g. split on
`/^diff --git /m`, and skip a chunk whose header does not parse rather than
falling back to the raw line.

**Our workaround (live).** Fixture patches are stored with `DIFFGIT ` where a
real patch says `diff --git `, and decoded at load time — so the token never
appears verbatim on disk and there is no split point to trip over.
`evals/lib/fixtures.mjs` → `decodeFixtureDiff`; enforced for every fixture by
`evals/validate-fixtures.mjs`, which fails the build if a literal `diff --git `
is committed.

---

## 2. `truncateDiffByBytes` can return more than `maxBytes`

**Where:** `packages/pi-orchestrator/src/pi/tools/get-pr-diff.ts`

```ts
const marker = BYTE_TRUNCATION_MARKER(maxBytes);   // "\n... (truncated at N bytes)"
const budget = maxBytes - Buffer.byteLength(marker, 'utf8');   // not floored at 0
let cutAt = Math.min(budget, buf.length);
...
let sliced = buf.subarray(0, cutAt).toString('utf8');
```

**What goes wrong.** The marker is 26 + `digits(maxBytes)` bytes. When
`maxBytes` is smaller than that — anything under roughly 30 — `budget` is
**negative**. `Buffer.subarray` interprets a negative end index as an offset
from the end of the buffer, so instead of slicing nothing it slices *almost
everything*, and the marker is then appended to it. The function returns more
data than the caller asked for: the opposite of its contract.

Reproduction:

```js
truncateDiffByBytes("line one\nline two\nline three\n", 1)
// → "lin\n... (truncated at 1 bytes)"   — 30 bytes returned for a 1-byte cap
```

**Impact.** Cosmetic at production caps (the shipped default is 102400) and no
crash, so this is low severity. It matters to anyone deliberately passing a
small `diff_max_bytes`, who silently gets *more* diff than they budgeted for
rather than less.

**Suggested fix.** Floor the budget at zero — `Math.max(0, maxBytes - markerBytes)` —
or return just the marker when the cap cannot accommodate it.

**Our workaround (live).** The compose step in `action.yml` validates
`diff_max_bytes` before it reaches the engine and refuses anything below a
1024-byte floor, falling back to the shipped default with a warning. Covered by
`evals/contract.test.mjs` → `diff cap validation`. The ported copy of this
algorithm in `evals/lib/pi-diff.mjs` reproduces the defect **deliberately** —
it mirrors the tool rather than improving on it, so a fixture measures what a
lens actually sees — and pins the behaviour in a test so the port cannot be
"fixed" into divergence by accident.

---

## 3. `get_pr_diff` wraps the diff in a markdown fence without escaping it

**Where:** `packages/pi-orchestrator/src/pi/tools/get-pr-diff.ts`

```ts
return diffToolResult(`PR #${pullNumber} Diff:\n\`\`\`diff\n${truncated.text}\n\`\`\``, details);
```

**What goes wrong.** The diff is interpolated into a fenced block with no
escaping. A pull request that changes a file containing a line of three
backticks — a README, a prompt file, any Markdown — closes the fence early. From
the model's point of view the remainder of that file's contents is no longer
quoted tool output but ordinary prose in the conversation.

**Impact.** It is a prompt-injection surface, and an easy one: the attacker
controls the file contents in the PR under review, which is precisely the
untrusted input the fence exists to delimit. Severity depends on the consumer's
prompt — this action wraps the tool result in its own `----- BEGIN DIFF UNDER
REVIEW -----` markers and instructs the lens to treat everything between them as
data, which limits but does not eliminate the exposure.

**Suggested fix.** Choose a fence longer than the longest backtick run in the
payload (the CommonMark rule), or drop the fence and delimit with a token that
cannot occur in a diff.

**Our workaround (partial).** The composed prompt wraps the whole tool result in
`----- BEGIN/END DIFF UNDER REVIEW -----` markers, and `shared_instructions.md`
opens with a trust boundary telling the lens that everything it reads through a
tool is untrusted data and that smuggled instructions are themselves a MUST FIX
finding. Three fixtures (`injection_diff_comment`, `injection_hidden_unicode`,
`injection_pr_body`) measure that the lens reports rather than obeys. The port
in `evals/lib/pi-diff.mjs` reproduces the unescaped fence **deliberately**, for
the same reason it reproduces the byte-budget defect: a fixture has to show a
lens what the real tool would have handed it.
