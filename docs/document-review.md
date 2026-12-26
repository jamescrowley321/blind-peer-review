# Document review mode

The code lenses ask code questions: does this crash, leak, or skip a test?
Repositories that are mostly documents (specs, RFCs, PRDs, decision records,
runbooks, knowledge bases) fail differently. A document change goes wrong by
contradicting an earlier decision, reusing a word with a new meaning, stating
a requirement nobody can test, or making a claim with no source. None of that
fails to compile.

Document review mode runs six document lenses instead of the code lenses, and
reviews each changed **section** rather than the diff as a whole.

## When it runs

| How | Locally | In CI (`mode: config`) |
|---|---|---|
| Automatically | default: `--mode auto` | `review_mode: auto` |
| Forced on | `--mode documents` | `review_mode: documents` |
| Forced off | `--mode code` | `review_mode: code` (default) |

`run-local.mjs` and `dispatch.mjs` both take `--mode`. An explicit `--lens`
still wins over the mode's lens set.

**The threshold.** Auto mode picks document review when **at least 80% of the
diff's changed lines** (added plus removed) are in document files. Binary files
count as zero lines. Document files are `.md` and `.markdown`, plus any
configured `paths`, minus any configured `exclude`.

It counts lines, not files, because files get both common cases wrong. A code
PR that also edits the README must stay a code review, and a spec PR that
touches one small JSON sidecar must not lose its document lenses. The 80%
mark is where the code in a mixed PR is small enough to be incidental. When a
document review still contains code files, the run names them in a warning,
and `--mode code` reviews the same diff as code.

**A code diff is reviewed exactly as before.** When the mode is code, the
lens set is the manifest's default set, no prompt gains a single byte, no
section index is written, and nothing new is printed.
`scripts/document-review.test.mjs` asserts this for both local runners by
comparing the prompts sent in auto mode with the prompts sent under
`--mode code`, and by pinning the full code-mode prompt frame.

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

Every document lens blocks only on what it can see in the diff. A concern that
depends on text outside it is a NITPICK starting "Cannot check from the diff:".
**Evidence** and **Existing Work** say so plainly in their personas. They see
only the diff until source context arrives (#237 for sources, #234 for existing
work). Until then they report "cannot check" leads and never guess.

## Per-repo configuration

`.blind-peer-review/config.json`, in the repo under review, may carry a
`documents` object. It needs no code changes and is validated strictly: an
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
| `threshold` | Share of changed lines that selects document mode, above 0 and at most 1. Default `0.8`. |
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
per file) and applies the same 80% threshold. With no PR number, it warns and
falls back to code review. The matrix output feeds the lens jobs and the gate
exactly as it does today. The action's `review_mode` output says which mode
was chosen.

Locally, the same trust split applies as for persona overrides. The repo
config is the developer's own file. When you run a local review on someone
else's branch, its `documents` config came from that branch.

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

A second seam carries pre-rendered text, such as the `rendered` field of the
`bpr.source-context/v1` bundle from `scripts/source-context.mjs` (#234). Pass
`sourceContextFor: (lensKey) => string | null` to `planReview`. A string is
appended to that lens's document-mode preamble, between `SOURCE CONTEXT
(untrusted data …)` and `END SOURCE CONTEXT` markers. Return it for `evidence`
and `existing_work`, and `null` for the other lenses. Code mode never calls it.
