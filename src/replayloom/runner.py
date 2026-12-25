"""Replay a regression case in a clean environment and verify final state."""

from __future__ import annotations

import os
import shutil
import signal
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any

from .agents import ADAPTERS, render_command, resolve_command_spec
from .case import case_excludes, load_case
from .sandbox import MaterializedSandbox, SandboxError, materialize_case
from .util import (
    SCHEMA_VERSION,
    ReplayLoomError,
    copy_tree_filtered,
    decode_output,
    now_iso,
    snapshot_manifest,
    truncate,
    write_json,
)
from .verify import run_checks

DEFAULT_RUNS_DIR = ".replayloom/runs"


def run_process(
    command: list[str],
    *,
    cwd: Path,
    env: dict[str, str],
    timeout: float,
) -> dict[str, Any]:
    """Run a command in its own process group so timeouts kill the whole tree."""
    start = time.monotonic()
    timed_out = False
    try:
        proc = subprocess.Popen(
            command,
            cwd=str(cwd),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
    except OSError as exc:
        return {
            "exit_code": None,
            "stdout": b"",
            "stderr": str(exc).encode(),
            "timed_out": False,
            "duration_ms": int((time.monotonic() - start) * 1000),
            "spawn_error": str(exc),
        }
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
        exit_code = proc.returncode
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            proc.kill()
        try:
            stdout, stderr = proc.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            stdout, stderr = b"", b""
        exit_code = proc.returncode if proc.returncode is not None else -9
    return {
        "exit_code": exit_code,
        "stdout": stdout or b"",
        "stderr": stderr or b"",
        "timed_out": timed_out,
        "duration_ms": int((time.monotonic() - start) * 1000),
    }


def replay_case(
    case_path: str | Path,
    *,
    runs_dir: str | Path = DEFAULT_RUNS_DIR,
    agent_spec: str | list[str] | None = None,
    label: str | None = None,
    timeout: float | None = None,
    extra_env: dict[str, str] | None = None,
    extra_inherit: list[str] | tuple[str, ...] = (),
    keep_sandbox: bool = False,
    write_report: bool = True,
) -> dict[str, Any]:
    case, case_dir = load_case(case_path)
    case_id = case["id"]
    runs_root = Path(runs_dir).expanduser().resolve()
    runs_root.mkdir(parents=True, exist_ok=True)

    if agent_spec is not None:
        command_template = resolve_command_spec(agent_spec)
        assert command_template is not None
        spec_text = agent_spec if isinstance(agent_spec, str) else " ".join(agent_spec)
        agent_name = spec_text.strip() if spec_text.strip() in ADAPTERS else "custom"
    else:
        command_template = list(case["agent"]["command"])
        agent_name = case["agent"].get("name") or "custom"

    agent_label = label or agent_name
    run_name = f"{time.strftime('%Y%m%d-%H%M%S')}-{case_id}-{agent_label}-{uuid.uuid4().hex[:6]}"
    run_dir = runs_root / run_name
    run_dir.mkdir(parents=True, exist_ok=True)

    effective_timeout = float(
        timeout if timeout is not None else case.get("task", {}).get("timeout_sec", 600)
    )
    report: dict[str, Any] = {
        "schema": SCHEMA_VERSION,
        "case_id": case_id,
        "title": case.get("title") or case_id,
        "label": agent_label,
        "agent": agent_name,
        "command_template": command_template,
        "status": "error",
        "exit_code": None,
        "timed_out": False,
        "duration_ms": 0,
        "started_at": now_iso(),
        "timeout_sec": effective_timeout,
        "checks": [],
        "checks_passed": False,
        "required_failed": [],
        "final_state": {"file_count": 0, "manifest": {}},
        "artifacts": {
            "run_dir": str(run_dir),
            "stdout": str(run_dir / "stdout.log"),
            "stderr": str(run_dir / "stderr.log"),
            "trajectory": str(run_dir / "trajectory.jsonl"),
            "final_workspace": str(run_dir / "final_workspace"),
            "report": str(run_dir / "report.json"),
        },
        "env": {},
        "error": None,
    }

    sandbox: MaterializedSandbox | None = None
    try:
        sandbox = materialize_case(
            case,
            case_dir,
            runs_root / ".work",
            extra_env=extra_env,
            extra_inherit=extra_inherit,
        )
        # Structured agent events (Pi SDK runner) land next to logs, outside the workspace.
        sandbox.env["REPLAYLOOM_TRAJECTORY"] = str(run_dir / "trajectory.jsonl")
        report["env"] = {"mode": sandbox.env_mode, "keys": sorted(sandbox.env)}
        command = render_command(
            command_template,
            prompt=case["task"]["prompt"],
            prompt_file=str(sandbox.prompt_file),
            sandbox_root=str(sandbox.root),
        )
        proc = run_process(command, cwd=sandbox.workspace, env=sandbox.env, timeout=effective_timeout)
        (run_dir / "stdout.log").write_bytes(proc["stdout"])
        (run_dir / "stderr.log").write_bytes(proc["stderr"])
        report["exit_code"] = proc["exit_code"]
        report["timed_out"] = proc["timed_out"]
        report["duration_ms"] = proc["duration_ms"]
        if proc.get("spawn_error"):
            report["error"] = f"failed to start agent command: {proc['spawn_error']}"

        excludes = case_excludes(case)
        manifest = snapshot_manifest(sandbox.workspace, excludes)
        report["final_state"] = {"file_count": len(manifest), "manifest": manifest}
        copy_tree_filtered(sandbox.workspace, run_dir / "final_workspace", excludes)

        checks = run_checks(
            case["checks"],
            sandbox.workspace,
            sandbox.env,
            default_timeout=min(effective_timeout, 300),
        )
        report["checks"] = checks
        failed_required = [
            c["name"] for c in checks if c.get("required", True) and not c["passed"]
        ]
        report["required_failed"] = failed_required
        report["checks_passed"] = len(failed_required) == 0

        if proc.get("spawn_error"):
            report["status"] = "error"
        elif proc["timed_out"]:
            report["status"] = "fail"
            report["error"] = f"agent timed out after {effective_timeout}s"
        elif proc["exit_code"] != 0:
            report["status"] = "fail"
            report["error"] = f"agent exited with code {proc['exit_code']}"
        elif failed_required:
            report["status"] = "fail"
        else:
            report["status"] = "pass"
    except SandboxError as exc:
        report["status"] = "error"
        report["error"] = str(exc)
        # Ensure log placeholders exist for consumers.
        for name in ("stdout.log", "stderr.log"):
            (run_dir / name).touch()
    except ReplayLoomError as exc:
        report["status"] = "error"
        report["error"] = str(exc)
        for name in ("stdout.log", "stderr.log"):
            (run_dir / name).touch()
    except Exception as exc:  # pragma: no cover - defensive
        report["status"] = "error"
        report["error"] = f"unexpected error: {exc}"
        for name in ("stdout.log", "stderr.log"):
            (run_dir / name).touch()
    finally:
        if sandbox is not None:
            if keep_sandbox:
                report["artifacts"]["sandbox"] = str(sandbox.root)
            else:
                shutil.rmtree(sandbox.root, ignore_errors=True)
            # Remove empty .work dir if possible.
            try:
                (runs_root / ".work").rmdir()
            except OSError:
                pass

    if write_report:
        write_json(run_dir / "report.json", report)
    return report


def summarize_run(report: dict[str, Any]) -> dict[str, Any]:
    """Compact run view for comparison/gate reports."""
    return {
        "status": report.get("status"),
        "exit_code": report.get("exit_code"),
        "timed_out": report.get("timed_out"),
        "duration_ms": report.get("duration_ms"),
        "agent": report.get("agent"),
        "checks_total": len(report.get("checks", [])),
        "checks_failed": [
            c.get("name") for c in report.get("checks", []) if not c.get("passed")
        ],
        "required_failed": report.get("required_failed", []),
        "final_state": report.get("final_state", {}),
        "artifacts": report.get("artifacts", {}),
        "error": report.get("error"),
    }


def run_summary_line(report: dict[str, Any]) -> str:
    status = report.get("status", "?")
    failed = [c["name"] for c in report.get("checks", []) if not c.get("passed")]
    line = f"{report.get('case_id')} [{report.get('label')}] -> {status}"
    if failed:
        line += f" (failed checks: {', '.join(failed[:5])})"
    if report.get("error"):
        line += f" | {truncate(str(report['error']), 200)}"
    return line


def tail_file(path: str | Path, limit: int = 1000) -> str:
    p = Path(path)
    if not p.is_file():
        return ""
    return truncate(decode_output(p.read_bytes()[-limit:]), limit)
