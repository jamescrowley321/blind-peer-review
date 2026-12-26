"""Shared fakes. No test here loads torch, transformers or model weights."""

import re

import pytest


class WhitespaceTokenizer:
    """Stands in for a Hugging Face fast tokenizer: one token per whitespace word.

    `offsets(text)` returns (start, end) character spans, which is all the
    windowing code needs from a real tokenizer's offset mapping.
    """

    def offsets(self, text):
        return [(m.start(), m.end()) for m in re.finditer(r"\S+", text)]

    def count(self, text):
        return len(self.offsets(text))


class FakeNliModel:
    """Labels a window by keyword so tests can place evidence in a known window.

    Records every (claim, passage) it is asked to score, and fails the test if
    any one of them would not fit in `max_tokens` (claim + passage + 3 special
    tokens), which is the crash the windowing exists to prevent.
    """

    labels = ("contradiction", "entailment", "neutral")
    special_tokens = 3

    def __init__(self, max_tokens=32):
        self.max_tokens = max_tokens
        self.tokenizer = WhitespaceTokenizer()
        self.calls = []
        self.batches = []

    def predict(self, pairs):
        self.batches.append(len(pairs))
        out = []
        for claim, passage in pairs:
            n = self.tokenizer.count(claim) + self.tokenizer.count(passage) + self.special_tokens
            assert n <= self.max_tokens, f"window of {n} tokens exceeds {self.max_tokens}"
            self.calls.append((claim, passage))
            if "NEGATED" in passage:
                out.append({"contradiction": 0.9, "entailment": 0.05, "neutral": 0.05})
            elif "SUPPORTS" in passage:
                out.append({"contradiction": 0.05, "entailment": 0.9, "neutral": 0.05})
            elif "DISTRACTOR" in passage:
                # Real SNLI-trained models call unrelated text a confident contradiction.
                out.append({"contradiction": 0.99, "entailment": 0.005, "neutral": 0.005})
            else:
                out.append({"contradiction": 0.1, "entailment": 0.1, "neutral": 0.8})
        return out


class FakeEmbedder:
    """Embeds by keyword counts over a fixed vocabulary, normalised."""

    def __init__(self, vocab, max_tokens=16):
        self.vocab = vocab
        self.max_tokens = max_tokens
        self.tokenizer = WhitespaceTokenizer()
        self.batches = []

    def embed(self, texts, is_query=False):
        self.batches.append(len(texts))
        vecs = []
        for t in texts:
            words = t.lower().split()
            v = [float(words.count(w)) for w in self.vocab]
            norm = sum(x * x for x in v) ** 0.5 or 1.0
            vecs.append([x / norm for x in v])
        return vecs


class FakeReranker:
    """Scores a pair by how many query words the passage contains, plus a bias."""

    def __init__(self, bias=None, max_tokens=16):
        self.bias = bias or {}
        self.max_tokens = max_tokens
        self.tokenizer = WhitespaceTokenizer()
        self.batches = []

    def score(self, pairs):
        self.batches.append(len(pairs))
        out = []
        for q, p in pairs:
            qs = set(q.lower().split())
            out.append(float(sum(1 for w in p.lower().split() if w in qs)) + self.bias.get(p, 0.0))
        return out


@pytest.fixture
def tok():
    return WhitespaceTokenizer()


@pytest.fixture
def nli_model():
    return FakeNliModel()
