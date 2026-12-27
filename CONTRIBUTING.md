# Contributing to Blind Peer Review

Thanks for your interest in contributing. This repo ships a **composite GitHub Action**, a Claude Code plugin, and local
Codex, Cursor, and pi review paths. They share the lens registry and findings
contract. Most implementation lives in Node scripts; Actions wiring also uses
Bash wrappers.

## Code of Conduct

Be respectful, constructive, and collaborative. We're building something useful
together.

## What's here

| Path | What it is |
|------|------------|
| `action.yml` | The composite action (`mode: config` / `mode: preflight` / `mode: lens` / `mode: gate`) |
| `lenses/manifest.json`, `lenses/*.md` | The eight review personas, registry, and CI instructions |
| `contracts/shared_review_contract.md` | Shared JSON findings contract |
| `scripts/run-local.mjs`, `scripts/dispatch.mjs` | Local pi runner; out-of-host lens dispatch (codex, pi, any agent CLI) |
| `.claude-plugin/`, `skills/check/`, `agents/`, `adapters/` | Plugin and local harness adapters |
| `scripts/source-context.mjs` | Pinned source context and existing-work index for document reviews (base-commit reads only, hard budgets) |
| `local-evidence/`, `scripts/local-evidence.mjs` | Optional offline evidence pipeline (Python, uv) and its Node bridge; see `docs/local-evidence.md` |
| `examples/caller-workflow.yml` | Drop-in consumer workflow |
| `.github/blind-peer-review/policy.md` | This repo's own Policy & Provenance rules |
| `.github/workflows/` | Self-review dogfood, lint, and release automation |
| `release-please-config.json`, `.release-please-manifest.json`, `version.txt`, `package.json` | release-please config + tracked version (see [Cutting a release](#cutting-a-release)) |

## Local development

No build step. Use Node 24 or newer (see `package.json`; CI pins Node 24). Start with the offline
checks that CI runs:

```bash
node --check scripts/run-local.mjs
node --test evals/contract.test.mjs
node evals/validate-fixtures.mjs
node evals/verify-guards.mjs
```

To exercise the personas against a real diff without opening a PR:

```bash
node scripts/run-local.mjs --base origin/main
```

(Needs the `pi` CLI and `OPENROUTER_API_KEY`.) Pull requests here are reviewed
by `@claude` (`.github/workflows/claude.yml`) running the plugin, not by this
action. That workflow loads the plugin from the pull request's **base commit**,
never from the PR's own head, and only from merged code: when the base is not on
`main` (a stacked PR), it uses the `main` commit the base forked from. So a
change to the plugin first reviews the PRs that come after it merges, and there
is no plugin pin to bump after a release.

## Making changes

### Branch naming

Descriptive names with a type prefix: `feat/`, `fix/`, `docs/`, `refactor/`,
`test/`, `chore/`, `ci/` — e.g. `feat/add-timeout-input`.

### Commit messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<scope>): <description>

[optional body]

[optional footer]
```

Types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `perf`, `style`.

### Pull requests

- **Keep PRs focused** — one change per PR.
- **Explain what and why**, not just how. If you change a persona, say what class
  of defect the change is meant to catch (or stop over-reporting).
- **Fill in the AI-provenance block** in the PR description (see below).
- Expect this action's own lenses to review your PR. Resolve **MUST FIX**
  findings before merge.

## Cutting a release

Releases are automated with [release-please]. You do **not** run `gh release
create` by hand — cutting a release *is* merging the release PR.

1. **Land changes on `main`** as usual, with [Conventional Commit] messages.
   The commit *type* decides the SemVer bump: `feat:` → minor, `fix:` / `perf:`
   → patch, and a `!` or a `BREAKING CHANGE:` footer → major. `docs:`, `chore:`,
   `ci:`, `refactor:`, `test:`, and `style:` do **not** cut a release on their
   own — so use `feat:`/`fix:` for anything a consumer should get a new tag for.
2. **release-please opens a release PR** (titled `chore(main): release x.y.z`)
   and keeps it up to date as more commits land. It bumps `version.txt` and
   `.release-please-manifest.json` and prepends a `CHANGELOG.md` section drafted
   from the commits. This PR is the human decision point — curate the changelog
   wording in it if you want, then approve it like any other PR.
3. **Merge the release PR.** On merge, the `Release Please` workflow publishes
   the `vX.Y.Z` GitHub Release **and**, in the same run, advances the `vX` major
   tag (currently `v3`) to the released commit — so consumers pinned to `@v3` pick it
   up automatically. The workflow moves the tag automatically. A configured release PAT or GitHub
   App lets the release PR trigger its required CI checks; see [release setup](docs/releases.md).

Why the major-tag move lives in the same workflow: a Release published with the
default `GITHUB_TOKEN` can't trigger a *separate* `on: release` workflow, so a
standalone tag-mover would silently stop `@v3` from advancing. Folding it into
the release-please run avoids that (and avoids managing a token). If you ever
must publish out-of-band, move the tag yourself:
`git tag -f v3 <released-sha> && git push -f origin v3`.

[release-please]: https://github.com/googleapis/release-please
[Conventional Commit]: https://www.conventionalcommits.org/

## AI-Assisted Contributions

Contributions that use AI tools (GitHub Copilot, Claude Code, ChatGPT, Cursor,
the Ralph loop, `pi`, etc.) are welcome. We apply the same quality standards to
all contributions regardless of how they were authored.

### Requirements for AI-assisted PRs

- **All CI checks must pass** — lint, the blind-peer-review gate, everything. No exceptions.
- **Audit disclosure is required.** Every AI-assisted PR must record, in the PR
  description's **AI provenance** block, the **harness/agent(s)** and the
  **model(s)** used to produce the change (e.g. harness `Claude Code`, model
  `claude-opus-4-8`; or harness `ralph-orchestrator + pi`, model `z-ai/glm-5.2`).
  This is enforced by the **Policy & Provenance** lens — a PR flagged AI-assisted that
  omits the harness or model **fails review**. See
  [`.github/pull_request_template.md`](.github/pull_request_template.md).
- **The submitter is responsible** for the correctness, security, and quality of
  the code regardless of whether it was AI-generated.
- **Advisory-only AI.** AI output — including this project's own review lenses —
  is advisory. Do not treat a green gate as sign-off.

### What we look for

- No hallucinated APIs, invented flags, or unpinned/unverified action refs.
- Persona edits keep the shared JSON findings contract; the action renders the
  `## <Lens>` review header that the merge gate reads.
- Keep review logic in testable Node modules and syntax-check changed scripts.
  Bash wrappers handle Actions setup and invoke those modules.

## Provenance & credit

The review method and personas derive from an open-source lineage — the BMAD
Method's code-review workflow and the Ralph orchestrator loop. See
[ATTRIBUTION.md](ATTRIBUTION.md).

## License

By contributing, you agree that your contributions are licensed under the
Apache License 2.0. See [LICENSE](LICENSE).

## Changing a lens prompt

A change to `lenses/*.md` needs an accompanying eval fixture. See `evals/README.md`.

Write the fixture first and watch it fail, then change the prompt. A prompt fix
with no failing fixture behind it cannot be distinguished from a prompt fix that
does nothing, and the next edit will silently regress it — which is how two lens
regressions reached production.

Keep at least one **must-block** fixture per persona. Without a positive control,
a false-positive fix can be satisfied by making the lens never block, which is a
worse failure than the one being fixed.

`node --test evals/contract.test.mjs` and `node evals/validate-fixtures.mjs` run
offline in CI on every PR — free, deterministic, no key. The model-in-the-loop
layer (`node evals/run.mjs`) needs `OPENROUTER_API_KEY` and runs on `main` only,
so run it locally with your own key when touching a persona:

```bash
OPENROUTER_API_KEY=... node evals/run.mjs --lens acceptance --full
```
