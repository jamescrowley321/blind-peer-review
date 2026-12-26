from conftest import FakeEmbedder, FakeReranker

from local_evidence import bounds
from local_evidence.bounds import validate_retrieve
from local_evidence.retrieve import run_retrieve, top_k


VOCAB = ["revenue", "growth", "latency", "outage", "budget", "staff"]
PASSAGES = [
    "latency rose during the outage",
    "revenue growth was strong",
    "the budget for staff was cut",
    "revenue fell",
]


def test_top_k_is_stable_and_descending():
    assert top_k([0.1, 0.9, 0.9, 0.5], 3) == [1, 2, 3]
    assert top_k([0.3], 5) == [0]


def test_returns_indices_and_scores_never_passage_text():
    req = validate_retrieve({"queries": ["revenue growth"], "passages": PASSAGES, "top_k": 2})
    out = run_retrieve(req, FakeEmbedder(VOCAB), FakeReranker())
    [r] = out["results"]
    assert r["query"] == 0
    assert [h["passage"] for h in r["ranked"]] == [1, 3]
    for h in r["ranked"]:
        assert set(h) == {"passage", "rerank_score", "embedding_score"}
        assert isinstance(h["passage"], int)
    assert "revenue" not in str(out["results"])


def test_reranker_reorders_embedding_candidates():
    # Embedding ranks passage 0 third for "revenue"; the cross-encoder lifts it to first.
    req = validate_retrieve({"queries": ["revenue"], "passages": PASSAGES, "top_k": 2, "candidates": 3})
    out = run_retrieve(req, FakeEmbedder(VOCAB), FakeReranker(bias={PASSAGES[0]: 5.0}))
    ranked = out["results"][0]["ranked"]
    assert ranked[0]["passage"] == 0
    assert ranked[0]["embedding_score"] < ranked[1]["embedding_score"]


def test_only_candidates_reach_the_reranker():
    rr = FakeReranker()
    req = validate_retrieve({"queries": ["revenue", "outage"], "passages": PASSAGES, "top_k": 1, "candidates": 2})
    run_retrieve(req, FakeEmbedder(VOCAB), rr)
    assert sum(rr.batches) == 4  # 2 queries x 2 candidates


def test_batches_never_exceed_the_bound():
    emb, rr = FakeEmbedder(VOCAB), FakeReranker()
    passages = [f"revenue {i}" for i in range(bounds.BATCH_SIZE * 3 + 1)]
    req = validate_retrieve({"queries": ["revenue"], "passages": passages, "top_k": 50, "candidates": 50})
    run_retrieve(req, emb, rr)
    assert max(emb.batches) <= bounds.BATCH_SIZE
    assert max(rr.batches) <= bounds.BATCH_SIZE


def test_passages_over_the_token_limit_are_reported():
    long = " ".join(["staff"] * 40)
    req = validate_retrieve({"queries": ["staff"], "passages": ["staff budget", long]})
    out = run_retrieve(req, FakeEmbedder(VOCAB, max_tokens=16), FakeReranker())
    assert out["truncated_passages"] == [1]
    assert out["max_tokens"] == {"embedder": 16, "reranker": 16}


def test_top_k_larger_than_pool_returns_whole_pool():
    req = validate_retrieve({"queries": ["budget"], "passages": PASSAGES[:2], "top_k": 5})
    out = run_retrieve(req, FakeEmbedder(VOCAB), FakeReranker())
    assert sorted(h["passage"] for h in out["results"][0]["ranked"]) == [0, 1]


def test_long_queries_are_capped_and_reported_without_flagging_every_passage():
    long_q = " ".join(["revenue"] * (bounds.RETRIEVE_MAX_QUERY_TOKENS + 20))
    passages = ["revenue " * 40, "budget staff"]
    req = validate_retrieve({"queries": [long_q, "budget"], "passages": passages})
    rr = FakeReranker(max_tokens=512)
    out = run_retrieve(req, FakeEmbedder(VOCAB, max_tokens=512), rr)
    assert out["truncated_queries"] == [0]
    assert out["truncated_passages"] == []
    assert out["max_query_tokens"] == bounds.RETRIEVE_MAX_QUERY_TOKENS
