import copy
import json

import pytest

from local_evidence.benchmark import FixtureError, default_fixture_path, load_fixture, score


def committed():
    return json.loads(default_fixture_path().read_text(encoding="utf-8"))


def write(tmp_path, obj):
    p = tmp_path / "fx.json"
    p.write_text(json.dumps(obj), encoding="utf-8")
    return p


def test_the_committed_fixture_parses():
    fx = load_fixture(default_fixture_path())
    labels = {c["expected"] for c in fx["nli"]}
    assert labels == {"entailment", "contradiction", "neutral"}
    assert len(fx["nli"]) >= 15
    assert len(fx["retrieval"]["queries"]) >= 8
    assert 0 < fx["thresholds"]["nli_accuracy"] <= 1
    assert 0 < fx["thresholds"]["retrieval_top1"] <= 1


def test_committed_fixture_is_balanced_across_labels():
    fx = load_fixture(default_fixture_path())
    counts = {}
    for c in fx["nli"]:
        counts[c["expected"]] = counts.get(c["expected"], 0) + 1
    assert max(counts.values()) - min(counts.values()) <= 2, counts


def test_ids_are_unique():
    fx = load_fixture(default_fixture_path())
    ids = [c["id"] for c in fx["nli"]] + [q["id"] for q in fx["retrieval"]["queries"]]
    assert len(ids) == len(set(ids))


@pytest.mark.parametrize(
    "mutate, message",
    [
        (lambda f: f["nli"][0].update(expected="maybe"), "expected"),
        (lambda f: f["nli"][0].pop("claim"), "claim"),
        (lambda f: f["retrieval"]["queries"][0].update(expected_first=999), "expected_first"),
        (lambda f: f["retrieval"]["queries"][0].update(expected_first=True), "expected_first"),
        (lambda f: f["thresholds"].update(nli_accuracy=1.5), "nli_accuracy"),
        (lambda f: f.pop("thresholds"), "thresholds"),
        (lambda f: f["nli"].append(copy.deepcopy(f["nli"][0])), "duplicate"),
        (lambda f: f.update(version=2), "version"),
    ],
)
def test_malformed_fixtures_are_refused(tmp_path, mutate, message):
    fx = committed()
    mutate(fx)
    with pytest.raises(FixtureError, match=message):
        load_fixture(write(tmp_path, fx))


def test_unreadable_fixture_is_refused(tmp_path):
    p = tmp_path / "bad.json"
    p.write_text("{", encoding="utf-8")
    with pytest.raises(FixtureError, match="JSON"):
        load_fixture(p)


def _perfect(fx):
    def nli(pairs):
        lookup = {(c["claim"], c["passage"]): c["expected"] for c in fx["nli"]}
        return [{"label": lookup[p]} for p in pairs]

    def retrieve(queries, passages):
        lookup = {q["query"]: q["expected_first"] for q in fx["retrieval"]["queries"]}
        return [lookup[q] for q in queries]

    return nli, retrieve


def test_score_passes_when_everything_matches():
    fx = load_fixture(default_fixture_path())
    nli, retrieve = _perfect(fx)
    rep = score(fx, nli, retrieve)
    assert rep["passed"] is True
    assert rep["nli"]["accuracy"] == 1.0
    assert rep["retrieval"]["top1_accuracy"] == 1.0
    assert rep["nli"]["failures"] == [] and rep["retrieval"]["failures"] == []


def test_score_fails_below_the_threshold_and_names_the_misses():
    fx = load_fixture(default_fixture_path())
    rep = score(fx, lambda pairs: [{"label": "neutral"} for _ in pairs], lambda q, p: [0 for _ in q])
    assert rep["passed"] is False
    assert rep["nli"]["accuracy"] < fx["thresholds"]["nli_accuracy"]
    assert rep["nli"]["failures"]
    assert all({"id", "expected", "got"} <= set(f) for f in rep["nli"]["failures"])
    assert set(rep["nli"]["per_label"]) == {"entailment", "contradiction", "neutral"}


def test_non_object_query_entries_are_a_fixture_error(tmp_path):
    fx = committed()
    fx["retrieval"]["queries"][0] = "not an object"
    with pytest.raises(FixtureError, match="queries"):
        load_fixture(write(tmp_path, fx))


def test_fixture_over_the_request_bounds_is_refused_up_front(tmp_path, monkeypatch):
    from local_evidence import bounds

    fx = committed()
    monkeypatch.setattr(bounds, "MAX_PASSAGES", 3)
    with pytest.raises(FixtureError, match="passages"):
        load_fixture(write(tmp_path, fx))
