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


# ── #245: the guard also covers DNS and UDP ──


@pytest.mark.parametrize(
    "lookup",
    [
        lambda: socket.getaddrinfo("example.invalid", 443),
        lambda: socket.gethostbyname("example.invalid"),
        lambda: socket.gethostbyname_ex("example.invalid"),
        lambda: socket.gethostbyaddr("127.0.0.1"),
        lambda: socket.getnameinfo(("127.0.0.1", 443), 0),
    ],
    ids=["getaddrinfo", "gethostbyname", "gethostbyname_ex", "gethostbyaddr", "getnameinfo"],
)
def test_block_network_refuses_dns_lookups(lookup):
    restore = offline.block_network()
    try:
        with pytest.raises(offline.NetworkBlocked):
            lookup()
    finally:
        restore()


def test_block_network_refuses_udp_datagrams():
    restore = offline.block_network()
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        with pytest.raises(offline.NetworkBlocked):
            s.sendto(b"x", ("127.0.0.1", 9))
        with pytest.raises(offline.NetworkBlocked):
            s.sendmsg([b"x"], [], 0, ("127.0.0.1", 9))
        with pytest.raises(offline.NetworkBlocked):
            s.connect(("127.0.0.1", 53))
    finally:
        s.close()
        restore()


def test_block_network_leaves_unix_sockets_and_restores_everything():
    before = {n: getattr(socket, n) for n in offline.GUARDED_FUNCTIONS}
    before_methods = {n: getattr(socket.socket, n) for n in offline.GUARDED_METHODS}
    restore = offline.block_network()
    try:
        a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)
        try:
            a.send(b"ok")
            assert b.recv(2) == b"ok"
        finally:
            a.close()
            b.close()
    finally:
        restore()
    assert {n: getattr(socket, n) for n in offline.GUARDED_FUNCTIONS} == before
    assert {n: getattr(socket.socket, n) for n in offline.GUARDED_METHODS} == before_methods


# ── #245: unreadable model files and markers degrade to "models missing" ──


def _install_real_layout(home, keys=("nli", "reranker"), marker=None):
    """Every file the real manifest lists, with dummy bytes, plus a marker."""
    m = models.load_manifest()
    for key in keys:
        e = m["models"][key]
        d = models.model_dir(home, e)
        d.mkdir(parents=True, exist_ok=True)
        for f in e["files"]:
            (d / f).write_bytes(b"dummy")
        body = json.dumps({"repo_id": e["repo_id"], "revision": e["revision"]}) if marker is None else marker
        (d / models.MARKER).write_text(body, encoding="utf-8")
    return m


@pytest.mark.parametrize("marker", ["[]", '"done"', "null", "42"])
def test_a_marker_that_is_not_a_json_object_is_models_missing(tmp_path, monkeypatch, marker):
    m = _install_real_layout(tmp_path, marker=marker)
    with pytest.raises(models.ModelsMissing) as exc:
        models.require(tmp_path, m, ["nli"])
    assert not isinstance(exc.value, models.ModelsCorrupt)
    assert models.status(tmp_path, m)["nli"]["installed"] is False
    code, body = run_cli(["nli"], [{"claim": "c", "passage": "p"}], monkeypatch, tmp_path)
    assert (code, body["error"]["code"]) == (cli.EXIT_MODELS_MISSING, "models_missing")


needs_permissions = pytest.mark.skipif(
    not hasattr(__import__("os"), "geteuid") or __import__("os").geteuid() == 0,
    reason="chmod does not stop root from reading",
)


@needs_permissions
def test_an_unreadable_model_file_is_models_missing_not_internal_error(tmp_path, monkeypatch):
    m = _install_real_layout(tmp_path)
    f = models.model_dir(tmp_path, m["models"]["nli"]) / "model.safetensors"
    f.chmod(0)
    try:
        with pytest.raises(models.ModelsMissing, match="model.safetensors") as exc:
            models.require(tmp_path, m, ["nli"])
        assert not isinstance(exc.value, models.ModelsCorrupt)
        assert models.status(tmp_path, m)["nli"]["installed"] is False
        code, body = run_cli(["nli"], [{"claim": "c", "passage": "p"}], monkeypatch, tmp_path)
        assert (code, body["error"]["code"]) == (cli.EXIT_MODELS_MISSING, "models_missing")
    finally:
        f.chmod(0o644)


@needs_permissions
def test_an_unreadable_marker_or_model_dir_is_models_missing(tmp_path, monkeypatch):
    m = _install_real_layout(tmp_path)
    d = models.model_dir(tmp_path, m["models"]["nli"])
    d.chmod(0)
    try:
        with pytest.raises(models.ModelsMissing):
            models.require(tmp_path, m, ["nli"])
        assert models.status(tmp_path, m)["nli"]["installed"] is False
        code, body = run_cli(["nli"], [{"claim": "c", "passage": "p"}], monkeypatch, tmp_path)
        assert (code, body["error"]["code"]) == (cli.EXIT_MODELS_MISSING, "models_missing")
    finally:
        d.chmod(0o755)


def test_an_unreadable_file_mid_verify_is_models_missing(tmp_path, monkeypatch):
    # Readable when presence is checked, unreadable when it is hashed. No
    # chmod involved, so this runs as root too.
    m = _install_real_layout(tmp_path)
    real = models._sha256

    def flaky(path):
        raise PermissionError(13, "Permission denied", str(path))

    monkeypatch.setattr(models, "_sha256", flaky)
    with pytest.raises(models.ModelsMissing, match="unreadable") as exc:
        models.require(tmp_path, m, ["nli"])
    assert not isinstance(exc.value, models.ModelsCorrupt)
    code, body = run_cli(["nli"], [{"claim": "c", "passage": "p"}], monkeypatch, tmp_path)
    assert (code, body["error"]["code"]) == (cli.EXIT_MODELS_MISSING, "models_missing")
    # `status` does not hash, so it cannot see a read that fails only mid-hash.
    assert models.status(tmp_path, m)["nli"]["installed"] is True
    monkeypatch.setattr(models, "_sha256", real)
    with pytest.raises(models.ModelsCorrupt):  # dummy bytes, so now a hash mismatch
        models.require(tmp_path, m, ["nli"])


# ── #245: only manifest files may sit in a model directory ──


@pytest.mark.parametrize(
    "stray",
    ["model.safetensors.index.json", "pytorch_model.bin", "generation_config.json", "sub/config.json", ".hidden"],
)
def test_a_file_not_in_the_manifest_is_refused(tmp_path, stray):
    m = _fake_manifest()
    models.setup(tmp_path, m, download=_downloader([]))
    d = models.model_dir(tmp_path, m["models"]["nli"])
    (d / stray).parent.mkdir(parents=True, exist_ok=True)
    (d / stray).write_text("{}")
    with pytest.raises(models.ModelsCorrupt, match=stray.split("/")[0]):
        models.require(tmp_path, m, ["nli"])


def test_a_stray_symlink_or_directory_is_refused(tmp_path):
    m = _fake_manifest()
    models.setup(tmp_path, m, download=_downloader([]))
    d = models.model_dir(tmp_path, m["models"]["nli"])
    (d / "linked").symlink_to(tmp_path)
    with pytest.raises(models.ModelsCorrupt, match="linked"):
        models.require(tmp_path, m, ["nli"])
    (d / "linked").unlink()
    (d / "empty-dir").mkdir()
    with pytest.raises(models.ModelsCorrupt, match="empty-dir"):
        models.require(tmp_path, m, ["nli"])


def test_status_reports_a_model_with_unlisted_files_as_not_installed(tmp_path):
    m = _fake_manifest()
    models.setup(tmp_path, m, download=_downloader([]))
    assert models.status(tmp_path, m)["nli"]["installed"] is True
    (models.model_dir(tmp_path, m["models"]["nli"]) / "extra.json").write_text("{}")
    assert models.status(tmp_path, m)["nli"]["installed"] is False


@needs_permissions
def test_a_directory_that_cannot_be_listed_is_not_taken_as_empty(tmp_path):
    # 0o311: traversable (x) but not listable (no r). os.walk would skip it quietly.
    m = _fake_manifest()
    models.setup(tmp_path, m, download=_downloader([]))
    d = models.model_dir(tmp_path, m["models"]["nli"])
    hidden = d / ".cache" / "huggingface"
    hidden.mkdir(parents=True)
    (hidden / "x").write_text("x")
    hidden.chmod(0o311)
    try:
        with pytest.raises(models.ModelsMissing, match="unreadable"):
            models.require(tmp_path, m, ["nli"])
        assert models.status(tmp_path, m)["nli"]["installed"] is False
        with pytest.raises(models.SetupError, match="could not remove|unlisted|list"):
            # setup's cleanup walk must fail loudly too, not skip it.
            models._remove_unlisted(tmp_path, dict(m["models"]["nli"], files=[]))
    finally:
        hidden.chmod(0o755)


@pytest.mark.parametrize("level", ["models", "repo", "revision"])
def test_a_symlink_under_home_is_refused_and_setup_never_cleans_through_it(tmp_path, level):
    home = tmp_path / "home"
    m = _fake_manifest()
    e = m["models"]["nli"]
    d = models.model_dir(home, e)
    link = {"models": home / "models", "repo": d.parent, "revision": d}[level]
    victim = tmp_path / "victim"
    target = victim
    # Lay out the victim so the link resolves to a plausible model directory.
    tail = d.relative_to(link)
    (victim / tail).mkdir(parents=True)
    canary = victim / tail / "canary.txt"
    canary.write_text("keep me")
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(target, target_is_directory=True)
    with pytest.raises(models.SetupError, match="symlink"):
        models.setup(home, m, download=_downloader([]))
    assert canary.read_text() == "keep me"
    with pytest.raises(models.ModelsCorrupt, match="symlink"):
        models.require(home, m, ["nli"])
    assert models.status(home, m)["nli"]["installed"] is False


def test_huggingface_download_bookkeeping_is_allowed(tmp_path):
    # snapshot_download(local_dir=...) writes .cache/huggingface/; transformers never reads it.
    m = _fake_manifest()
    models.setup(tmp_path, m, download=_downloader([]))
    d = models.model_dir(tmp_path, m["models"]["nli"])
    meta = d / ".cache" / "huggingface" / "download"
    meta.mkdir(parents=True)
    (meta / "model.safetensors.metadata").write_text("abc\n")
    (d / ".cache" / "huggingface" / ".gitignore").write_text("*\n")
    models.require(tmp_path, m, ["nli"])


def test_setup_removes_files_the_manifest_does_not_list(tmp_path):
    m = _fake_manifest()
    d = models.model_dir(tmp_path, m["models"]["nli"])
    (d / "sub").mkdir(parents=True)
    (d / "sub" / "x.json").write_text("{}")
    (d / "pytorch_model.bin").write_bytes(b"pickle")
    (d / "outside-link").symlink_to(tmp_path)
    keep = tmp_path / "keep.txt"
    keep.write_text("not ours")
    models.setup(tmp_path, m, download=_downloader([]))
    assert not (d / "sub").exists() and not (d / "pytorch_model.bin").exists()
    assert not (d / "outside-link").is_symlink()
    assert keep.read_text() == "not ours"  # a symlink is unlinked, never followed
    models.require(tmp_path, m, ["nli"])


def test_every_model_in_a_shared_home_is_checked(tmp_path):
    # Two models in one LOCAL_EVIDENCE_HOME: a stray file in either is caught.
    m = _fake_manifest()
    other = dict(m["models"]["nli"], repo_id="org/other")
    m["models"]["reranker"] = other
    models.setup(tmp_path, m, download=_downloader([]))
    models.require(tmp_path, m, ["nli", "reranker"])
    (models.model_dir(tmp_path, other) / "extra.safetensors").write_bytes(b"x")
    with pytest.raises(models.ModelsCorrupt, match="org/other.*extra.safetensors"):
        models.require(tmp_path, m, ["nli", "reranker"])


# ── #245: the gitleaks exemption for models.json cannot hide a secret ──

FREE_TEXT_LIMITS = {"_comment": 1200, "role": 200, "query_prefix": 120}
LICENSES = {"MIT", "Apache-2.0"}
LABELS = {"contradiction", "entailment", "neutral"}
# A run of 20+ token characters with no space: the shape of a key, not prose.
_TOKENISH = r"[A-Za-z0-9+/=_\-]{20,}"
# Identifiers (file names, repo ids) are hyphenated words, so for them the
# key shape is 20+ letters and digits with no separator at all.
_ID_TOKENISH = r"[A-Za-z0-9]{20,}"


def manifest_schema_problems(m):
    import re

    problems = []
    if set(m) != {"version", "_comment", "models"}:
        problems.append(f"top-level keys {sorted(m)}")
    if m.get("version") != 1:
        problems.append("version")
    texts = [("_comment", m.get("_comment"))]
    allowed = {"repo_id", "revision", "license", "role", "max_tokens", "files", "sha256", "query_prefix", "labels"}
    models_ = m.get("models")
    if not isinstance(models_, dict) or not set(models_) <= {"embedder", "reranker", "nli"}:
        return problems + ["models keys"]
    for key, e in models_.items():
        if set(e) - allowed:
            problems.append(f"{key}: extra fields {sorted(set(e) - allowed)}")
        repo = str(e.get("repo_id"))
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}/[A-Za-z0-9_.-]{1,64}", repo) or re.search(_ID_TOKENISH, repo):
            problems.append(f"{key}: repo_id")
        if not re.fullmatch(r"[0-9a-f]{40}", str(e.get("revision"))):
            problems.append(f"{key}: revision")
        if e.get("license") not in LICENSES:
            problems.append(f"{key}: license")
        mt = e.get("max_tokens")
        if isinstance(mt, bool) or not isinstance(mt, int) or not 1 <= mt <= 8192:
            problems.append(f"{key}: max_tokens")
        labels = e.get("labels", [])
        if not isinstance(labels, list) or not set(labels) <= LABELS or len(labels) != len(set(labels)):
            problems.append(f"{key}: labels")
        files = e.get("files")
        if not isinstance(files, list) or not all(
            isinstance(f, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", f) and not re.search(_ID_TOKENISH, f) for f in files
        ):
            problems.append(f"{key}: files")
        sha = e.get("sha256")
        if not isinstance(sha, dict) or set(sha) != set(files or []):
            problems.append(f"{key}: sha256 keys must equal files")
        else:
            problems += [f"{key}: sha256 of {f}" for f, h in sha.items() if not re.fullmatch(r"[0-9a-f]{64}", str(h))]
        texts += [(f"{key}.role", e.get("role")), (f"{key}.query_prefix", e.get("query_prefix", ""))]
    for where, text in texts:
        field = where.split(".")[-1]
        if not isinstance(text, str) or len(text) > FREE_TEXT_LIMITS[field]:
            problems.append(f"{where}: must be a string of at most {FREE_TEXT_LIMITS[field]} characters")
            continue
        if not re.fullmatch(r"[ -~]*", text):
            problems.append(f"{where}: printable ASCII only")
        if re.search(_TOKENISH, text):
            problems.append(f"{where}: contains a key-shaped run")
    return problems


def test_manifest_free_text_is_bounded():
    assert manifest_schema_problems(models.load_manifest()) == []


@pytest.mark.parametrize(
    "plant",
    [
        lambda m: m.__setitem__("_comment", m["_comment"] + " hf_AbCdEfGhIjKlMnOpQrStUvWxYz012345"),
        lambda m: m["models"]["nli"].__setitem__("role", "ghp_0123456789abcdefghijABCDEFGHIJ0123"),
        lambda m: m["models"]["embedder"].__setitem__("query_prefix", "x" * 500),
        lambda m: m["models"]["nli"].__setitem__("license", "sk-proj-0123456789abcdef"),
        lambda m: m["models"]["nli"].__setitem__("labels", ["contradiction", "AKIAIOSFODNN7EXAMPLE"]),
        lambda m: m["models"]["nli"]["files"].append("AKIAIOSFODNN7EXAMPLE/key"),
        # Token-shaped values with no "/" are caught by the token check itself.
        lambda m: (m["models"]["nli"]["files"].append("hf_AbCdEfGhIjKlMnOpQrStUvWxYz.json"),
                   m["models"]["nli"]["sha256"].__setitem__("hf_AbCdEfGhIjKlMnOpQrStUvWxYz.json", "0" * 64)),
        lambda m: m["models"]["nli"].__setitem__("repo_id", "cross-encoder/ghp_0123456789abcdefghijABCDEFGHIJ"),
        lambda m: m["models"]["nli"].__setitem__("repo_id", "AKIAIOSFODNN7EXAMPLE1/nli"),
        lambda m: m["models"]["nli"].__setitem__("role", "caf\u00e9 \u200b"),
        lambda m: m["models"]["nli"].__setitem__("max_tokens", "512"),
        lambda m: m.__setitem__("version", "hf_secret"),
        lambda m: m["models"].__setitem__("hf_AbCdEfGhIjKlMnOpQrStUvWxYz", {}),
    ],
)
def test_manifest_schema_catches_a_planted_secret(plant):
    import copy

    m = copy.deepcopy(models.load_manifest())
    plant(m)
    assert manifest_schema_problems(m), "a planted value passed the schema"
