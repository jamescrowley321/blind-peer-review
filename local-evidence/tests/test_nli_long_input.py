from conftest import FakeReranker

from local_evidence import bounds
from local_evidence.nli import plan_windows, run_nli as _run_nli, truncate_to_tokens


def run_nli(pairs, model, ranker=None):
    return _run_nli(pairs, model, ranker or FakeReranker())


def words(n, prefix="w"):
    return " ".join(f"{prefix}{i}" for i in range(n))


def test_short_passage_is_one_window(tok):
    text = words(5)
    assert plan_windows(tok.offsets(text), budget=10, overlap=2) == [(0, len(text))]


def test_empty_passage_is_one_empty_window(tok):
    assert plan_windows(tok.offsets(""), budget=10, overlap=2) == [(0, 0)]


def test_long_passage_windows_fit_overlap_and_cover_every_token(tok):
    text = words(100)
    offs = tok.offsets(text)
    wins = plan_windows(offs, budget=10, overlap=3)
    assert len(wins) > 1
    covered = set()
    for start, end in wins:
        inside = [i for i, (s, e) in enumerate(offs) if s >= start and e <= end]
        assert 0 < len(inside) <= 10
        covered.update(inside)
    assert covered == set(range(100))
    # consecutive windows overlap, so a sentence split by a boundary is seen whole once
    for (s1, e1), (s2, _) in zip(wins, wins[1:]):
        assert s2 < e1


def test_overlap_at_or_above_budget_still_terminates(tok):
    offs = tok.offsets(words(30))
    wins = plan_windows(offs, budget=4, overlap=10)
    assert 1 < len(wins) <= 30


def test_truncate_to_tokens(tok):
    text = words(20)
    cut, truncated = truncate_to_tokens(text, tok.offsets(text), 5)
    assert truncated and tok.count(cut) == 5
    same, t2 = truncate_to_tokens("a b", tok.offsets("a b"), 5)
    assert same == "a b" and not t2


def test_passage_far_longer_than_max_positions_does_not_crash(nli_model):
    # 2000 tokens against a 32-token model: the fake asserts every call fits.
    passage = words(1000) + " target fact SUPPORTS " + words(999, "v")
    [res] = run_nli([("the target fact", passage)], nli_model)
    assert res["label"] == "entailment"
    assert res["windows"] > 1
    assert res["passage_windowed"] is True


def test_contradiction_in_a_late_window_is_found(nli_model):
    passage = words(300) + " NEGATED"
    [res] = run_nli([("negated claim", passage)], nli_model)
    assert res["label"] == "contradiction"
    assert set(res["scores"]) == {"entailment", "contradiction", "neutral"}


def test_long_claim_is_truncated_and_flagged(nli_model):
    claim = words(500)
    [res] = run_nli([(claim, "short SUPPORTS passage")], nli_model)
    assert res["claim_truncated"] is True
    assert res["label"] == "entailment"


def test_neutral_when_no_window_has_evidence(nli_model):
    [res] = run_nli([("claim", words(200))], nli_model)
    assert res["label"] == "neutral"


def test_calls_are_batched_within_the_bound(nli_model):
    pairs = [("c", words(200)) for _ in range(7)]
    run_nli(pairs, nli_model)
    assert max(nli_model.batches) <= bounds.BATCH_SIZE
    assert len(nli_model.batches) > 1


def test_output_is_one_result_per_input_in_order(nli_model):
    out = run_nli([("c", "SUPPORTS"), ("c", "NEGATED"), ("c", "nothing")], nli_model)
    assert [r["label"] for r in out] == ["entailment", "contradiction", "neutral"]
    assert [r["index"] for r in out] == [0, 1, 2]


def test_total_windows_are_bounded(nli_model, monkeypatch):
    import pytest

    from local_evidence.bounds import InputError

    monkeypatch.setattr(bounds, "MAX_NLI_WINDOWS", 3)
    with pytest.raises(InputError, match="windows"):
        run_nli([("c", words(300))], nli_model)
    assert nli_model.calls == []  # refused before any model call


def test_evidence_window_is_a_char_span_of_the_passage(nli_model):
    passage = words(100) + " SUPPORTS " + words(100, "v")
    [res] = run_nli([("supports", passage)], nli_model)
    s, e = res["evidence_span"]
    assert "SUPPORTS" in passage[s:e]


# ── sentence-aligned windows and relevance selection ──

from conftest import FakeReranker  # noqa: E402

from local_evidence.nli import sentence_windows  # noqa: E402


def test_sentence_windows_do_not_cut_a_sentence_that_fits(tok):
    text = "Alpha one two. Beta three four five. Gamma six. Delta seven eight."
    wins = sentence_windows(text, tok.offsets(text), budget=7)
    pieces = [text[s:e] for s, e in wins]
    assert len(wins) > 1
    for p in pieces:
        assert p[0].isupper() and p.endswith(".")
        assert tok.count(p) <= 7
    # every sentence appears whole in some window
    for sent in ["Alpha one two.", "Beta three four five.", "Gamma six.", "Delta seven eight."]:
        assert any(sent in p for p in pieces)


def test_sentence_windows_split_an_oversized_sentence(tok):
    text = "Short one. " + words(50) + ". Tail here."
    wins = sentence_windows(text, tok.offsets(text), budget=8)
    assert all(tok.count(text[s:e]) <= 8 for s, e in wins)
    covered = set()
    for s, e in wins:
        covered.update(range(s, e))
    for s, e in tok.offsets(text):
        assert s in covered


def test_sentence_windows_handle_decimals_and_empty(tok):
    text = "Version 4.0 shipped. It is fast."
    assert [text[s:e] for s, e in sentence_windows(text, tok.offsets(text), budget=3)] == ["Version 4.0 shipped.", "It is fast."]
    assert sentence_windows("", [], budget=3) == [(0, 0)]


def test_unrelated_window_does_not_outvote_the_relevant_one(nli_model):
    # The relevant window entails; an unrelated window scores a confident
    # contradiction (as real SNLI models do). Relevance picks the window, so
    # the unrelated one cannot win on strength alone.
    passage = (
        "Filler about parking DISTRACTOR rules. " * 6
        + "The ferry carried many passengers SUPPORTS. "
        + "More filler about lighting DISTRACTOR plans. " * 6
    )
    [res] = run_nli([("ferry carried passengers", passage)], nli_model, ranker=FakeReranker())
    assert res["label"] == "entailment"
    assert "SUPPORTS" in passage[res["evidence_span"][0] : res["evidence_span"][1]]
    assert res["windows"] > bounds.NLI_TOP_WINDOWS
    assert len(res["considered"]) == bounds.NLI_TOP_WINDOWS


def test_only_the_top_windows_reach_the_nli_model(nli_model):
    passage = "Some sentence here. " * 40 + "ferry passengers SUPPORTS."
    run_nli([("ferry passengers", passage)], nli_model, ranker=FakeReranker())
    assert len(nli_model.calls) == bounds.NLI_TOP_WINDOWS


def test_considered_windows_report_span_relevance_and_label(nli_model):
    passage = "Alpha DISTRACTOR text. " * 10 + "ferry SUPPORTS."
    [res] = run_nli([("ferry", passage)], nli_model, ranker=FakeReranker())
    for w in res["considered"]:
        assert set(w) == {"span", "relevance", "label", "scores"}
    rel = [w["relevance"] for w in res["considered"]]
    assert rel == sorted(rel, reverse=True)


def test_windowing_a_maximal_passage_is_fast(tok):
    import time

    text = ("Short sentence number here. " * 800)[: bounds.MAX_TEXT_CHARS]
    t0 = time.monotonic()
    for _ in range(20):
        sentence_windows(text, tok.offsets(text), budget=128)
    # Quadratic sentence-to-token matching took seconds per call here.
    assert time.monotonic() - t0 < 2.0


# ── #245: evidence_span units ──


def test_evidence_span_counts_code_points_with_emoji_and_astral_text(nli_model):
    # Astral characters (emoji, math letters) are one code point but two
    # UTF-16 code units. The CLI reports code points and says so.
    lead = "\U0001F600 \U0001D518\U0001D52B\U0001D526 \U0001F469\u200d\U0001F469\u200d\U0001F467 intro. "
    passage = lead + " ".join(["filler"] * 40) + ". The \U0001F680 target fact SUPPORTS it. " + " ".join(["tail"] * 40) + "."
    [res] = run_nli([("the target fact", passage)], nli_model)
    s, e = res["evidence_span"]
    assert "\U0001F680 target fact SUPPORTS" in passage[s:e]
    for w in res["considered"]:
        ws, we = w["span"]
        assert 0 <= ws <= we <= len(passage)


def test_cli_nli_declares_its_span_units(monkeypatch, tmp_path, nli_model):
    import io
    import json

    from local_evidence import cli

    monkeypatch.setenv("LOCAL_EVIDENCE_HOME", str(tmp_path))
    monkeypatch.setattr(cli, "load_nli_engines", lambda home: (nli_model, FakeReranker()))
    out = io.StringIO()
    req = [{"claim": "c", "passage": "\U0001F600 SUPPORTS"}]
    assert cli.main(["nli"], stdin=io.BytesIO(json.dumps(req).encode()), stdout=out) == 0
    body = json.loads(out.getvalue())
    assert body["span_units"] == "codepoints"
