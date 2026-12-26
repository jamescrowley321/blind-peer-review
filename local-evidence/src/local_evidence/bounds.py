"""Every size limit in one place, and the validators that enforce them.

Exceeding a count bound is an error, never a silent truncation: a ranking over
the first N passages looks exactly like a ranking over all of them. The only
thing that is cut to fit is text inside a model's token window, and every such
cut is reported in the output (`truncated_passages`, `claim_truncated`,
`passage_windowed`).
"""

import json
from dataclasses import dataclass

# Transport
MAX_STDIN_BYTES = 8 * 1024 * 1024  # whole request

# Counts
MAX_QUERIES = 64
MAX_PASSAGES = 2000
MAX_NLI_PAIRS = 256
MAX_TEXT_CHARS = 20_000  # per query, passage or claim

# Ranking
DEFAULT_TOP_K = 5
MAX_TOP_K = 50
DEFAULT_CANDIDATES = 20  # embedding shortlist handed to the cross-encoder
RETRIEVE_MAX_QUERY_TOKENS = 64  # longer queries are cut (and reported) before embedding/reranking
MAX_CANDIDATES = 100

# Model calls
BATCH_SIZE = 16  # sequences per forward pass
NLI_MAX_CLAIM_TOKENS = 128  # longer claims are cut and flagged
NLI_WINDOW_TOKENS = 128  # passage tokens per NLI window; NLI models are trained on sentences
NLI_WINDOW_OVERLAP = 32  # tokens shared when one long sentence is split
NLI_TOP_WINDOWS = 3  # most relevant windows (by the reranker) that NLI scores
MAX_NLI_WINDOWS = 2048  # passage windows scored per request, across all pairs

# CPU threads for torch. The default (one per core) oversubscribes a busy
# machine badly: measured 57s vs 11s for the benchmark at load 30 on 22 cores.
DEFAULT_THREADS = 8
MAX_THREADS = 64

# Tables
MAX_PDF_BYTES = 50 * 1024 * 1024
MAX_PDF_PAGES = 200
MAX_TABLE_ROWS = 5000  # across the whole document


def thread_count(env, cpus):
    """LOCAL_EVIDENCE_THREADS if set (1..MAX_THREADS), else min(DEFAULT_THREADS, cpus)."""
    raw = env.get("LOCAL_EVIDENCE_THREADS")
    if raw:
        try:
            n = int(raw)
        except ValueError:
            n = 0
        if not 1 <= n <= MAX_THREADS:
            raise InputError(f"LOCAL_EVIDENCE_THREADS must be an integer from 1 to {MAX_THREADS}")
        return n
    return max(1, min(DEFAULT_THREADS, cpus or 1))


class InputError(ValueError):
    """The request is malformed or over a bound. Exit code 2."""


def read_json(stream, limit=None):
    limit = MAX_STDIN_BYTES if limit is None else limit
    raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise InputError(f"request exceeds {limit} bytes")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as e:
        raise InputError(f"request is not UTF-8: {e}") from None
    try:
        return json.loads(text)
    except json.JSONDecodeError as e:
        raise InputError(f"request is not valid JSON: {e}") from None


def _text(value, where):
    if not isinstance(value, str) or not value.strip():
        raise InputError(f"{where} must be a non-empty string")
    if len(value) > MAX_TEXT_CHARS:
        raise InputError(f"{where} has {len(value)} characters (max {MAX_TEXT_CHARS}); split it before sending")
    return value


def _texts(value, where, maximum):
    if not isinstance(value, list) or not value:
        raise InputError(f"{where} must be a non-empty array of strings")
    if len(value) > maximum:
        raise InputError(f"{where} has {len(value)} entries (max {maximum})")
    return [_text(v, f"{where}[{i}]") for i, v in enumerate(value)]


def _int(value, where, lo, hi):
    if isinstance(value, bool) or not isinstance(value, int) or not lo <= value <= hi:
        raise InputError(f"{where} must be an integer from {lo} to {hi}")
    return value


def _no_extra(obj, allowed, where):
    extra = sorted(set(obj) - set(allowed))
    if extra:
        raise InputError(f"{where} has unknown field(s): {', '.join(extra)}")


@dataclass(frozen=True)
class RetrieveRequest:
    queries: list
    passages: list
    top_k: int
    candidates: int


def validate_retrieve(obj):
    if not isinstance(obj, dict):
        raise InputError("retrieve expects a JSON object {queries, passages}")
    _no_extra(obj, {"queries", "passages", "top_k", "candidates"}, "retrieve request")
    queries = _texts(obj.get("queries"), "queries", MAX_QUERIES)
    passages = _texts(obj.get("passages"), "passages", MAX_PASSAGES)
    top_k = _int(obj.get("top_k", DEFAULT_TOP_K), "top_k", 1, MAX_TOP_K)
    candidates = _int(obj.get("candidates", DEFAULT_CANDIDATES), "candidates", 1, MAX_CANDIDATES)
    return RetrieveRequest(queries, passages, top_k, max(candidates, top_k))


def validate_nli(obj):
    if not isinstance(obj, list):
        raise InputError("nli expects a JSON array of {claim, passage}")
    if not obj:
        raise InputError("nli needs at least one pair")
    if len(obj) > MAX_NLI_PAIRS:
        raise InputError(f"nli has {len(obj)} pairs (max {MAX_NLI_PAIRS})")
    pairs = []
    for i, item in enumerate(obj):
        if not isinstance(item, dict):
            raise InputError(f"[{i}] must be an object {{claim, passage}}")
        _no_extra(item, {"claim", "passage"}, f"[{i}]")
        pairs.append((_text(item.get("claim"), f"[{i}].claim"), _text(item.get("passage"), f"[{i}].passage")))
    return pairs


def validate_tables(obj):
    if not isinstance(obj, dict):
        raise InputError("tables expects a JSON object {path}")
    _no_extra(obj, {"path"}, "tables request")
    path = obj.get("path")
    if not isinstance(path, str) or not path:
        raise InputError("path must be a non-empty string")
    return path
