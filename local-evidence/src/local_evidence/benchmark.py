"""Benchmark the installed models against a committed, synthetic fixture.

The fixture holds invented claim/passage pairs with expected NLI labels, and
retrieval queries with the index of the passage that should rank first. It is
deliberately non-sensitive: fictional organisations, places and numbers.

The thresholds live in the fixture next to the data they apply to. A run below
either one exits non-zero, so a model or dependency change that degrades
quality is caught before anyone relies on the scores.
"""

import json
from pathlib import Path

from . import bounds
from .nli import LABELS


class FixtureError(ValueError):
    pass


def default_fixture_path():
    return Path(__file__).with_name("data") / "benchmark.json"


def _req(obj, key, kind, where):
    if key not in obj:
        raise FixtureError(f"{where}: missing {key}")
    v = obj[key]
    if kind is int and isinstance(v, bool) or not isinstance(v, kind):
        raise FixtureError(f"{where}.{key} has the wrong type")
    if kind is str and not v.strip():
        raise FixtureError(f"{where}.{key} is empty")
    return v


def load_fixture(path):
    try:
        fx = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise FixtureError(f"cannot read fixture {path} as JSON: {e}") from None
    if not isinstance(fx, dict) or fx.get("version") != 1:
        raise FixtureError("fixture version must be 1")
    th = _req(fx, "thresholds", dict, "fixture")
    for k in ("nli_accuracy", "retrieval_top1"):
        v = _req(th, k, (int, float), "thresholds")
        if isinstance(v, bool) or not 0 < v <= 1:
            raise FixtureError(f"thresholds.{k} must be in (0, 1]")

    seen = set()

    def unique(i, where):
        if i in seen:
            raise FixtureError(f"{where}: duplicate id {i!r}")
        seen.add(i)

    for n, c in enumerate(_req(fx, "nli", list, "fixture")):
        where = f"nli[{n}]"
        if not isinstance(c, dict):
            raise FixtureError(f"{where} must be an object")
        unique(_req(c, "id", str, where), where)
        _req(c, "claim", str, where)
        _req(c, "passage", str, where)
        if c.get("expected") not in LABELS:
            raise FixtureError(f"{where}.expected must be one of {LABELS}")

    r = _req(fx, "retrieval", dict, "fixture")
    passages = _req(r, "passages", list, "retrieval")
    if not passages or not all(isinstance(p, str) and p.strip() for p in passages):
        raise FixtureError("retrieval.passages must be non-empty strings")
    for n, q in enumerate(_req(r, "queries", list, "retrieval")):
        where = f"retrieval.queries[{n}]"
        if not isinstance(q, dict):
            raise FixtureError(f"{where} must be an object")
        unique(_req(q, "id", str, where), where)
        _req(q, "query", str, where)
        e = q.get("expected_first")
        if isinstance(e, bool) or not isinstance(e, int) or not 0 <= e < len(passages):
            raise FixtureError(f"{where}.expected_first must index retrieval.passages")
    if not fx["nli"] or not r["queries"]:
        raise FixtureError("fixture needs at least one nli case and one retrieval query")
    # The benchmark sends the retrieval set as ONE request, so it must fit one.
    if len(passages) > bounds.MAX_PASSAGES or len(r["queries"]) > bounds.MAX_QUERIES:
        raise FixtureError(
            f"retrieval has {len(passages)} passages / {len(r['queries'])} queries; "
            f"one request allows {bounds.MAX_PASSAGES} / {bounds.MAX_QUERIES}"
        )
    return fx


def score(fx, nli_fn, retrieve_fn):
    """`nli_fn(pairs) -> [{label}]`; `retrieve_fn(queries, passages) -> [first index]`."""
    cases = fx["nli"]
    got = nli_fn([(c["claim"], c["passage"]) for c in cases])
    per_label = {k: {"correct": 0, "total": 0} for k in LABELS}
    nli_fail = []
    for c, g in zip(cases, got):
        per_label[c["expected"]]["total"] += 1
        if g["label"] == c["expected"]:
            per_label[c["expected"]]["correct"] += 1
        else:
            nli_fail.append({"id": c["id"], "expected": c["expected"], "got": g["label"]})
    nli_correct = sum(v["correct"] for v in per_label.values())
    nli_acc = nli_correct / len(cases)

    qs = fx["retrieval"]["queries"]
    firsts = retrieve_fn([q["query"] for q in qs], fx["retrieval"]["passages"])
    r_fail = [
        {"id": q["id"], "expected": q["expected_first"], "got": f} for q, f in zip(qs, firsts) if f != q["expected_first"]
    ]
    r_acc = (len(qs) - len(r_fail)) / len(qs)

    th = fx["thresholds"]
    return {
        "nli": {
            "accuracy": round(nli_acc, 4),
            "correct": nli_correct,
            "total": len(cases),
            "threshold": th["nli_accuracy"],
            "per_label": per_label,
            "failures": nli_fail,
        },
        "retrieval": {
            "top1_accuracy": round(r_acc, 4),
            "correct": len(qs) - len(r_fail),
            "total": len(qs),
            "threshold": th["retrieval_top1"],
            "failures": r_fail,
        },
        "passed": nli_acc >= th["nli_accuracy"] and r_acc >= th["retrieval_top1"],
    }
