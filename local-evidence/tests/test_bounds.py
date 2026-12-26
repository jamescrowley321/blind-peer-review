import io
import json

import pytest

from local_evidence import bounds
from local_evidence.bounds import InputError, read_json, validate_nli, validate_retrieve, validate_tables


def stream(obj):
    return io.BytesIO(json.dumps(obj).encode())


# ── stdin ──


def test_read_json_rejects_more_than_the_byte_limit():
    data = io.BytesIO(b'"' + b"a" * 100 + b'"')
    with pytest.raises(InputError, match="exceeds"):
        read_json(data, limit=50)


def test_read_json_accepts_exactly_the_limit():
    raw = b'"' + b"a" * 48 + b'"'
    assert read_json(io.BytesIO(raw), limit=len(raw)) == "a" * 48


def test_read_json_rejects_malformed_json():
    with pytest.raises(InputError, match="not valid JSON"):
        read_json(io.BytesIO(b"{nope"))


def test_read_json_rejects_invalid_utf8():
    with pytest.raises(InputError, match="UTF-8"):
        read_json(io.BytesIO(b'"\xff"'))


# ── retrieve ──


def test_retrieve_defaults_are_explicit_and_bounded():
    req = validate_retrieve({"queries": ["q"], "passages": ["a", "b"]})
    assert req.top_k == bounds.DEFAULT_TOP_K
    assert req.candidates == bounds.DEFAULT_CANDIDATES
    assert req.queries == ["q"] and req.passages == ["a", "b"]


@pytest.mark.parametrize(
    "payload, message",
    [
        ([], "object"),
        ({"queries": [], "passages": ["a"]}, "queries"),
        ({"queries": ["q"], "passages": []}, "passages"),
        ({"queries": "q", "passages": ["a"]}, "queries"),
        ({"queries": ["q"], "passages": ["a", 3]}, r"passages\[1\]"),
        ({"queries": [""], "passages": ["a"]}, r"queries\[0\]"),
        ({"queries": ["q"], "passages": ["a"], "top_k": 0}, "top_k"),
        ({"queries": ["q"], "passages": ["a"], "top_k": True}, "top_k"),
        ({"queries": ["q"], "passages": ["a"], "top_k": bounds.MAX_TOP_K + 1}, "top_k"),
        ({"queries": ["q"], "passages": ["a"], "candidates": bounds.MAX_CANDIDATES + 1}, "candidates"),
        ({"queries": ["q"], "passages": ["a"], "surprise": 1}, "unknown"),
    ],
)
def test_retrieve_rejects_bad_payloads(payload, message):
    with pytest.raises(InputError, match=message):
        validate_retrieve(payload)


def test_retrieve_refuses_too_many_passages_instead_of_dropping_them():
    # Silently scoring the first N would hand back a ranking that looks complete.
    with pytest.raises(InputError, match="passages.*max"):
        validate_retrieve({"queries": ["q"], "passages": ["p"] * (bounds.MAX_PASSAGES + 1)})


def test_retrieve_refuses_too_many_queries():
    with pytest.raises(InputError, match="queries.*max"):
        validate_retrieve({"queries": ["q"] * (bounds.MAX_QUERIES + 1), "passages": ["p"]})


def test_retrieve_refuses_an_oversized_passage():
    with pytest.raises(InputError, match=r"passages\[0\].*characters"):
        validate_retrieve({"queries": ["q"], "passages": ["x" * (bounds.MAX_TEXT_CHARS + 1)]})


def test_candidates_never_fall_below_top_k():
    req = validate_retrieve({"queries": ["q"], "passages": ["a"], "top_k": 10, "candidates": 3})
    assert req.candidates == 10


# ── nli ──


def test_nli_accepts_pairs():
    pairs = validate_nli([{"claim": "c", "passage": "p"}])
    assert pairs == [("c", "p")]


@pytest.mark.parametrize(
    "payload, message",
    [
        ({}, "array"),
        ([], "at least one"),
        ([{"claim": "c"}], r"\[0\].passage"),
        ([{"claim": 1, "passage": "p"}], r"\[0\].claim"),
        ([{"claim": "c", "passage": "p", "extra": 1}], "unknown"),
        ([{"claim": "c", "passage": "x" * (bounds.MAX_TEXT_CHARS + 1)}], "characters"),
    ],
)
def test_nli_rejects_bad_payloads(payload, message):
    with pytest.raises(InputError, match=message):
        validate_nli(payload)


def test_nli_refuses_too_many_pairs():
    with pytest.raises(InputError, match="max"):
        validate_nli([{"claim": "c", "passage": "p"}] * (bounds.MAX_NLI_PAIRS + 1))


# ── tables ──


def test_tables_requires_a_path_string():
    with pytest.raises(InputError, match="path"):
        validate_tables({"path": 3})
    with pytest.raises(InputError, match="unknown"):
        validate_tables({"path": "/x.pdf", "pages": 1})
    assert validate_tables({"path": "/x.pdf"}) == "/x.pdf"


def test_every_bound_is_a_positive_int():
    names = [
        "MAX_STDIN_BYTES", "MAX_QUERIES", "MAX_PASSAGES", "MAX_TEXT_CHARS", "MAX_NLI_PAIRS",
        "BATCH_SIZE", "MAX_TOP_K", "MAX_CANDIDATES", "DEFAULT_TOP_K", "DEFAULT_CANDIDATES",
        "NLI_MAX_CLAIM_TOKENS", "NLI_WINDOW_TOKENS", "NLI_WINDOW_OVERLAP", "NLI_TOP_WINDOWS", "MAX_NLI_WINDOWS", "RETRIEVE_MAX_QUERY_TOKENS", "MAX_PDF_BYTES", "MAX_PDF_PAGES", "MAX_TABLE_ROWS",
    ]
    for n in names:
        v = getattr(bounds, n)
        assert isinstance(v, int) and v > 0, n
    assert bounds.DEFAULT_TOP_K <= bounds.MAX_TOP_K <= bounds.MAX_CANDIDATES


def test_thread_count_defaults_and_bounds():
    from local_evidence.bounds import thread_count

    assert thread_count({}, 22) == bounds.DEFAULT_THREADS
    assert thread_count({}, 2) == 2
    assert thread_count({}, None) == 1
    assert thread_count({"LOCAL_EVIDENCE_THREADS": "3"}, 22) == 3
    for bad in ("0", "abc", str(bounds.MAX_THREADS + 1), "-1"):
        with pytest.raises(InputError, match="LOCAL_EVIDENCE_THREADS"):
            thread_count({"LOCAL_EVIDENCE_THREADS": bad}, 22)
