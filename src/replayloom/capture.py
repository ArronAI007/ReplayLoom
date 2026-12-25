"""Capture a real failure into a bundle, then convert it into a regression case."""

from __future__ import annotations

import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from .agents import ADAPTERS, ensure_prompt_placeholder, render_command, resolve_command_spec
from .util import (
    DEFAULT_EXCLUDES,
    SCHEMA_VERSION,
    ReplayLoomError,
    copy_tree_filtered,
    diff_manifests,
    now_iso,
    read_json,
    redact_env,
    slugify,
    snapshot_manifest,
    truncate,
    write_json,
)
from .runner import run_process


def _git_info(workspace: Path) -> dict[str, Any]:
    def git(*args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["git", "-C", str(workspace), *args],
            capture_output=True,
            text=True,
        )

    inside = git("rev-parse", "--is-inside-work-tree")
    if inside.returncode != 0 or inside.stdout.strip() != "true":
        return {"is_repo": False}
    root = git("rev-parse", "--show-toplevel").stdout.strip()
    head = git("rev-parse", "HEAD").stdout.strip()
    branch = git("rev-parse", "--abbrev-ref", "HEAD").stdout.strip()
    remote_proc = git("remote", "get-url", "origin")
    remote = remote_proc.stdout.strip() if remote_proc.returncode == 0 else ""
    status = git("status", "--porcelain").stdout
    return {
        "is_repo": True,
        "root": root,
        "head": head,
        "branch": branch,
        "remote": redact_url(remote),
        "dirty": bool(status.strip()),
    }


def redact_url(url: str) -> str:
    if not url:
        return ""
    if "://" in url:
        parts = urlsplit(url)
        if parts.username or parts.password:
            host = parts.hostname or ""
            if parts.port:
                host += f":{parts.port}"
            return urlunsplit((parts.scheme, f"<redacted>@{host}", parts.path, parts.query, parts.fragment))
    return url


def record_failure(
    *,
    agent: str,
    task: str,
    workspace: str | Path,
    out_dir: str | Path,
    command: list[str] | str | None = None,
    env: dict[str, str] | None = None,
    timeout: float = 1800,
    force: bool = False,
) -> dict[str, Any]:
    """Run an agent command in a real workspace and capture the failed episode.

    The bundle contains the prompt, initial workspace snapshot, final workspace
    snapshot, logs, git metadata and a redacted environment snapshot. It never
    stores raw secret values.
    """
    ws = Path(workspace).expanduser().resolve()
    if not ws.is_dir():
        raise ReplayLoomError(f"workspace is not a directory: {ws}")
    out = Path(out_dir).expanduser().resolve()
    if out.exists():
        if any(out.iterdir()):
            if not force:
                raise ReplayLoomError(f"output bundle directory is not empty: {out} (use --force)")
            shutil.rmtree(out)
        else:
            out.rmdir()
    out.mkdir(parents=True, exist_ok=True)

    if not task.strip():
        raise ReplayLoomError("task prompt must not be empty")

    if command:
        template = ensure_prompt_placeholder(command)
    else:
        if agent not in ADAPTERS:
            raise ReplayLoomError(
                f"unknown agent '{agent}'; pass --command or use one of: "
                + ", ".join(sorted(ADAPTERS))
            )
        template = list(ADAPTERS[agent]["command"])

    excludes = set(DEFAULT_EXCLUDES)
    # If the bundle lives inside the workspace, never capture the bundle itself.
    if ws == out or ws in out.parents:
        excludes.add(out.relative_to(ws).as_posix())
    initial_dir = out / "initial"
    initial_manifest = snapshot_manifest(ws, excludes)
    copy_tree_filtered(ws, initial_dir, excludes)

    prompt_file = out / "prompt.md"
    prompt_file.write_text(task, encoding="utf-8")
    git_info = _git_info(ws)

    run_env = dict(os.environ)
    run_env.update({str(k): str(v) for k, v in (env or {}).items()})
    trajectory_file = out / "trajectory.jsonl"
    run_env["REPLAYLOOM_TRAJECTORY"] = str(trajectory_file)
    rendered = render_command(
        template,
        prompt=task,
        prompt_file=str(prompt_file),
        sandbox_root=str(ws),
    )
    proc = run_process(rendered, cwd=ws, env=run_env, timeout=float(timeout))

    logs_dir = out / "logs"
    logs_dir.mkdir(parents=True, exist_ok=True)
    (logs_dir / "stdout.log").write_bytes(proc["stdout"])
    (logs_dir / "stderr.log").write_bytes(proc["stderr"])

    final_dir = out / "final"
    final_manifest = snapshot_manifest(ws, excludes)
    copy_tree_filtered(ws, final_dir, excludes)
    changed = diff_manifests(initial_manifest, final_manifest)

    environment = {
        "schema": SCHEMA_VERSION,
        "captured_at": now_iso(),
        "platform": {
            "system": platform.system(),
            "release": platform.release(),
            "machine": platform.machine(),
            "python": sys.version.split()[0],
        },
        "git": git_info,
        "agent": agent,
        "command_template": template,
        "env": redact_env(run_env),
        "note": "Secret-looking environment values are redacted. Logs and prompt are stored verbatim.",
    }
    write_json(out / "environment.json", environment)

    created = now_iso()
    manifest: dict[str, Any] = {
        "schema": SCHEMA_VERSION,
        "id": slugify(f"{agent}-{created}"),
        "created_at": created,
        "agent": agent,
        "prompt_file": "prompt.md",
        "command_template": template,
        "exit_code": proc["exit_code"],
        "timed_out": proc["timed_out"],
        "duration_ms": proc["duration_ms"],
        "git": git_info,
        "files": {
            "initial_manifest": initial_manifest,
            "final_manifest": final_manifest,
            "changed": changed,
        },
        "dirs": {"initial": "initial", "final": "final", "logs": "logs"},
        "environment_file": "environment.json",
        "logs": {"stdout": "logs/stdout.log", "stderr": "logs/stderr.log"},
        "trajectory_file": "trajectory.jsonl" if trajectory_file.is_file() else None,
    }
    write_json(out / "manifest.json", manifest)
    return manifest


def case_new_from_bundle(
    bundle_path: str | Path,
    out_dir: str | Path,
    *,
    case_id: str | None = None,
    title: str | None = None,
    verify_commands: list[str] | tuple[str, ...] = (),
    expect_files: list[str] | tuple[str, ...] = (),
    expect_contains: list[str] | tuple[str, ...] = (),
    expect_sha256: list[str] | tuple[str, ...] = (),
    agent_name: str | None = None,
    agent_command: list[str] | str | None = None,
    timeout: float = 600,
    force: bool = False,
) -> Path:
    """Convert a captured bundle into a self-contained regression case directory."""
    bundle = Path(bundle_path).expanduser().resolve()
    manifest = read_json(bundle / "manifest.json")
    if not isinstance(manifest, dict):
        raise ReplayLoomError(f"invalid bundle manifest: {bundle / 'manifest.json'}")
    prompt_src = bundle / manifest.get("prompt_file", "prompt.md")
    if not prompt_src.is_file():
        raise ReplayLoomError(f"bundle prompt not found: {prompt_src}")

    out = Path(out_dir).expanduser().resolve()
    case_file = out / "case.json"
    if case_file.exists() and not force:
        raise ReplayLoomError(f"case already exists: {case_file} (use --force)")
    if out.exists() and force:
        shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)

    shutil.copy2(prompt_src, out / "prompt.md")
    initial_dir = bundle / manifest.get("dirs", {}).get("initial", "initial")
    workspace_dir = out / "workspace"
    if initial_dir.is_dir():
        copy_tree_filtered(initial_dir, workspace_dir, DEFAULT_EXCLUDES)
    else:
        workspace_dir.mkdir(parents=True, exist_ok=True)

    agent = agent_name or manifest.get("agent") or "custom"
    if agent_command:
        template = ensure_prompt_placeholder(agent_command)
    elif manifest.get("command_template"):
        template = ensure_prompt_placeholder(manifest["command_template"])
    elif agent in ADAPTERS:
        template = list(ADAPTERS[agent]["command"])
    else:
        raise ReplayLoomError(
            "bundle has no command_template; pass --agent-command or --agent-name"
        )

    checks: list[dict[str, Any]] = []
    for raw in verify_commands:
        command = resolve_command_spec(raw)
        checks.append(
            {"name": "verify-command", "type": "command", "command": command, "expect_exit": 0}
        )
    for path in expect_files:
        checks.append({"name": f"exists:{path}", "type": "file_exists", "path": path})
    for spec in expect_contains:
        if "=" not in spec:
            raise ReplayLoomError(f"--expect-contains expects PATH=TEXT, got: {spec}")
        path, text = spec.split("=", 1)
        checks.append(
            {"name": f"contains:{path}", "type": "file_contains", "path": path, "text": text}
        )
    for spec in expect_sha256:
        if "=" not in spec:
            raise ReplayLoomError(f"--expect-sha256 expects PATH=HASH, got: {spec}")
        path, digest = spec.split("=", 1)
        checks.append(
            {
                "name": f"sha256:{path}",
                "type": "file_sha256",
                "path": path,
                "sha256": digest.strip().lower(),
            }
        )

    if not checks:
        # Draft checks: the artifacts that changed in the failed run must at least
        # exist in a fixed final state. Humans should strengthen these.
        changed = manifest.get("files", {}).get("changed", {})
        draft_paths = sorted(set(changed.get("added", [])) | set(changed.get("changed", [])))
        for path in draft_paths:
            checks.append({"name": f"exists:{path}", "type": "file_exists", "path": path})
        if not checks:
            raise ReplayLoomError(
                "no checks could be derived from the bundle; pass --verify-command, "
                "--expect-file, --expect-contains or --expect-sha256"
            )

    task_prompt = prompt_src.read_text(encoding="utf-8")
    case = {
        "schema": SCHEMA_VERSION,
        "id": case_id or slugify(f"{agent}-{manifest.get('id', 'failure')}"),
        "title": title or f"Regression: {truncate(task_prompt.strip().splitlines()[0] if task_prompt.strip() else 'agent task', 80)}",
        "source": {
            "captured_at": manifest.get("created_at"),
            "failure_exit_code": manifest.get("exit_code"),
            "failure_timed_out": manifest.get("timed_out"),
        },
        "task": {"prompt_file": "prompt.md", "timeout_sec": timeout, "setup": []},
        "workspace": {"kind": "files", "dir": "workspace"},
        "agent": {"name": agent, "command": template, "env_mode": "clean"},
        "checks": checks,
    }
    write_json(case_file, case)
    return case_file
