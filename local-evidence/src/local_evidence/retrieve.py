"""Two-stage passage ranking: embedding shortlist, then cross-encoder rerank.

Returns passage INDICES and scores only. The caller owns the passages and
their source labels; nothing here echoes text back, so a ranking can never be
mistaken for (or smuggle) a quotation.
"""

from . import bounds


def top_k(scores, k):
    return sorted(range(len(scores)), key=lambda i: (-scores[i], i))[:k]


def _batched(fn, items, **kw):
    out = []
    for i in range(0, len(items), bounds.BATCH_SIZE):
        out.extend(fn(items[i : i + bounds.BATCH_SIZE], **kw))
    return out


def _similarities(embedder, qv, pv):
    if hasattr(embedder, "similarities"):
        return embedder.similarities(qv, pv)
    return [[sum(a * b for a, b in zip(q, p)) for p in pv] for q in qv]


def _cap(text, tok, limit):
    offs = tok.offsets(text)
    if len(offs) <= limit:
        return text, False
    return text[: offs[limit - 1][1]], True


def run_retrieve(req, embedder, reranker):
    # A query is a claim or question, not a document: cap it, so it cannot
    # crowd passages out of the cross-encoder window, and say so.
    capped = [_cap(q, reranker.tokenizer, bounds.RETRIEVE_MAX_QUERY_TOKENS) for q in req.queries]
    queries = [q for q, _ in capped]
    truncated_queries = [i for i, (_, cut) in enumerate(capped) if cut]

    pv = _batched(embedder.embed, req.passages, is_query=False)
    qv = _batched(embedder.embed, queries, is_query=True)
    sims = _similarities(embedder, qv, pv)

    shortlist = [top_k(row, req.candidates) for row in sims]
    pairs = [(queries[q], req.passages[p]) for q, cands in enumerate(shortlist) for p in cands]
    flat = _batched(reranker.score, pairs)

    results, pos = [], 0
    for q, cands in enumerate(shortlist):
        rr = flat[pos : pos + len(cands)]
        pos += len(cands)
        order = sorted(range(len(cands)), key=lambda i: (-rr[i], i))[: req.top_k]
        results.append(
            {
                "query": q,
                "ranked": [
                    {
                        "passage": cands[i],
                        "rerank_score": round(float(rr[i]), 6),
                        "embedding_score": round(float(sims[q][cands[i]]), 6),
                    }
                    for i in order
                ],
            }
        )

    # Text past a model's window is not scored. Say which passages lost text,
    # so the caller can split them rather than trust a partial score.
    longest_query = max(reranker.tokenizer.count(q) for q in queries)
    limit = max(
        1,
        min(
            embedder.max_tokens - getattr(embedder, "special_tokens", 2),
            reranker.max_tokens - getattr(reranker, "special_tokens", 3) - longest_query,
        ),
    )
    truncated = [i for i, p in enumerate(req.passages) if embedder.tokenizer.count(p) > limit]
    return {
        "results": results,
        "truncated_passages": truncated,
        "truncated_queries": truncated_queries,
        "max_query_tokens": bounds.RETRIEVE_MAX_QUERY_TOKENS,
        "max_tokens": {"embedder": embedder.max_tokens, "reranker": reranker.max_tokens},
    }
