"""Claim/passage NLI that copes with passages far longer than the model.

NLI models are trained on sentence pairs. Measured on the pinned
nli-deberta-v3-base, a ~400-token premise unrelated to the claim scores
*entailment* 0.99, and a one-sentence unrelated premise scores
*contradiction* 1.0. So two rules:

1. **Small, sentence-aligned windows.** The passage is packed into windows of
   whole sentences, at most NLI_WINDOW_TOKENS tokens each (a sentence longer
   than that is split by tokens). Consecutive windows share a sentence.
2. **Relevance picks the window, not label strength.** Every window is scored
   for relevance to the claim by the cross-encoder reranker; NLI runs on the
   NLI_TOP_WINDOWS most relevant; the reported label is the MOST RELEVANT
   window's. Picking the strongest label instead would let any unrelated
   window win with a confident "contradiction". The other windows scored are
   listed under `considered`, so a disagreement is visible, not hidden.

A claim is capped at NLI_MAX_CLAIM_TOKENS (and at half the model window) and
flagged `claim_truncated` when cut.

Scores are advisory. They rank and pre-screen evidence; they do not decide
whether a claim is true.
"""

import re
from bisect import bisect_left

from . import bounds
from .bounds import InputError

LABELS = ("entailment", "contradiction", "neutral")
_SENTENCE = re.compile(r"\S.*?(?:[.!?]+(?=\s)|\Z)", re.S)


def plan_windows(offsets, budget, overlap):
    """Character spans of overlapping windows of at most `budget` tokens."""
    n = len(offsets)
    if n == 0:
        return [(0, 0)]
    budget = max(1, budget)
    overlap = min(max(0, overlap), budget // 2)
    step = budget - overlap
    spans, i = [], 0
    while True:
        j = min(i + budget, n)
        spans.append((offsets[i][0], offsets[j - 1][1]))
        if j == n:
            return spans
        i += step


def sentence_windows(text, offsets, budget):
    """Whole sentences packed into windows of <= `budget` tokens, sharing one sentence."""
    if not offsets:
        return [(0, 0)]
    starts = [o[0] for o in offsets]
    sentences = []  # (char start, char end, [token offsets])
    for m in _SENTENCE.finditer(text):
        toks = offsets[bisect_left(starts, m.start()) : bisect_left(starts, m.end())]
        if toks:
            sentences.append((m.start(), m.end(), toks))
    if not sentences:
        return plan_windows(offsets, budget, bounds.NLI_WINDOW_OVERLAP)

    spans, i = [], 0
    while i < len(sentences):
        start, end, toks = sentences[i]
        if len(toks) > budget:
            spans.extend(plan_windows(toks, budget, bounds.NLI_WINDOW_OVERLAP))
            i += 1
            continue
        used, j = len(toks), i + 1
        while j < len(sentences) and used + len(sentences[j][2]) <= budget:
            used += len(sentences[j][2])
            end = sentences[j][1]
            j += 1
        spans.append((start, end))
        if j >= len(sentences):
            break
        i = j - 1 if j - 1 > i else j  # share the last sentence with the next window
    return spans


def truncate_to_tokens(text, offsets, limit):
    if len(offsets) <= limit:
        return text, False
    return text[: offsets[limit - 1][1]], True


def _batched(fn, items):
    out = []
    for i in range(0, len(items), bounds.BATCH_SIZE):
        out.extend(fn(items[i : i + bounds.BATCH_SIZE]))
    return out


def run_nli(pairs, model, ranker):
    tok = model.tokenizer
    slack = getattr(model, "window_slack", 0)
    # A claim may use at most half the window, so a passage window always fits.
    usable = model.max_tokens - model.special_tokens - slack
    claim_limit = max(1, min(bounds.NLI_MAX_CLAIM_TOKENS, usable // 2))

    plans = []
    for claim, passage in pairs:
        claim_cut, claim_truncated = truncate_to_tokens(claim, tok.offsets(claim), claim_limit)
        budget = max(1, min(bounds.NLI_WINDOW_TOKENS, usable - tok.count(claim_cut)))
        plans.append((claim_cut, claim_truncated, sentence_windows(passage, tok.offsets(passage), budget)))
    total = sum(len(w) for _, _, w in plans)
    if total > bounds.MAX_NLI_WINDOWS:
        raise InputError(
            f"request needs {total} passage windows (max {bounds.MAX_NLI_WINDOWS}); send fewer or shorter passages"
        )

    # Relevance of every window to its claim, then NLI on the most relevant few.
    rel_jobs = [(claim, pairs[i][1][s:e]) for i, (claim, _, wins) in enumerate(plans) for s, e in wins]
    rel = _batched(ranker.score, rel_jobs)
    chosen, pos = [], 0
    for i, (claim, _, wins) in enumerate(plans):
        r = rel[pos : pos + len(wins)]
        pos += len(wins)
        order = sorted(range(len(wins)), key=lambda k: (-r[k], k))[: bounds.NLI_TOP_WINDOWS]
        chosen.append([(wins[k], r[k]) for k in order])

    nli_jobs = [(claim, pairs[i][1][s:e]) for i, (claim, _, _) in enumerate(plans) for (s, e), _ in chosen[i]]
    probs = _batched(model.predict, nli_jobs)

    out, pos = [], 0
    for i, (_, claim_truncated, wins) in enumerate(plans):
        considered = []
        for span, relevance in chosen[i]:
            p = probs[pos]
            pos += 1
            considered.append(
                {
                    "span": list(span),
                    "relevance": round(float(relevance), 6),
                    "label": max(LABELS, key=lambda k: p[k]),
                    "scores": {k: round(float(p[k]), 6) for k in LABELS},
                }
            )
        top = considered[0]
        out.append(
            {
                "index": i,
                "label": top["label"],
                "scores": top["scores"],
                "evidence_span": top["span"],
                "windows": len(wins),
                "passage_windowed": len(wins) > 1,
                "claim_truncated": claim_truncated,
                "considered": considered,
            }
        )
    return out
