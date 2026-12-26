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
import shutil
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


# snapshot_download(local_dir=...) keeps its own bookkeeping here. transformers
# never reads it, so it is the one thing allowed besides the manifest's files.
_HF_BOOKKEEPING = ".cache/huggingface"


def _readable(path):
    try:
        with open(path, "rb"):
            return True
    except OSError:
        return False


def _missing(home, entry):
    """Listed files that are absent or unreadable, plus the marker if it is not valid."""
    d = model_dir(home, entry)
    gone = [f for f in entry["files"] if not _readable(d / f)]
    try:
        marker = json.loads((d / MARKER).read_text(encoding="utf-8"))
        if not isinstance(marker, dict) or marker.get("revision") != entry["revision"]:
            gone.append(MARKER)
    except (OSError, ValueError):
        gone.append(MARKER)
    return gone


def _allowed(rel, entry):
    return rel in entry["files"] or rel == MARKER or rel in (".cache", _HF_BOOKKEEPING) or rel.startswith(_HF_BOOKKEEPING + "/")


def _unlisted(home, entry):
    """Every file, directory or symlink in the model directory the manifest does not list.

    transformers picks up more than the weights (an index file, a generation
    config, extra tokenizer files), so anything unexpected is refused rather
    than ignored. Symlinked directories are reported, never followed.
    """
    d = model_dir(home, entry)
    extra = []

    def fail(err):  # a directory that can be entered but not listed must not pass as empty
        raise err

    for root, dirs, files in os.walk(d, followlinks=False, onerror=fail):
        base = Path(root).relative_to(d)
        for name in sorted(dirs) + sorted(files):
            rel = (base / name).as_posix()
            if not _allowed(rel, entry) or (name in dirs and (Path(root) / name).is_symlink()):
                extra.append(rel)
        # Do not descend into directories already reported.
        dirs[:] = [n for n in dirs if (base / n).as_posix() not in extra]
    return sorted(extra)


def _symlinked(home, entry):
    """The first path component under `home` leading to the model directory that is a symlink, or None.

    `home` itself may be a symlink (the user chose it). Below it, a symlink
    would let whoever can write a shared home point setup's cleanup, or a
    load, at a directory of their choosing.
    """
    p = Path(home)
    for part in model_dir(home, entry).relative_to(home).parts:
        p = p / part
        if p.is_symlink():
            return p
    return None


def _verify(home, entry):
    """(unreadable, changed): listed files that cannot be read, or whose sha256 differs."""
    d = model_dir(home, entry)
    unreadable, changed = [], []
    for f in entry["files"]:
        try:
            if _sha256(d / f) != entry["sha256"].get(f):
                changed.append(f)
        except OSError:
            unreadable.append(f)
    return unreadable, changed


def _shown(names):
    return ", ".join(names[:3]) + (f" +{len(names) - 3} more" if len(names) > 3 else "")


def require(home, manifest, keys, verify=True):
    """Return {key: directory} for `keys`, or raise ModelsMissing naming the fix.

    Absent or unreadable files, or a bad marker, raise ModelsMissing. With
    `verify` (the default, used by every load) every file is re-hashed and the
    directory is checked for files the manifest does not list, so a file
    swapped or added after `setup`, e.g. in a shared LOCAL_EVIDENCE_HOME, is
    refused (ModelsCorrupt) instead of silently skewing scores.
    """
    problems, dirs = [], {}
    for key in keys:
        entry = manifest["models"][key]
        link = _symlinked(home, entry)
        if link:
            raise ModelsCorrupt(f"refusing to load {entry['repo_id']}: {link} is a symlink. Remove it, then run `{SETUP_HINT}`.")
        gone = _missing(home, entry)
        if gone:
            problems.append(f"{entry['repo_id']}@{entry['revision'][:12]} (missing or unreadable {_shown(gone)})")
        dirs[key] = model_dir(home, entry)
    if problems:
        raise ModelsMissing(
            f"local evidence models are not installed under {home}: {'; '.join(problems)}. "
            f"Run `{SETUP_HINT}` once (it is the only step that uses the network)."
        )
    if not verify:
        return dirs
    unreadable, changed, extra = [], [], []
    for k in keys:
        entry = manifest["models"][k]
        bad_read, bad_hash = _verify(home, entry)
        if bad_read:
            unreadable.append(f"{entry['repo_id']}: {_shown(bad_read)}")
        if bad_hash:
            changed.append(f"{entry['repo_id']}: {', '.join(bad_hash)}")
        try:
            stray = _unlisted(home, entry)
        except OSError as e:
            unreadable.append(f"{entry['repo_id']}: directory ({e.strerror or e})")
            continue
        if stray:
            extra.append(f"{entry['repo_id']}: {_shown(stray)}")
    if unreadable:
        raise ModelsMissing(
            f"local evidence model files are unreadable ({'; '.join(unreadable)}). "
            f"Fix their permissions or re-run `{SETUP_HINT}`."
        )
    if changed or extra:
        parts = []
        if changed:
            parts.append(f"no longer match their pinned sha256 ({'; '.join(changed)})")
        if extra:
            parts.append(f"files not in the manifest ({'; '.join(extra)})")
        raise ModelsCorrupt(
            f"local evidence model directories hold {' and '.join(parts)}. "
            f"Refusing to load them. Re-run `{SETUP_HINT}`, which removes unlisted files."
        )
    return dirs


def _installed(home, entry):
    """Cheap presence check for `status`: every file readable, a valid marker, nothing unlisted.

    It does not re-hash (that is the load's job), so a file whose content
    changed, or that turns unreadable mid-read, still shows as installed here
    and is refused at load.
    """
    if _symlinked(home, entry) or _missing(home, entry):
        return False
    try:
        return not _unlisted(home, entry)
    except OSError:
        return False


def status(home, manifest):
    return {
        key: {
            "repo_id": e["repo_id"],
            "revision": e["revision"],
            "license": e["license"],
            "installed": _installed(home, e),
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


def _remove_unlisted(home, entry):
    """Delete what `_unlisted` reports. Symlinks are unlinked, never followed."""
    d = model_dir(home, entry)
    try:
        for rel in _unlisted(home, entry):
            p = d / rel
            if p.is_symlink() or not p.is_dir():
                p.unlink(missing_ok=True)
            else:
                shutil.rmtree(p)
    except OSError as e:
        raise SetupError(f"could not remove files the manifest does not list from {d}: {e}") from e


def setup(home, manifest, download=None):
    _check_manifest(manifest)
    if download is None:
        os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
        from huggingface_hub import snapshot_download as download
    report = []
    for key, e in manifest["models"].items():
        d = model_dir(home, e)
        link = _symlinked(home, e)
        if link:
            raise SetupError(f"{key}: {link} is a symlink; refusing to download into or clean up through it. Remove it and re-run setup.")
        (d / MARKER).unlink(missing_ok=True)
        download(repo_id=e["repo_id"], revision=e["revision"], allow_patterns=list(e["files"]), local_dir=str(d))
        _remove_unlisted(home, e)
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
