# Local evidence pipeline (optional)

An optional, offline pipeline that uses small open models from Hugging Face to
find and pre-screen evidence for claims in documents, before any paid model is
involved. It lives in [`local-evidence/`](../local-evidence/), a self-contained
Python package managed with [uv](https://docs.astral.sh/uv/). Node talks to it
through [`scripts/local-evidence.mjs`](../scripts/local-evidence.mjs).

It is **optional**. Claim verification (#237, `--verify-claims` in a document
review; see [document-review.md](document-review.md#claim-verification-237))
uses it, when installed, to retrieve and pre-screen candidate passages for each
claim, and to refine a weak factual statement to historical. When it is missing, the bridge returns
`{ available: false, reason }` and `skipNote()` gives the line a caller should
print, for example *"Local evidence scoring skipped: local evidence package
not installed …"*, so a caller can carry on instead of failing.

It is **advisory**. See [What the scores mean](#what-the-scores-mean-and-dont).

## What it does

| Subcommand | Input (stdin JSON) | Output (stdout JSON) |
|---|---|---|
| `retrieve` | `{queries: [str], passages: [str], top_k?: int, candidates?: int}` | for each query, ranked passage **indices** with `rerank_score` and `embedding_score` |
| `nli` | `[{claim, passage}]` | for each pair, `label` (`entailment` / `contradiction` / `neutral`), `scores`, `evidence_span`, `considered` |
| `benchmark` | none | accuracy against the committed fixture; exits 4 below threshold |
| `status` | none | which pinned models are installed |
| `setup` | none | downloads the pinned weights. **The only networked command.** |

`retrieve` returns indices, not text. The caller keeps the passages and their
source labels, so a ranking can't be mistaken for a quotation, and it can't
carry text that the caller didn't send.

## Install

Requires [uv](https://docs.astral.sh/uv/getting-started/installation/). uv
installs the pinned Python version (3.12) itself.

```bash
cd local-evidence
uv sync --frozen                    # runtime deps from uv.lock (CPU-only torch on Linux)
uv run --frozen local-evidence setup      # download pinned weights (network, once)
uv run --frozen local-evidence benchmark  # check them (offline)
```

On Linux, torch is resolved from the CPU-only index
(`https://download.pytorch.org/whl/cpu`, see `[tool.uv.sources]` in
`pyproject.toml`). That keeps CUDA (several GB) out of the install. On macOS
the PyPI wheel is used. Every dependency is pinned exactly in `pyproject.toml`
and locked with hashes in `uv.lock`. `exclude-newer = "7 days"` is a
dependency cooldown, so `uv lock` never resolves a release less than a week
old.

By default the weights go in
`${XDG_CACHE_HOME:-~/.cache}/blind-peer-review/local-evidence/models/<org>--<name>/<sha>/`.
Set `LOCAL_EVIDENCE_HOME` to put them elsewhere, for example on a shared
volume. They are never written inside the repository.

## Setup and the offline guarantee

`setup` is the only command that touches the network. For each model in
[`models.json`](../local-evidence/src/local_evidence/data/models.json), it:

1. refuses the manifest unless the revision is a full 40-character commit SHA,
   every listed file is non-pickle (no `.bin`, `.pt`, `.ckpt`, `.msgpack` and
   so on) with no wildcards, and **every** file (weights, config and
   tokenizer) has a recorded sha256;
2. calls `huggingface_hub.snapshot_download(repo_id, revision=<sha>,
   allow_patterns=<exact file list>)`, so only those files at that commit are
   fetched;
3. removes anything in the model directory the manifest doesn't list (apart
   from `huggingface_hub`'s own `.cache/huggingface/` bookkeeping), unlinking
   symlinks rather than following them;
4. checks the sha256 of every file against the manifest, and deletes the file
   and fails if one doesn't match;
5. only then writes a completion marker.

Every other command is offline, in three layers:

- **Environment.** The CLI sets `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`,
  `HF_DATASETS_OFFLINE=1`, `HF_HUB_DISABLE_TELEMETRY=1` and
  `HF_HUB_DISABLE_IMPLICIT_TOKEN=1` before importing any Hugging Face library.
- **Loading.** Every file is re-hashed before each load, and the whole model
  directory is listed. A file changed after `setup`, or any file, directory or
  symlink the manifest doesn't list (an index file, a `generation_config.json`,
  a stray `.bin`), for example in a shared `LOCAL_EVIDENCE_HOME`, is refused
  with exit 3 and `models_corrupt`, as is a symlink anywhere below
  `LOCAL_EVIDENCE_HOME` on the way to a model directory (`setup` refuses those
  too, so its cleanup can't be pointed elsewhere). A directory that can be
  entered but not listed counts as unreadable. The check runs before each load,
  so it is point-in-time: it doesn't stop a writer who swaps a file between
  the check and the read. `status` checks presence, readability and unlisted
  files, but doesn't re-hash. Re-hashing costs about 0.7 s for the 715 MB
  NLI weights.
  Models then load with `local_files_only=True`, `use_safetensors=True` and
  `trust_remote_code=False`, from the pinned directory only. The NLI model's
  `id2label` must match the manifest's label order exactly, so swapped ids
  can't turn every entailment into a contradiction.
- **Socket guard.** `connect`, `connect_ex`, `sendto` and `sendmsg` on any
  non-`AF_UNIX` socket (so TCP and UDP, connected or not), `create_connection`,
  and every resolver call (`getaddrinfo`, `gethostbyname`, `gethostbyname_ex`,
  `gethostbyaddr`, `getnameinfo`) raise `NetworkBlocked` in-process. It is a
  backstop that patches the `socket` module, not a sandbox: code that calls
  into C directly isn't covered.

If weights are missing, incomplete or unreadable (including a completion
marker that isn't a JSON object), the command exits 3 with
`{"error": {"code": "models_missing", "message": "… Run `cd local-evidence &&
uv run --frozen local-evidence setup` …"}}`. It never fetches them itself.

The bridge adds a fourth layer. It runs `uv run --offline --frozen --no-sync`,
so uv can't resolve, install or download Python, and it forces `UV_OFFLINE=1`
and `UV_PYTHON_DOWNLOADS=never`.

This was checked by running `benchmark`, `retrieve` and `nli` inside
a network namespace with no interfaces (`unshare -rn`), where all of them
succeeded.

## Models

| Role | Model | License | Pinned revision |
|---|---|---|---|
| Retrieval: embeddings | [`BAAI/bge-small-en-v1.5`](https://huggingface.co/BAAI/bge-small-en-v1.5) | MIT | `5c38ec7c405ec4b44b94cc5a9bb96e735b38267a` |
| Retrieval: rerank (also picks NLI windows) | [`cross-encoder/ms-marco-MiniLM-L6-v2`](https://huggingface.co/cross-encoder/ms-marco-MiniLM-L6-v2) | Apache-2.0 | `233902d25c440f23af6f7d6e94d2946bac0bee0a` |
| Support scoring: NLI | [`cross-encoder/nli-deberta-v3-base`](https://huggingface.co/cross-encoder/nli-deberta-v3-base) | Apache-2.0 | `6c749ce3425cd33b46d187e45b92bbf96ee12ec7` |

Each license was read from the model card at the pinned revision. The weights
are not redistributed by this repository; `setup` fetches them from Hugging
Face. The sha256 of every file is in `models.json`:

- for the LFS files (`model.safetensors`, `spm.model`), the hashes are the
  sha256 values the Hugging Face API reports;
- for the rest, the hashes were computed from files downloaded at the pinned
  revision. Each of those files was checked against the git blob ID the API
  reports at that commit.

**Changing a model** means editing `models.json`: the revision, the file list,
the sha256 values and, if needed, `max_tokens` and `labels`. Then run `setup`
and `benchmark`, and record the new benchmark results in the PR.

## Footprint

Measured on Linux x86-64 (22 cores):

| | Size |
|---|---|
| `.venv` after `uv sync --frozen` | ~1.1 GB (CPU torch is ~800 MB of that) |
| Weights after `setup` | ~930 MB (bge 129 MB, MiniLM 88 MB, DeBERTa 715 MB) |
| Peak RAM, `retrieve` | ~0.5 GB |
| Peak RAM, `nli` (NLI + reranker) | ~0.9 GB |
| Peak RAM, `benchmark` (all three models) | ~1.4 GB |

Each call starts a process and loads its models, which takes a few seconds on
an idle machine. Send many queries or pairs in one request rather than many
requests. Torch uses `min(8, cpus)` threads; set `LOCAL_EVIDENCE_THREADS` to
change that. One thread per core badly oversubscribes a busy machine: the
benchmark took 57 s with one thread per core and 11 s with 8, at load 30.

## Bounds

Every limit is in
[`bounds.py`](../local-evidence/src/local_evidence/bounds.py). A request over a
count limit is **refused** with exit 2, never silently cut, because a ranking
over the first N passages looks exactly like a ranking over all of them.

| Bound | Value |
|---|---|
| request size (stdin) | 8 MiB |
| queries / passages per `retrieve` | 64 / 2000 |
| `top_k` / embedding shortlist (`candidates`) | default 5 / 20, max 50 / 100 |
| tokens per `retrieve` query | 64 (longer queries are cut and listed in `truncated_queries`) |
| pairs per `nli` | 256 |
| characters per query, passage or claim | 20,000 |
| sequences per forward pass | 16 |
| model tokens | 512 (each model's `max_position_embeddings`) |
| NLI passage window / claim cap | 128 tokens / 128 tokens (and at most half the window) |
| NLI windows scored per pair / per request | 3 most relevant / 2048 windows considered |

Text that is cut to fit a model window is always reported. `retrieve` lists
`truncated_passages`, the passages that lost text past the window; split them
before sending if that matters. It also lists `truncated_queries`. `nli` sets `claim_truncated` and
`passage_windowed`.

The bridge adds its own limits:

- a 120 s timeout that kills the whole process tree (uv **and** the Python
  process it starts);
- a 16 MiB stdout limit; output past it is refused, never truncated;
- the 8 MiB input limit, checked before spawning;
- an allowlisted environment that never passes provider keys,
  `GITHUB_TOKEN`, `HF_TOKEN`, `NODE_OPTIONS` and similar.

The child runs in its own process group so that the timeout can kill the whole
tree. The bridge also kills that group when the parent exits or receives
SIGINT, SIGTERM or SIGHUP. If its handler is the only one for the signal, it
then re-raises the signal, so the parent's default behaviour is unchanged.
Process-tree killing is POSIX-only. On Windows only uv itself is killed.

Memory is not capped beyond the input bounds; the timeout bounds CPU time.

## How `nli` handles long passages

NLI models are trained on pairs of sentences, and long premises break them. On
the pinned DeBERTa model, a ~400-token passage that has nothing to do with the
claim scored **entailment 0.99**. A single unrelated sentence scored
**contradiction 1.0**, a well-known habit of models trained on SNLI. So `nli`
does not feed it a 512-token passage, and does not take the strongest label
across windows:

1. The passage is packed into windows of whole sentences, at most 128 tokens
   each, with consecutive windows sharing a sentence. A sentence longer than a
   window is split by tokens.
2. The cross-encoder reranker scores every window for relevance to the claim.
3. NLI scores the three most relevant windows. The reported `label`, `scores`
   and `evidence_span` (`[start, end)` offsets into the passage) come from the
   **most relevant** window. All three are listed under `considered`, so a
   disagreement between windows is visible.

## The benchmark

[`benchmark.json`](../local-evidence/src/local_evidence/data/benchmark.json)
is synthetic and non-sensitive: invented organisations, places, people and
numbers. It contains:

- **30 NLI pairs**, 10 of each label. They include numeric mismatches,
  paraphrases, and three cases over a passage of more than 900 words, so the
  windowing is exercised.
- **16 retrieval queries** over 20 passages, with near-miss distractors that
  share names with the target, for example two Harbourline ferry passages and
  two Velmora passages.

The thresholds are committed in the same file: **NLI accuracy ≥ 0.85** and
**retrieval top-1 ≥ 0.85**. `benchmark` exits 4 below either one.

Result with the pinned models, run offline:

```
nli:       30/30  accuracy 1.00  (entailment 10/10, contradiction 10/10, neutral 10/10)
retrieval: 16/16  top-1    1.00
passed:    true
```

A perfect score on a small set is a check that nothing broke, not a measure of
real-world accuracy. Before the windowing change above, the same models
scored 29/30. The miss was a long passage where an unrelated window won with
false entailment, which is the failure the windowing exists to prevent. If
you edit the fixture, add cases that are hard for the models, not easy ones.

## What the scores mean, and don't

The scores **rank and pre-screen evidence**. That is all they do.

- `retrieve` scores say which passages are most worth reading for a query.
  Raw cross-encoder scores are logits. They are comparable within one query,
  but they are not probabilities and not thresholds.
- `nli` scores say whether a model trained on sentence pairs reads the
  passage as entailing, contradicting or neither. They show which passage to
  check first. `relevance` under `considered` is a reranker logit: it orders
  windows. It doesn't separate relevant from irrelevant text cleanly (on the
  benchmark, one correct entailment scored −2.4), so no cutoff is applied to
  it.

They **never block, and never clear, a finding**:

- A high entailment score does not prove a claim. The model can be wrong, the
  passage can be wrong, and a proposal is not evidence that something exists.
- A contradiction score does not mean the claim is false. Unrelated text often
  scores as contradiction (see above).
- Nothing in the output is a verdict. Callers such as claim checking (#237)
  must decide using a reviewer and verifier that quote the source. Local
  scores only choose which passages those reviewers see first, and the report
  says when local scoring was skipped.

### Span units

The CLI reports `evidence_span` and `considered[].span` in Unicode **code
points** (Python `str` indices) and says so with `"span_units": "codepoints"`.
JavaScript strings index by UTF-16 code unit, so every emoji or other astral
character before a span would shift it. The Node bridge converts every span
to UTF-16 code units against the passages it sent and sets
`"span_units": "utf16"`, so `passage.slice(...evidence_span)` is the window.
A span that doesn't fit its passage, or unknown units, is `malformed_output`.

## Node API (for callers)

```js
import { retrieve, nli, detect, skipNote } from "./scripts/local-evidence.mjs";

const r = await retrieve({ queries, passages, top_k: 5 });   // or nli([{claim, passage}])
if (!r.available || !r.ok) notes.push(skipNote(r));        // degrade visibly, keep reviewing
else use(r.result.results);                                  // indices into YOUR passages
```

Every call resolves to one of these:

- `{available: false, reason}`: the package isn't installed, uv isn't found
  or can't be started, there's no `.venv`, the models aren't set up or no
  longer match their sha256;
- `{available: true, ok: true, result}`: the CLI's JSON;
- `{available: true, ok: false, error: {code, message}}`, where `code` is one
  of `timeout`, `output_too_large`, `malformed_output`, `input_too_large`,
  `input_error` (including a payload that can't be serialised) or `failed`.

It never throws for an environment problem. It rejects only for an unknown
subcommand, which is a programmer error. Options: `dir` (default
`local-evidence/` beside `scripts/`, or `BPR_LOCAL_EVIDENCE_DIR`), `uv`,
`env`, `timeoutMs` and `maxBufferBytes`. `setup` and `benchmark` can't be
reached through the bridge.

`node scripts/local-evidence.mjs status` prints the detection result.

## Out of scope: PDFs and tables

PDF and table extraction are not part of this pipeline. Document repos are
Markdown, so passages arrive as text.

## Tests

```bash
node --test scripts/local-evidence.test.mjs     # bridge, stub uv, offline (in Lint)
cd local-evidence && uv sync --frozen --only-group test && uv run --frozen --no-sync python -m pytest
```

The Python unit tests mock every model and need neither torch nor weights.
They cover input bounds, long-input windowing, retrieval ranking, fixture
parsing and scoring, setup pinning and hash checks, offline enforcement and
the CLI. They run in the path-filtered
[`local-evidence.yml`](../.github/workflows/local-evidence.yml) workflow,
which installs only the `test` group (pytest, ~8 MB) and asserts that no weights were
downloaded.
