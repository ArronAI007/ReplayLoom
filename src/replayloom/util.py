"""Small stdlib-only helpers shared by capture, replay, verification and gate."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

SCHEMA_VERSION = 1

# Directories that are never part of the reproducible task state by default.
DEFAULT_EXCLUDES = frozenset(
    {
        ".git",
        ".replayloom",
        "node_modules",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".venv",
        "venv",
        ".DS_Store",
    }
)

SECRET_KEY_RE = re.compile(
    r"(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CREDENTIAL|AUTH)",
    re.IGNORECASE,
)

MAX_VALUE_LEN = 500


class ReplayLoomError(Exception):
    """Expected, user-facing error."""


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def sha256_text(text: str) -> str:
    return sha256_bytes(text.encode("utf-8"))


def is_excluded(rel: Path, excludes: Iterable[str]) -> bool:
    """True if any path component matches an exclude entry."""
    parts = rel.parts
    for ex in excludes:
        if not ex:
            continue
        ex_path = Path(ex)
        if len(ex_path.parts) == 1:
            if ex_path.parts[0] in parts:
                return True
        elif rel.as_posix() == ex_path.as_posix() or rel.as_posix().startswith(
            ex_path.as_posix() + "/"
        ):
            return True
    return False


def iter_files(root: Path, excludes: Iterable[str] = DEFAULT_EXCLUDES) -> Iterable[Path]:
    """Yield relative file paths (including symlinks) under root, sorted."""
    root = root.resolve()
    found: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        rel_dir = Path(dirpath).resolve().relative_to(root)
        keep_dirs = []
        for d in dirnames:
            rel = rel_dir / d
            if not is_excluded(rel, excludes):
                keep_dirs.append(d)
        dirnames[:] = sorted(keep_dirs)
        for name in filenames:
            rel = rel_dir / name
            if is_excluded(rel, excludes):
                continue
            found.append(rel)
        # Symlinked directories appear in dirnames but os.walk does not follow them.
        # Snapshot them as symlink entries, then remove from traversal.
        link_dirs = [d for d in dirnames if (Path(dirpath) / d).is_symlink()]
        for d in link_dirs:
            rel = rel_dir / d
            if not is_excluded(rel, excludes) and rel not in found:
                found.append(rel)
        if link_dirs:
            dirnames[:] = [d for d in dirnames if d not in link_dirs]
    for rel in sorted(set(found), key=lambda p: p.as_posix()):
        yield rel


def snapshot_manifest(root: Path, excludes: Iterable[str] = DEFAULT_EXCLUDES) -> dict[str, str]:
    """Map relative POSIX path -> deterministic content hash."""
    root = root.resolve()
    manifest: dict[str, str] = {}
    for rel in iter_files(root, excludes):
        full = root / rel
        if full.is_symlink():
            manifest[rel.as_posix()] = "symlink:" + sha256_text(os.readlink(full))
        elif full.is_file():
            manifest[rel.as_posix()] = sha256_file(full)
    return manifest


def copy_tree_filtered(
    src: Path, dst: Path, excludes: Iterable[str] = DEFAULT_EXCLUDES
) -> None:
    """Copy src into dst, skipping excluded paths. Keeps symlinks as symlinks."""
    src = src.resolve()
    dst.mkdir(parents=True, exist_ok=True)
    for rel in iter_files(src, excludes):
        source = src / rel
        target = dst / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_symlink():
            link_target = os.readlink(source)
            if target.exists() or target.is_symlink():
                target.unlink()
            os.symlink(link_target, target)
        elif source.is_file():
            shutil.copy2(source, target)


def diff_manifests(
    base: dict[str, str], candidate: dict[str, str]
) -> dict[str, list[str]]:
    """Paths added/removed/changed when going from base manifest to candidate."""
    base_keys = set(base)
    cand_keys = set(candidate)
    return {
        "added": sorted(cand_keys - base_keys),
        "removed": sorted(base_keys - cand_keys),
        "changed": sorted(k for k in base_keys & cand_keys if base[k] != candidate[k]),
    }


def read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ReplayLoomError(f"file not found: {path}") from exc
    except json.JSONDecodeError as exc:
        raise ReplayLoomError(f"invalid JSON in {path}: {exc}") from exc


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def redact_env(env: dict[str, str]) -> dict[str, str]:
    """Environment snapshot safe to persist: secrets are masked, long values truncated."""
    out: dict[str, str] = {}
    for key in sorted(env):
        value = env[key]
        if SECRET_KEY_RE.search(key):
            out[key] = "<redacted>"
        elif len(value) > MAX_VALUE_LEN:
            out[key] = value[:MAX_VALUE_LEN] + f"...<truncated {len(value)} chars>"
        else:
            out[key] = value
    return out


def safe_relpath(root: Path, rel: str) -> Path:
    """Resolve rel inside root, rejecting absolute paths and traversal."""
    if not isinstance(rel, str) or not rel:
        raise ReplayLoomError("path must be a non-empty string")
    rel_path = Path(rel)
    if rel_path.is_absolute():
        raise ReplayLoomError(f"path must be relative: {rel}")
    resolved = (root / rel_path).resolve()
    root_resolved = root.resolve()
    if resolved != root_resolved and root_resolved not in resolved.parents:
        raise ReplayLoomError(f"path escapes workspace: {rel}")
    return resolved


def slugify(text: str, max_len: int = 48) -> str:
    slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", text.strip()).strip("-._").lower()
    return slug[:max_len] or "case"


def truncate(text: str, limit: int = 2000) -> str:
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n...<truncated {len(text) - limit} chars>"


def decode_output(data: bytes) -> str:
    return data.decode("utf-8", errors="replace")
