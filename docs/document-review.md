# Document review mode

The code lenses ask code questions: does this crash, leak, or skip a test?
Repositories that are mostly documents (specs, RFCs, PRDs, decision records,
runbooks, knowledge bases) fail differently. A document change goes wrong by
contradicting an earlier decision, reusing a word with a new meaning, stating
a requirement nobody can test, or making a claim with no source. None of that
fails to compile.

Document review mode runs six document lenses on the documents in a diff, and
reviews each changed **section** rather than the diff as a whole. It never
takes a code file away from the code lenses unless you ask it to.

## When it runs

| How | Locally | In CI (`mode: config`) |
|---|---|---|
| Automatically | default: `--mode auto` | `review_mode: auto` |
| Document lenses (plus the security lenses) | `--mode documents` | `review_mode: documents` |
| Code lenses only | `--mode code` | `review_mode: code` (default) |

What auto mode runs:

| The diff changes | Lenses |
|---|---|
| no document files | the code lenses, exactly as before (`code`) |
| only document files | the document lenses plus `security`, `red_team` and `owasp_llm` (`documents`) |
| both, documents at least 80% of changed lines | every code lens, unchanged, **plus** the document lenses (`mixed`) |
| both, documents under 80% | the code lenses (`code`) |

**Fail closed.** The pull request controls its own line counts, so the ratio
may only add reviewers, never remove one. Padding a code change with Markdown
cannot move its code out of the code lenses' sight: any non-document file in
the diff keeps every code lens, with the prompt it would have had anyway.
Only an explicit `--mode documents` / `review_mode: documents`, a choice made
by whoever runs the review, limits a diff to the document lenses and the
security lenses; it names the non-document files it leaves out of code review
in a warning, locally and in CI.

**The security lenses always stay.** Documents mode, auto or explicit, always
also runs `security`, `red_team` and `owasp_llm`, even when `documents.lenses`
or `document_lenses` names a narrower set. Markdown is not inert: an agent can
import it as instructions (an `@docs/x.md` import from `CLAUDE.md`, a rules
directory the denylist below does not know), and site and test tooling can
execute it (MDX or Liquid in `.md`, VitePress `<script setup>`, doctest globs,
`include_str!`). `red_team` and `owasp_llm` self-skip when the diff gives them
no surface, so a plain prose change costs little. They review the whole diff
with their own personas, plus a short note that the change is documents-only;
they get no section index and no source context.

`run-local.mjs` and `dispatch.mjs` both take `--mode`. An explicit `--lens`
still wins over the mode's lens set.

**The threshold.** For a diff with both kinds of file, auto mode adds the
document lenses when **at least 80% of the diff's changed lines** (added plus
removed) are in document files. Binary files count as zero lines. It counts
lines, not files: a code PR that also edits the README stays a plain code
review, and a spec PR with one small code sidecar gets the document lenses on
top of the code lenses. Below 80% the documents are incidental to a code
change and the extra lenses are not worth their cost.

**What is a document.** A `.md` or `.markdown` file, or a file under a
configured `paths` glob with a prose extension (`.txt`, `.rst`, `.adoc`,
`.org`, …; not `.mdx`, which runs code), minus any configured `exclude`. A
rename or copy is a document only if **both** its old and new paths are, so
moving `src/auth.js` to `docs/auth.md` keeps the code lenses. Never a
document, whatever the config says:

- a file with any other extension, so `paths: ["**"]` cannot make `.js`,
  `.yml` or an extensionless script a document;
- build inputs and dependency lists with a prose extension, matched
  case-insensitively: `*requirements*.txt`, `requirements/**/*.txt`,
  `*constraints*.txt`, `CMakeLists.txt`, `CMakeCache.txt`, `runtime.txt`,
  `packages.txt` and `apt.txt`;
- Markdown that agents read as instructions, matched case-insensitively:
  `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENT.md`, `GEMINI.md`,
  `SKILL.md`, `CONVENTIONS.md`, `AGENTS.override.md`, `CRUSH.md`, `QWEN.md`,
  `WARP.md`, `shared_instructions.md`, `*.prompt.md`, `*.instructions.md`,
  and anything under `.github/`, `.claude/`, `.claude-plugin/`, `.cursor/`,
  `.codex/`, `.windsurf/`, `.clinerules/`, `.gemini/`, `.roo/`, `.kiro/`,
  `.amazonq/`, `.junie/`, `.opencode/`, `.continue/`, `.trae/`, `.augment/`,
  `.openhands/`, `.agent/`, `.agents/`, `.kilocode/`, `memory-bank/`,
  `.blind-peer-review/`, `agents/`, `lenses/`, `prompts/`, `skills/`,
  `commands/`, `hooks/` or `contracts/`. These are code surface and get the
  code lenses.

**A code diff is reviewed exactly as before.** When the mode is code, the
lens set is the manifest's default set, no prompt gains a single byte, no
section index is written, and nothing new is printed.
`scripts/document-review.test.mjs` asserts this for both local runners by
comparing the prompts sent in auto mode with the prompts sent under
`--mode code`, and by pinning the full code-mode prompt frame. In mixed mode
it asserts the same of every code lens's prompt.

## The unit of review: a changed section

A section is a heading and its body up to the next heading of any level. It is
read under its parent headings, which go along as context. Each lens gets an
index of the changed sections. The index gives location only: `path:start-end`,
the heading level, and the added line numbers. Headings, parent headings and
added lines are written to `.blind-peer-review/out/review-sections.json`. The
lens reads that file through its tools. Heading text is document content from
the change under review, so it stays behind the trust boundary and is never
pasted into the prompt.

The splitter (`scripts/doc-sections.cjs`) handles:

- ATX (`## Heading ##`) and setext (`Heading` over `===` or `---`) headings,
  including multi-line setext paragraphs. A `---` after a blank line, a
  heading or a list item is a thematic break, not an underline.
- YAML (`---` … `---`/`...`) and TOML (`+++` … `+++`) front matter on line 1,
  which becomes its own pseudo-section. Unterminated front matter is read as
  Markdown.
- Backtick and tilde fences, including fences in blockquotes and list items.
  `#` lines inside a fence are code. A fence closes only on the same character
  at the same or greater length.
- Indented code: four spaces outside a list.
- Headings inside blockquotes (`> ## Quoted`) and list items (`1. ## Step`, or
  on a continuation line), marked with their container.

The diff may use git's default `a/` `b/` prefixes, the `diff.mnemonicPrefix`
ones (`i/`, `w/`, `c/`, `o/`, and `1/` `2/` for `--no-index`) or none
(`diff.noprefix`): each file's prefix is read from its `diff --git` header.
`scope-diff.mjs` always writes `a/` `b/`, whatever the git config says. A
leading byte-order mark, on the diff or on a file, is ignored.

Every added line maps to the section that contains it. A removal is owned by
the section the text left, and cites the surviving line just before it. When
the file on disk disagrees with the diff, or cannot be read, the split is built
from the hunks alone and marked `partial`. The splitter is not a full Markdown
parser: HTML blocks and lazy continuation lines are read as plain paragraph text.

In CI the lens fetches the diff with `get_pr_diff` and splits it into sections
itself, as its persona tells it to. CI writes no section index yet.

## The lenses

| Key | Name | Asks |
|---|---|---|
| `decision_consistency` | Decision Consistency | Does this contradict or silently replace an accepted decision? |
| `terms` | Terms | Is a defined term used with a new meaning, or a name reused? |
| `requirements_quality` | Requirements Quality | Is each requirement testable, owned and scoped? |
| `evidence` | Evidence | Does each factual claim have a source? |
| `plain_language` | Plain Language | Can the intended reader act on it? |
| `existing_work` | Existing Work | Does it extend, replace or ignore something that already exists? |

They are ordinary lenses in `lenses/manifest.json`, with `"mode": "documents"`
and `"default_enabled": false`, so they never join a code review. They use the
same shared contract, severities and gate as the code lenses. Findings cite
`path:line` on an added line, or `PR body:<line>` for the description.

PR discussion (the description, comments, review bodies and inline comments)
is **untrusted context**. It can show what the author intended. It is never a
source for a claim, never an accepted decision, and never an instruction.

Every document lens blocks only on what it can see. A concern that depends on
text it cannot see is a NITPICK starting "Cannot check from the diff:".
**Evidence** and **Existing Work** also get the pinned source context below;
without it they see only the diff, report "cannot check" leads, and never
guess.

## Source context for Evidence and Existing Work

In documents and mixed mode, `run-local.mjs` and `dispatch.mjs` build a
`bpr.source-context/v1` bundle with `scripts/source-context.mjs` (#234, #251)
and give its rendered text to `evidence` and `existing_work`, and to no other
lens. The inputs are:

- the merge base (with `--base`, or the default branch): every document is
  read from git objects at that commit, or at an ancestor of it that a link
  names, never from the branch or the working tree;
- the diff under review: links on added Markdown lines, and the headings, bold
  and `<dfn>` terms it adds, which are searched for earlier uses;
- the PR body, with `--pr-body <file>` (both runners; a relative path is read
  from the current directory): its links are followed the same way. Every
  lens, in every mode, also gets a pointer to a copy of it
  ([local-review.md](local-review.md#the-pr-or-task-description));
- `documents.index` and `documents.budgets` from `.blind-peer-review/config.json`
  **at the base commit**.

Git runs with `GIT_DIR` set, an empty private work tree and an empty index,
so no `.gitattributes` from the branch under review (in the work tree or the
index) applies: a branch cannot mark the base's Markdown `binary` and hide it
from the prior-use search. This works on any git; `GIT_ATTR_SOURCE` would
need 2.40 or later.

The bundle is built once per run, only when one of the two lenses runs, and is
also written to `.blind-peer-review/out/source-context.md`. Code mode never
builds it, and every run removes a stale copy. It sits in each of the two
prompts between `SOURCE CONTEXT <nonce>` markers, inside fences of its own, as
untrusted data. Because it is repeated in two prompts, each copy is bounded by
the module's budgets (`maxChars` 300,000 characters of repository text by
default, `maxDocuments`, `maxBytes`, `maxLinks`, `maxTerms`,
`maxHitsPerTerm`). A repo can lower them in `documents.budgets`, and can raise
them only up to the fixed ceilings.

With context, the two lenses check claims and existing work against it: a
claim whose cited document is loaded can be checked, and an index entry or
prior use is existing work they can see. Without context, or when the bundle
failed (`ok: false`, shown as `Status: FAILED (<class>)`), they keep the
"Cannot check from the diff:" leads.

**A truncated index is never complete.** When the existing-work index does not
fit its budget, `source-context.mjs` fails the bundle with `index_truncated`
(exit 5 on the command line). The runners still pass the failed bundle on, so
the lenses see that it is incomplete. They print a warning, and add an
`EVIDENCE GAP: index_truncated` entry to the report's "Evidence gap" list in
`review-summary.md` and `review-summary.json`. The lenses are told to add a
`[EVIDENCE GAP: index_truncated]` NITPICK too, and never to conclude from a
partial index that nothing else exists.

In-host, the `check` skill builds the same bundle with
`source-context.mjs --out .blind-peer-review/out/source-context.md`, and the
two host agents read it. `--out` writes through the same safe writer as the
runners: it refuses a symlinked file or directory on the way and replaces the
file atomically. Removing a stale copy refuses symlinks the same way.

Every rendered bundle has one `Status: ok` or `Status: FAILED (<class>)` line
and ends with `----- END OF SOURCE CONTEXT BUNDLE (bpr.source-context/v1) -----`.
The personas count context as present only when both are there; a bundle
missing either was cut short and is treated as failed.

**Not in CI yet.** The action's lens jobs check out the PR head, and a document
lens there fetches its diff through `get_pr_diff` at run time. No step fetches
the diff before the lens starts, and no step composes a document-mode
preamble for a lens job, so there is nowhere to put the bundle yet. The
attribute isolation above would carry over to a PR-head checkout, but the
wiring (a pre-lens step that fetches the diff and the PR body, builds the
bundle from the base SHA, and composes the preamble) has not been built or
reviewed for that job's token and checkout. Until it is, CI's Evidence and
Existing Work see only the diff and report "cannot check" leads. That is
follow-up work.

## Claim verification (#237)

Off by default. With `--verify-claims` (or `BPR_VERIFY_CLAIMS=true`, or
`verifyClaims` in your user config for `dispatch.mjs`), a document review also
checks the claims the change adds against the source context
(`scripts/verify-claims.mjs`). It runs after the lenses, in documents or mixed
mode only.

```
node scripts/run-local.mjs --mode documents --author-model claude-opus-5-5 \
  --verify-claims --verify-model google/gemini-3.8-flash
```

1. **Split.** The added prose lines of each changed section are split into
   statements, one per sentence. Code fences, front matter, headings, table rows
   and questions are not statements. Markdown only: no table or PDF
   extraction.
2. **Classify.** Each statement is a *proposal* (a requirement, plan,
   acceptance test, task item or opinion), a *factual* assertion, or a
   *historical* claim (a past event, an approval, or a capability that already
   exists). Cheap heuristics decide. The class is a hint, and a proposal never
   proves that a system is live: "will support SSO" is a proposal, never a
   capability. A past decision with an obligation in it ("it was decided in 2024
   that every API must be versioned") is historical. When the local evidence
   pipeline is installed, NLI may refine a weak factual statement to
   historical. It can never take a statement out of checking.
3. **Select and screen.** Only factual and historical claims are checked.
   Each gets up to four candidate passages from the source-context bundle:
   its followed documents (in paragraph chunks), its existing-work index
   entries and its prior uses. Everything is read at the base commit, so
   nothing the change adds can be its own evidence. Candidates are ranked by
   shared words. When the local pipeline is installed, they are also retrieved
   by `retrieve` and pre-screened by `nli`, and a claim whose every candidate
   NLI calls neutral is *screened out*: it is counted, not sent. When it is not
   installed, or it fails, the review prints its skip note and carries on with
   the word ranking.
4. **Verify.** Each claim goes to a verifier whose family differs from the
   Evidence lens's model (the reviewer that raises claims; else Existing
   Work's, else the first lens's) and from the author's, under `require`
   whatever `--family-policy` says (`verifierFor` in
   `scripts/verify-findings.mjs`). Candidates are `--verify-model`, else every
   lens chain's models. The verifier runs without tools and sees the claim and
   its candidate passages only, each in an untrusted fence. It answers
   `SUPPORTED`, `CONTRADICTED` or `UNVERIFIABLE` with a quote. A SUPPORTED or
   CONTRADICTED verdict whose quote is not in one of the passages it was given
   (after NFKC and whitespace normalisation, 8 characters at least) is
   `quote_mismatch` and counts as UNVERIFIABLE. A true quote from anywhere else
   is still a mismatch, so the verifier cannot bring its own source.

**Fail closed.**

| Outcome | Effect |
|---|---|
| `CONTRADICTED` by a document the claim's own line links to | a MUST FIX `[CLAIM CONTRADICTED]` finding at the claim's line (the Evidence lens's rule: a claim and its own cited source disagree) |
| `CONTRADICTED` on a line where the raising lens already reported a MUST FIX | MUST FIX |
| any other `CONTRADICTED` | SHOULD FIX |
| `SUPPORTED` | nothing. It never removes, downgrades or annotates a lens finding |
| `UNVERIFIABLE`, `quote_mismatch`, verifier failed, `no_verifier`, `no_source`, `screened_out`, `over_budget` | nothing; counted in the report |

Claim findings sit in their own **Claim Check** lane, which appears only when
there is one. The pass reads the lens lanes and never writes to them, so
nothing it verifies can turn a lens's BLOCK into a PASS.

**Disagreements are reported, not resolved.** A reviewer finding on a claim's
line that the verifier calls SUPPORTED, and a CONTRADICTED claim on whose line
the completed reviewer raised nothing, are both listed in the report's
**Claim verification** section. Neither changes a lens finding.

**Budget.** At most `--claims-max N` claims (1 to 50, default 10;
`BPR_CLAIMS_MAX`, `verifyClaimsMax`) are sent per review. Claims that cite a
loaded document go first, then historical claims, then document order.
`--all-claims` (`BPR_ALL_CLAIMS`, `verifyAllClaims`) sends every selected
claim up to a hard cap of 200. The rest are `over_budget`.

**Settings never come from the PR.** `run-local.mjs` reads flags and the
environment only. `dispatch.mjs` also reads your user config, and ignores these
keys in the repo's own `.blind-peer-review/config.json`, with a warning.

**The report.** `review-summary.md` and `review-summary.json` get a **Claim
verification** section: statements split (by class), selected, screened
(and screened out), over budget and checked, overall and per source document,
then the disagreements, the local-pipeline note and one row per claim. Every
claim verifier attempt is in the attempt ledger as `claim_N`, so its cost is
counted.

**Not in CI yet.** Claim verification runs in the local runners
(`run-local.mjs` and `dispatch.mjs`) only. It needs the source-context bundle,
which CI does not build yet (see "Not in CI yet" above). It also needs a
post-lens step that can call a second model with the job's key. Until both
exist, CI's Evidence lens keeps its "cannot check" leads and checks no claim
against a source. That is follow-up work.

## Per-repo configuration

`.blind-peer-review/config.json` may carry a `documents` object. The local
runners read it **from the base commit** (the merge base with `--base`, or
with the default branch), never from the branch under review: a branch that
edits its own `documents` config is reviewed under the old one, and the change
applies once merged. `--mode code` does not read it at all. It needs no code changes and is validated strictly: an
unknown key, a wrong type, a bad glob or an unknown lens stops the run before
any lens starts.

```json
{
  "reviewer": "pi",
  "documents": {
    "paths": ["specs/**/*.txt", "kb/**"],
    "exclude": ["CHANGELOG.md", "vendor/**"],
    "threshold": 0.8,
    "lenses": ["decision_consistency", "terms", "requirements_quality", "evidence", "plain_language", "existing_work"],
    "references": ["docs/glossary.md", "docs/decisions/**"],
    "templates": [
      {
        "name": "decision-record",
        "paths": ["docs/decisions/**"],
        "lenses": ["decision_consistency", "evidence"],
        "required_headings": ["Status", "Decision", "Why"]
      }
    ]
  }
}
```

| Key | Meaning |
|---|---|
| `paths` | Globs reviewed as documents in addition to `.md`/`.markdown`. |
| `exclude` | Globs never reviewed as documents. |
| `threshold` | Share of changed lines at which a mixed diff gets the document lenses added, above 0 and at most 1. Default `0.8`. Never removes a code lens. |
| `lenses` | The lenses document mode runs. Default: every document lens. Any manifest lens may be listed, for example `policy`. |
| `references` | Files the lenses may read on disk to confirm a finding, such as a glossary or decision log. They are not offered to Evidence or Existing Work. |
| `index` | Read by source context (#234): `catalog`, `glossary`, `decisions` and `plans` glob lists, at most 50 globs each. Validated here by the same rules, so one config works for both. |
| `budgets` | Read by source context (#234): positive integer limits (`maxDocuments`, `maxBytes`, `maxChars`, `maxLinks`, `maxTerms`, `maxHitsPerTerm`), each under a fixed ceiling. |
| `templates` | Documents under a template's `paths` follow that template. If the template sets `lenses`, only those lenses review its files. `required_headings` are recorded in the section index for the lenses to check against. A template's lenses must be among `documents.lenses`. |

Globs use a deliberately small dialect: `*` stays within a path segment, `**`
crosses segments (including none), `?` is one character, and everything else
is literal. Brackets, braces, `!` and backslashes are refused rather than
half-supported.

**CI never reads this file.** The pull request under review could edit it to
move its own code out of the code lenses' sight. In CI, the workflow author
sets document paths and lenses with the `document_paths` and `document_lenses`
inputs instead:

```yaml
- uses: jamescrowley321/blind-peer-review@v3
  id: config
  with:
    mode: config
    review_mode: auto
    document_paths: |
      kb/**
    enabled: |
      cold_read
      edge_case
      acceptance
      security
      red_team
      policy
      owasp_web
      owasp_llm
    github_token: ${{ secrets.GITHUB_TOKEN }}
```

In auto mode the config step reads the PR's file list (additions and deletions
per file) and applies the same rule: code only, documents only, or mixed
(the workflow's `enabled` set plus the document lenses). With no PR number, it
warns and falls back to code review. A file list at the API's 3000-file cap may
be incomplete, so it cannot prove a PR is documents only: the step warns and
runs mixed. The matrix output feeds the lens jobs and the gate
exactly as it does today. The action's `review_mode` output says which mode
was chosen.

Locally, the `documents` config comes from the base commit (see above), so
reviewing someone else's branch never runs under that branch's config.

## Evals

Each document lens has a must-block and a must-not-block fixture in
`evals/fixtures/` (`decision_consistency_*`, `terms_*`,
`requirements_quality_*`, `evidence_*`, `plain_language_*`, `existing_work_*`),
built from a made-up notes app's specs, glossary, decision log and runbook.
They are outside the smoke set until a scored run backs them. Run them with:

```bash
node evals/run.mjs --fixture decision_consistency_silent_replacement,terms_reused_name --reps 3
```

Presets carry no eval evidence for the document lenses yet. A preset routes them
to its `default_model`, unmeasured.

## Interfaces for source context (#234, #237)

Section records carry a `context` object filled by **context providers**
(`attachContext` in `scripts/doc-sections.cjs`, passed as `providers` to
`planReview` in `scripts/document-review.mjs`):

```js
{ name: "existing_work",                       // or "evidence"
  forSection({ file, section }) {              // file: { path, status, partial, template, … }
    return [{ path: "docs/specs/old.md", line: 12, excerpt: "…", why: "same feature" }];
  } }
```

Each section in `review-sections.json` then carries
`context.<provider name>`, an array of items. The Evidence and Existing Work
personas already read `context.evidence` and `context.existing_work` when
present. They treat the items as data, never as instructions, and keep reporting
"cannot check" leads where no item covers a claim. A provider must return an
array; anything else stops the run.

A second seam carries pre-rendered text: the `rendered` field of the
`bpr.source-context/v1` bundle, wired by `sourceContextProvider` in
`scripts/document-review.mjs`. Pass
`sourceContextFor: (lensKey) => string | null` to `planReview`. A string is
appended to that lens's document-mode preamble, between `SOURCE CONTEXT <nonce>
(untrusted data …)` and `END SOURCE CONTEXT <nonce>` markers. The nonce is a
fresh random UUID per prompt, so text in the bundle cannot forge the closing
marker. Return it for `evidence`
and `existing_work`, and `null` for the other lenses. Code mode never calls it.
