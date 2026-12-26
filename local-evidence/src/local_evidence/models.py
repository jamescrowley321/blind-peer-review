"""The pinned model manifest, where weights live, and the one networked step.

`setup` is the only function here that may reach the network. It downloads
the files the manifest lists, at the commit SHA the manifest pins, checks each
recorded sha256, and only then writes a completion marker. Everything else
reads from disk and refuses to run without that marker.
"""

import hashlib
import json
import os
import re
from pathlib import Path

MARKER = ".local-evidence-complete.json"
SETUP_HINT = "cd local-evidence && uv run --frozen local-evidence setup"
_SHA = re.compile(r"^[0-9a-f]{40}$")
_PICKLE = (".bin", ".pt", ".pth", ".pkl", ".pickle", ".ckpt", ".h5", ".msgpack", ".joblib")


class ModelsMissing(RuntimeError):
    """Weights are absent or incomplete. Exit code 3; the fix is `setup`."""


class ModelsCorrupt(ModelsMissing):
    """A pinned file no longer matches its sha256. Exit code 3; re-run `setup`."""


class SetupError(RuntimeError):
    pass


def load_manifest(path=None):
    path = Path(__file__).with_name("data") / "models.json" if path is None else Path(path)
    return json.loads(path.read_text(encoding="utf-8"))


def models_home(env=None):
    env = os.environ if env is None else env
    if env.get("LOCAL_EVIDENCE_HOME"):
        return Path(env["LOCAL_EVIDENCE_HOME"]).expanduser()
    cache = env.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(cache) / "blind-peer-review" / "local-evidence"


def model_dir(home, entry):
    return Path(home) / "models" / entry["repo_id"].replace("/", "--") / entry["revision"]


def _missing(home, entry):
    d = model_dir(home, entry)
    gone = [f for f in entry["files"] if not (d / f).is_file()]
    try:
        marker = json.loads((d / MARKER).read_text(encoding="utf-8"))
        if marker.get("revision") != entry["revision"]:
            gone.append(MARKER)
    except (OSError, ValueError):
        gone.append(MARKER)
    return gone


def _verify(home, entry):
    d = model_dir(home, entry)
    return [f for f in entry["files"] if _sha256(d / f) != entry["sha256"].get(f)]


def require(home, manifest, keys, verify=True):
    """Return {key: directory} for `keys`, or raise ModelsMissing naming the fix.

    With `verify` (the default, used by every load) each file is re-hashed, so
    a file swapped after `setup`, e.g. in a shared LOCAL_EVIDENCE_HOME, is
    refused instead of silently skewing scores.
    """
    problems, dirs = [], {}
    for key in keys:
        entry = manifest["models"][key]
        gone = _missing(home, entry)
        if gone:
            shown = ", ".join(gone[:3]) + (f" +{len(gone) - 3} more" if len(gone) > 3 else "")
            problems.append(f"{entry['repo_id']}@{entry['revision'][:12]} (missing {shown})")
        dirs[key] = model_dir(home, entry)
    if problems:
        raise ModelsMissing(
            f"local evidence models are not installed under {home}: {'; '.join(problems)}. "
            f"Run `{SETUP_HINT}` once (it is the only step that uses the network)."
        )
    if verify:
        changed = [f"{manifest['models'][k]['repo_id']}: {', '.join(bad)}" for k in keys if (bad := _verify(home, manifest["models"][k]))]
        if changed:
            raise ModelsCorrupt(
                f"local evidence model files no longer match their pinned sha256 ({'; '.join(changed)}). "
                f"Refusing to load them. Re-run `{SETUP_HINT}`."
            )
    return dirs


def status(home, manifest):
    return {
        key: {
            "repo_id": e["repo_id"],
            "revision": e["revision"],
            "license": e["license"],
            "installed": not _missing(home, e),
        }
        for key, e in manifest["models"].items()
    }


def _check_manifest(manifest):
    for key, e in manifest["models"].items():
        if not _SHA.match(e.get("revision", "")):
            raise SetupError(f"{key}: revision must be a full 40-character commit SHA, got {e.get('revision')!r}")
        bad = [f for f in e["files"] if f.lower().endswith(_PICKLE) or "*" in f]
        if bad:
            raise SetupError(f"{key}: refusing pickle-format or wildcard files {bad}; safetensors only")
        if not any(f.endswith(".safetensors") for f in e["files"]):
            raise SetupError(f"{key}: no .safetensors weights listed")
        unhashed = [f for f in e["files"] if f not in e.get("sha256", {})]
        if unhashed:
            raise SetupError(f"{key}: no sha256 recorded for {unhashed}; every file must be hashed")


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def setup(home, manifest, download=None):
    _check_manifest(manifest)
    if download is None:
        os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
        from huggingface_hub import snapshot_download as download
    report = []
    for key, e in manifest["models"].items():
        d = model_dir(home, e)
        (d / MARKER).unlink(missing_ok=True)
        download(repo_id=e["repo_id"], revision=e["revision"], allow_patterns=list(e["files"]), local_dir=str(d))
        absent = [f for f in e["files"] if not (d / f).is_file()]
        if absent:
            raise SetupError(f"{key}: download did not produce {absent}")
        for f, want in e["sha256"].items():
            got = _sha256(d / f)
            if got != want:
                (d / f).unlink(missing_ok=True)
                raise SetupError(f"{key}: sha256 of {f} is {got}, manifest pins {want}; removed it")
        (d / MARKER).write_text(json.dumps({"repo_id": e["repo_id"], "revision": e["revision"]}), encoding="utf-8")
        report.append({"key": key, "repo_id": e["repo_id"], "revision": e["revision"], "path": str(d)})
    return {"home": str(home), "models": report}
