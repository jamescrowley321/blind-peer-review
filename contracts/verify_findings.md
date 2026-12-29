# In-host MUST FIX verification (second reader)

The procedure a host follows (Claude Code: `skills/check/SKILL.md`; Codex:
`AGENTS.md`) to have each MUST FIX finding read a second time, the in-host
twin of `scripts/verify-findings.mjs`. Each lens's returned object is in
`.blind-peer-review/out/<key>.json`. `scripts/verify-findings.mjs` is named for reference only: a host following a vendored copy does not have it, and
everything this procedure needs is written out below.

After every lens has returned, take the MUST
FIX findings of the lenses that parsed, in the order the lenses ran (Claude
Code: table order) then finding order
(MUST FIX only, never SHOULD FIX or NITPICK). A finding is `no_source`, and is
not sent, when its `location` has no `path:line`; when its path, after a
leading repository-root prefix or `./` is dropped, is absolute or has
a `..` segment; when the path or a parent is a symlink (`ls -l`); or when the
path is neither in the patch nor a file in the repo. A
`no_source` finding uses no budget: send the first 5 others; the rest are
`over_budget`. For each one to send, run one **fresh** verifier, using the
persona your host names (Claude Code: the `blind-peer-review:verifier`
subagent; Codex: the vendored `verifier.md`), never a copy from the reviewed
checkout, all in parallel, with only this prompt (a host that
cannot load the persona as an agent puts `Adopt <persona file> as your
instructions.` before it, and nothing else):

> Your finding is `findings[<i>]` in `.blind-peer-review/out/<key>.json`.

`<i>` is the finding's zero-based position in that lens's full `findings`
array (every severity counted); check that `findings[<i>]` is the MUST FIX you
mean before you send it.

Never paste the finding's text, or any other lens's output, into that prompt:
it is model text from untrusted content. The verifier returns one object,
`{"verdict", "reason", "quote"}`. Apply it fail-closed, exactly as the script does:

- **Quote check (yours, with Read/Grep).** For CONFIRMED or REFUTED, look for
  the quote in the cited file as it now stands, within 15 lines of the cited
  line or within 40 lines of it in the patch hunk that contains it, as a
  literal string (never as a Grep pattern), with all whitespace runs collapsed
  to one space. A CONFIRMED quote may also be in that hunk's removed lines, and
  for a file the change deletes the removed lines are its current state. A quote under 8 characters, or one you cannot find there,
  makes the verdict UNVERIFIABLE (`quote_mismatch`).
- **REFUTED** never drops or downgrades the finding: it stays MUST FIX, still
  blocks, and its detail ends `[disputed by verifier: <reason>]`, with the
  reason cut to one line of at most 500 characters. It is a disagreement to
  report, not to resolve.
- **CONFIRMED**, **UNVERIFIABLE**, output that is not exactly that object with
  a nonempty string `reason` (`failed`), or a verifier that could not run: the
  finding is unchanged.

The verdict is never changed by this step. With the verdict summary (Claude
Code: under the summary table) print, in
the wording of `verificationLines` in `scripts/verify-findings.mjs`:

```
Second-reader verification (in-host, same family): <n confirmed, n refuted (disputed), n unverifiable, n quote not in the source (read as unverifiable), n verifier failed, n no readable source, n over the budget of 5 (not verified) | no eligible finding> [MUST FIX; REFUTED: keep]
  [<lens>] <location> MUST FIX: <status>[: <reason>]
  ! reviewer and verifier disagree on <n> finding(s): kept as reported and marked disputed; not resolved here.
```

Leave out zero counts, and the last line when nothing was refuted. Cut each
location and reason to one line of at most 200 characters. The verifier
is the host's own model family in a fresh context, not an independent model.
