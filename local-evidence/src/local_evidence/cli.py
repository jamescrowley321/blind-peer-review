"""`local-evidence <subcommand>`: JSON on stdin, JSON on stdout.

    setup       download pinned weights (the ONLY networked command)
    retrieve    {queries, passages, top_k?, candidates?} -> ranked passage indices
    nli         [{claim, passage}] -> [{label, scores, ...}]
    tables      {path} -> table rows from a local PDF (needs the `tables` extra)
    benchmark   score the installed models against the committed fixture
    status      which pinned models are installed (offline)

Exit codes: 0 ok, 1 internal error, 2 bad input, 3 models/extra not installed,
4 benchmark below threshold. On failure stdout is {"error": {code, message}}.

All scores are advisory: they rank and pre-screen evidence. Nothing here says
whether a claim, or a finding, is right.
"""

import argparse
import json
import os
import sys
import time

from . import bounds, models, offline
from .bounds import InputError

EXIT_OK, EXIT_INTERNAL, EXIT_INPUT, EXIT_MODELS_MISSING, EXIT_BELOW_THRESHOLD = 0, 1, 2, 3, 4

ADVISORY = (
    "Advisory only: these scores rank and pre-screen evidence. They never block or clear a finding."
)


def load_retrieval_engines(home):
    from . import engines

    return engines.load_retrieval(home)


def load_nli_engines(home):
    """The NLI model plus the reranker that picks which windows it scores."""
    from . import engines

    return engines.load_nli(home)


def _pins(keys):
    m = models.load_manifest()["models"]
    return {k: f"{m[k]['repo_id']}@{m[k]['revision']}" for k in keys}


def _retrieve(payload, home):
    from .retrieve import run_retrieve

    req = bounds.validate_retrieve(payload)
    emb, rr = load_retrieval_engines(home)
    out = run_retrieve(req, emb, rr)
    return {"advisory": True, "note": ADVISORY, "models": _pins(["embedder", "reranker"]), **out}


def _nli(payload, home):
    from .nli import run_nli

    pairs = bounds.validate_nli(payload)
    model, ranker = load_nli_engines(home)
    return {"advisory": True, "note": ADVISORY, "models": _pins(["nli", "reranker"]), "results": run_nli(pairs, model, ranker)}


def _tables(payload, home):
    from .tables import extract_tables

    return {"advisory": True, **extract_tables(bounds.validate_tables(payload))}


def _benchmark(fixture_path, home):
    from .benchmark import default_fixture_path, load_fixture, score
    from .nli import run_nli
    from .retrieve import run_retrieve

    fx = load_fixture(fixture_path or default_fixture_path())
    emb, rr = load_retrieval_engines(home)
    nli_model, ranker = load_nli_engines(home)

    def nli_fn(pairs):
        out = []
        for i in range(0, len(pairs), bounds.MAX_NLI_PAIRS):
            out.extend(run_nli(pairs[i : i + bounds.MAX_NLI_PAIRS], nli_model, ranker))
        return out

    def retrieve_fn(queries, passages):
        req = bounds.validate_retrieve({"queries": queries, "passages": passages, "top_k": 1})
        return [r["ranked"][0]["passage"] for r in run_retrieve(req, emb, rr)["results"]]

    t0 = time.monotonic()
    report = score(fx, nli_fn, retrieve_fn)
    report["seconds"] = round(time.monotonic() - t0, 2)
    report["models"] = _pins(["embedder", "reranker", "nli"])
    report["fixture"] = str(fixture_path or default_fixture_path())
    return report


def _emit(stdout, obj):
    stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    stdout.flush()


def _error(stdout, code, message, exit_code):
    _emit(stdout, {"error": {"code": code, "message": message}})
    print(f"local-evidence: {message}", file=sys.stderr)
    return exit_code


def main(argv=None, stdin=None, stdout=None):
    parser = argparse.ArgumentParser(prog="local-evidence", description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("setup", help="download pinned model weights (networked)")
    for name in ("retrieve", "nli", "tables", "status"):
        sub.add_parser(name)
    b = sub.add_parser("benchmark")
    b.add_argument("--fixture", help="fixture JSON (default: the committed one)")
    args = parser.parse_args(argv)

    stdin = stdin if stdin is not None else sys.stdin.buffer
    stdout = stdout if stdout is not None else sys.stdout
    home = models.models_home()

    if args.command == "setup":
        try:
            _emit(stdout, models.setup(home, models.load_manifest()))
            return EXIT_OK
        except Exception as e:  # noqa: BLE001 - network/HTTP/OS errors too: always a JSON error
            return _error(stdout, "setup_failed", f"{type(e).__name__}: {e}", EXIT_INTERNAL)

    # Everything below is offline. Env first (read at import time by the HF
    # libraries), then the socket guard as the backstop.
    offline.enforce_offline(os.environ)
    restore = offline.block_network()
    try:
        if args.command == "status":
            _emit(stdout, {"home": str(home), "models": models.status(home, models.load_manifest())})
            return EXIT_OK
        if args.command == "benchmark":
            report = _benchmark(args.fixture, home)
            _emit(stdout, report)
            return EXIT_OK if report["passed"] else EXIT_BELOW_THRESHOLD
        payload = bounds.read_json(stdin)
        handler = {"retrieve": _retrieve, "nli": _nli, "tables": _tables}[args.command]
        _emit(stdout, handler(payload, home))
        return EXIT_OK
    except InputError as e:
        return _error(stdout, "input_error", str(e), EXIT_INPUT)
    except models.ModelsCorrupt as e:
        return _error(stdout, "models_corrupt", str(e), EXIT_MODELS_MISSING)
    except models.ModelsMissing as e:
        return _error(stdout, "models_missing", str(e), EXIT_MODELS_MISSING)
    except Exception as e:  # noqa: BLE001 - reported, never swallowed
        from .benchmark import FixtureError
        from .tables import TablesUnavailable

        if isinstance(e, TablesUnavailable):
            return _error(stdout, "tables_unavailable", str(e), EXIT_MODELS_MISSING)
        if isinstance(e, FixtureError):
            return _error(stdout, "fixture_error", str(e), EXIT_INPUT)
        if isinstance(e, offline.NetworkBlocked):
            return _error(stdout, "network_blocked", str(e), EXIT_INTERNAL)
        return _error(stdout, "internal_error", f"{type(e).__name__}: {e}", EXIT_INTERNAL)
    finally:
        restore()


if __name__ == "__main__":
    sys.exit(main())
