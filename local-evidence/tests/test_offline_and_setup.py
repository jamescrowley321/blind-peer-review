import hashlib
import io
import json
import socket
import sys

import pytest

from local_evidence import cli, models, offline


# ── offline enforcement ──


def test_enforce_offline_sets_every_flag():
    env = {"HF_HUB_OFFLINE": "0"}
    offline.enforce_offline(env)
    assert env["HF_HUB_OFFLINE"] == "1"
    assert env["TRANSFORMERS_OFFLINE"] == "1"
    assert env["HF_HUB_DISABLE_TELEMETRY"] == "1"
    assert env["HF_DATASETS_OFFLINE"] == "1"


def test_block_network_refuses_outbound_connections(monkeypatch):
    restore = offline.block_network()
    try:
        with pytest.raises(offline.NetworkBlocked):
            socket.create_connection(("huggingface.co", 443), timeout=1)
        s = socket.socket()
        try:
            with pytest.raises(offline.NetworkBlocked):
                s.connect(("127.0.0.1", 9))
        finally:
            s.close()
        with pytest.raises(offline.NetworkBlocked):
            socket.getaddrinfo("huggingface.co", 443)
    finally:
        restore()


# ── model presence ──


def test_manifest_pins_every_model_to_a_full_commit_sha():
    m = models.load_manifest()
    assert set(m["models"]) == {"embedder", "reranker", "nli"}
    for key, e in m["models"].items():
        assert len(e["revision"]) == 40 and int(e["revision"], 16) >= 0, key
        assert e["license"] in {"MIT", "Apache-2.0"}, key
        assert "model.safetensors" in e["files"], key
        assert not any(f.endswith((".bin", ".pt", ".pth", ".pkl", ".ckpt", ".msgpack", ".h5")) for f in e["files"]), key
        assert set(e["sha256"]) == set(e["files"]), f"{key}: every file needs a sha256"


def test_missing_models_name_the_setup_command(tmp_path):
    with pytest.raises(models.ModelsMissing) as exc:
        models.require(tmp_path, models.load_manifest(), ["nli"])
    assert "setup" in str(exc.value)
    assert "nli-deberta" in str(exc.value)


def test_partial_download_counts_as_missing(tmp_path):
    m = models.load_manifest()
    d = models.model_dir(tmp_path, m["models"]["nli"])
    d.mkdir(parents=True)
    (d / "config.json").write_text("{}")
    with pytest.raises(models.ModelsMissing):
        models.require(tmp_path, m, ["nli"])


def _fake_manifest(content=b"weights"):
    return {
        "version": 1,
        "models": {
            "nli": {
                "repo_id": "org/tiny",
                "revision": "a" * 40,
                "license": "Apache-2.0",
                "role": "test",
                "max_tokens": 8,
                "files": ["config.json", "model.safetensors"],
                "sha256": {
                    "config.json": hashlib.sha256(b"{}").hexdigest(),
                    "model.safetensors": hashlib.sha256(content).hexdigest(),
                },
            }
        },
    }


def _downloader(calls, content=b"weights"):
    def download(**kw):
        calls.append(kw)
        from pathlib import Path

        d = Path(kw["local_dir"])
        d.mkdir(parents=True, exist_ok=True)
        (d / "config.json").write_text("{}")
        (d / "model.safetensors").write_bytes(content)
        return str(d)

    return download


def test_setup_downloads_the_pinned_revision_with_an_allowlist(tmp_path):
    calls = []
    m = _fake_manifest()
    report = models.setup(tmp_path, m, download=_downloader(calls))
    [kw] = calls
    assert kw["repo_id"] == "org/tiny"
    assert kw["revision"] == "a" * 40
    assert kw["allow_patterns"] == ["config.json", "model.safetensors"]
    assert report["models"][0]["revision"] == "a" * 40
    models.require(tmp_path, m, ["nli"])  # now present


def test_setup_refuses_weights_whose_hash_does_not_match(tmp_path):
    m = _fake_manifest(content=b"expected")
    with pytest.raises(models.SetupError, match="sha256"):
        models.setup(tmp_path, m, download=_downloader([], content=b"tampered"))
    with pytest.raises(models.ModelsMissing):
        models.require(tmp_path, m, ["nli"])


def test_setup_refuses_a_manifest_that_lists_a_pickle_file(tmp_path):
    m = _fake_manifest()
    m["models"]["nli"]["files"].append("pytorch_model.bin")
    with pytest.raises(models.SetupError, match="pickle"):
        models.setup(tmp_path, m, download=_downloader([]))


def test_setup_refuses_an_unpinned_revision(tmp_path):
    m = _fake_manifest()
    m["models"]["nli"]["revision"] = "main"
    with pytest.raises(models.SetupError, match="revision"):
        models.setup(tmp_path, m, download=_downloader([]))


# ── CLI ──


def run_cli(argv, stdin_obj, monkeypatch, tmp_path):
    monkeypatch.setenv("LOCAL_EVIDENCE_HOME", str(tmp_path))
    out = io.StringIO()
    code = cli.main(argv, stdin=io.BytesIO(json.dumps(stdin_obj).encode()), stdout=out)
    return code, json.loads(out.getvalue())


def test_cli_without_models_fails_with_run_setup_and_downloads_nothing(monkeypatch, tmp_path):
    monkeypatch.delitem(sys.modules, "huggingface_hub", raising=False)
    code, body = run_cli(["nli"], [{"claim": "c", "passage": "p"}], monkeypatch, tmp_path)
    assert code == cli.EXIT_MODELS_MISSING
    assert body["error"]["code"] == "models_missing"
    assert "setup" in body["error"]["message"]
    # Nothing that can download was even imported.
    assert "huggingface_hub" not in sys.modules


def test_cli_sets_offline_env_before_any_model_code(monkeypatch, tmp_path):
    for k in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY"):
        monkeypatch.delenv(k, raising=False)
    run_cli(["retrieve"], {"queries": ["q"], "passages": ["p"]}, monkeypatch, tmp_path)
    import os

    assert os.environ["HF_HUB_OFFLINE"] == "1"
    assert os.environ["TRANSFORMERS_OFFLINE"] == "1"
    assert os.environ["HF_HUB_DISABLE_TELEMETRY"] == "1"


def test_cli_input_errors_are_json_with_exit_2(monkeypatch, tmp_path):
    code, body = run_cli(["retrieve"], {"queries": []}, monkeypatch, tmp_path)
    assert code == cli.EXIT_INPUT
    assert body["error"]["code"] == "input_error"


def test_cli_runs_retrieve_with_injected_engines(monkeypatch, tmp_path):
    from conftest import FakeEmbedder, FakeReranker

    monkeypatch.setattr(cli, "load_retrieval_engines", lambda home: (FakeEmbedder(["a", "b"]), FakeReranker()))
    code, body = run_cli(["retrieve"], {"queries": ["a"], "passages": ["b", "a"]}, monkeypatch, tmp_path)
    assert code == 0
    assert body["results"][0]["ranked"][0]["passage"] == 1
    assert body["advisory"] is True


def test_cli_runs_nli_with_injected_engine(monkeypatch, tmp_path, nli_model):
    from conftest import FakeReranker

    monkeypatch.setattr(cli, "load_nli_engines", lambda home: (nli_model, FakeReranker()))
    code, body = run_cli(["nli"], [{"claim": "c", "passage": "SUPPORTS"}], monkeypatch, tmp_path)
    assert code == 0
    assert body["results"][0]["label"] == "entailment"


def test_benchmark_exits_nonzero_below_threshold(monkeypatch, tmp_path):
    from conftest import FakeEmbedder, FakeNliModel, FakeReranker

    monkeypatch.setattr(cli, "load_retrieval_engines", lambda home: (FakeEmbedder(["zzz"]), FakeReranker()))
    monkeypatch.setattr(cli, "load_nli_engines", lambda home: (FakeNliModel(max_tokens=512), FakeReranker()))
    code, body = run_cli(["benchmark"], {}, monkeypatch, tmp_path)
    assert code == cli.EXIT_BELOW_THRESHOLD
    assert body["passed"] is False


def test_setup_refuses_a_manifest_file_without_a_hash(tmp_path):
    m = _fake_manifest()
    del m["models"]["nli"]["sha256"]["config.json"]
    with pytest.raises(models.SetupError, match="sha256"):
        models.setup(tmp_path, m, download=_downloader([]))


def test_a_file_changed_after_setup_is_caught_at_load(tmp_path):
    m = _fake_manifest()
    models.setup(tmp_path, m, download=_downloader([]))
    d = models.model_dir(tmp_path, m["models"]["nli"])
    (d / "config.json").write_text('{"id2label": {"0": "entailment"}}')
    with pytest.raises(models.ModelsCorrupt, match="config.json"):
        models.require(tmp_path, m, ["nli"])


def test_corrupt_models_exit_3_with_their_own_code(monkeypatch, tmp_path):
    def boom(home):
        raise models.ModelsCorrupt("sha256 of config.json changed; re-run setup")

    monkeypatch.setattr(cli, "load_nli_engines", boom)
    code, body = run_cli(["nli"], [{"claim": "c", "passage": "p"}], monkeypatch, tmp_path)
    assert code == cli.EXIT_MODELS_MISSING
    assert body["error"]["code"] == "models_corrupt"


def test_any_setup_failure_is_a_json_error(monkeypatch, tmp_path):
    def boom(home, manifest):
        raise OSError("connection reset")

    monkeypatch.setattr(models, "setup", boom)
    code, body = run_cli(["setup"], {}, monkeypatch, tmp_path)
    assert code == cli.EXIT_INTERNAL
    assert body["error"]["code"] == "setup_failed"
    assert "connection reset" in body["error"]["message"]


def test_nli_labels_must_match_in_order():
    from local_evidence.engines import check_labels

    expected = ["contradiction", "entailment", "neutral"]
    assert check_labels({0: "contradiction", 1: "entailment", 2: "neutral"}, expected) == {
        0: "contradiction", 1: "entailment", 2: "neutral"
    }
    assert check_labels({"0": "CONTRADICTION", "1": "Entailment", "2": "neutral"}, expected)[0] == "contradiction"
    with pytest.raises(RuntimeError, match="labels"):
        check_labels({0: "entailment", 1: "contradiction", 2: "neutral"}, expected)  # swapped ids
    with pytest.raises(RuntimeError, match="labels"):
        check_labels({0: "contradiction", 1: "entailment"}, expected)


def test_manifest_holds_nothing_but_its_schema():
    # .gitleaks.toml exempts models.json (hash keys like "tokenizer.json" trip
    # the generic-api-key rule). This keeps the exemption from hiding a secret.
    import re

    m = models.load_manifest()
    assert set(m) == {"version", "_comment", "models"}
    allowed = {"repo_id", "revision", "license", "role", "max_tokens", "files", "sha256", "query_prefix", "labels"}
    for key, e in m["models"].items():
        assert set(e) <= allowed, (key, set(e) - allowed)
        assert re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", e["repo_id"]), key
        for f, h in e["sha256"].items():
            assert re.fullmatch(r"[0-9a-f]{64}", h), (key, f)
