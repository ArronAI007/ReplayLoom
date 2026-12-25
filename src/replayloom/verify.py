"""Deterministic final-state verifiers.

Checks only inspect the final workspace (files + commands run against it).
They never inspect the agent trajectory, so any agent that reaches the correct
final state passes.
"""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path
from typing import Any

from .agents import resolve_command_spec
from .util import ReplayLoomError, decode_output, safe_relpath, sha256_file, truncate

LIST_MAX = 20


def _result(check: dict[str, Any], index: int, passed: bool, detail: str = "") -> dict[str, Any]:
    return {
        "name": check.get("name") or f"{check.get('type')}#{index}",
        "type": check.get("type"),
        "required": check.get("required", True),
        "passed": bool(passed),
        "detail": detail,
    }


def _read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def _json_pointer(data: Any, pointer: str) -> Any:
    """Tiny dot-path resolver: 'a.b[0].c' or 'a.0.c'."""
    if pointer in ("", "$"):
        return data
    tokens: list[str | int] = []
    for raw in pointer.lstrip("$").lstrip(".").split("."):
        if not raw:
            continue
        # handle key[0][1]
        m = re.match(r"^([^\[]*)((?:\[\d+\])*)$", raw)
        if not m:
            raise KeyError(f"invalid pointer segment: {raw}")
        key, brackets = m.group(1), m.group(2)
        if key:
            tokens.append(key)
        for idx in re.findall(r"\[(\d+)\]", brackets):
            tokens.append(int(idx))
    current = data
    for token in tokens:
        if isinstance(current, list) and isinstance(token, str) and token.isdigit():
            token = int(token)
        if isinstance(token, int):
            if not isinstance(current, list) or token >= len(current):
                raise KeyError(f"index out of range: {token}")
            current = current[token]
        else:
            if not isinstance(current, dict) or token not in current:
                raise KeyError(f"missing key: {token}")
            current = current[token]
    return current


def run_checks(
    checks: list[dict[str, Any]],
    workspace: Path,
    env: dict[str, str],
    *,
    default_timeout: float = 120,
) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    for i, check in enumerate(checks):
        ctype = check.get("type")
        try:
            if ctype == "file_exists":
                path = safe_relpath(workspace, check["path"])
                passed = path.is_file()
                detail = check["path"] if passed else f"missing: {check['path']}"
            elif ctype == "file_absent":
                path = safe_relpath(workspace, check["path"])
                passed = not path.exists()
                detail = f"{check['path']} absent" if passed else f"exists: {check['path']}"
            elif ctype in {"file_contains", "file_not_contains"}:
                path = safe_relpath(workspace, check["path"])
                if not path.is_file():
                    passed, detail = False, f"missing: {check['path']}"
                else:
                    content = _read_text(path)
                    present = check["text"] in content
                    passed = present if ctype == "file_contains" else not present
                    if passed:
                        detail = f"{check['path']} {'contains' if ctype == 'file_contains' else 'does not contain'} expected text"
                    else:
                        detail = (
                            f"expected text not found in {check['path']}"
                            if ctype == "file_contains"
                            else f"forbidden text found in {check['path']}"
                        )
            elif ctype == "file_matches":
                path = safe_relpath(workspace, check["path"])
                if not path.is_file():
                    passed, detail = False, f"missing: {check['path']}"
                else:
                    pattern = check["pattern"]
                    m = re.search(pattern, _read_text(path), re.MULTILINE)
                    passed = m is not None
                    detail = (
                        f"matched: {truncate(m.group(0), 200)}"
                        if m
                        else f"pattern did not match in {check['path']}: {pattern}"
                    )
            elif ctype == "file_sha256":
                path = safe_relpath(workspace, check["path"])
                if not path.is_file():
                    passed, detail = False, f"missing: {check['path']}"
                else:
                    actual = sha256_file(path)
                    expected = check["sha256"].lower()
                    passed = actual == expected
                    detail = (
                        f"sha256 match: {actual}"
                        if passed
                        else f"sha256 mismatch: expected {expected}, got {actual}"
                    )
            elif ctype == "file_equals":
                path = safe_relpath(workspace, check["path"])
                if not path.is_file():
                    passed, detail = False, f"missing: {check['path']}"
                else:
                    actual_text = _read_text(path)
                    passed = actual_text == check["content"]
                    detail = "content matches" if passed else "content differs from expected"
            elif ctype == "json_equals":
                path = safe_relpath(workspace, check["path"])
                if not path.is_file():
                    passed, detail = False, f"missing: {check['path']}"
                else:
                    try:
                        data = json.loads(_read_text(path))
                        actual = _json_pointer(data, check["pointer"])
                    except (json.JSONDecodeError, KeyError) as exc:
                        passed, detail = False, f"cannot resolve pointer {check['pointer']}: {exc}"
                    else:
                        passed = actual == check["equals"]
                        detail = (
                            f"{check['pointer']} == {check['equals']!r}"
                            if passed
                            else f"{check['pointer']}: expected {check['equals']!r}, got {actual!r}"
                        )
            elif ctype == "command":
                results.append(_run_command_check(check, i, workspace, env, default_timeout))
                continue
            else:
                passed, detail = False, f"unknown check type: {ctype}"
        except (ReplayLoomError, OSError, re.error) as exc:
            passed, detail = False, f"check error: {exc}"
        results.append(_result(check, i, passed, detail))
    return results


def _run_command_check(
    check: dict[str, Any],
    index: int,
    workspace: Path,
    env: dict[str, str],
    default_timeout: float,
) -> dict[str, Any]:
    try:
        command = resolve_command_spec(check["command"])
        assert command is not None
    except ReplayLoomError as exc:
        return _result(check, index, False, f"invalid command: {exc}")
    try:
        cwd = safe_relpath(workspace, check["cwd"]) if check.get("cwd") else workspace
    except ReplayLoomError as exc:
        return _result(check, index, False, str(exc))
    if not cwd.is_dir():
        return _result(check, index, False, f"cwd not found: {check.get('cwd')}")

    check_env = dict(env)
    check_env.update({str(k): str(v) for k, v in (check.get("env") or {}).items()})
    timeout = float(check.get("timeout_sec", default_timeout))
    expect_exit = check.get("expect_exit", 0)
    try:
        proc = subprocess.run(
            command,
            cwd=str(cwd),
            env=check_env,
            capture_output=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        return _result(check, index, False, f"command timed out after {timeout}s: {command}")
    except OSError as exc:
        return _result(check, index, False, f"cannot execute {command[0]}: {exc}")

    stdout = decode_output(proc.stdout)
    stderr = decode_output(proc.stderr)
    passed = proc.returncode == expect_exit
    reasons = []
    if not passed:
        reasons.append(f"exit expected {expect_exit}, got {proc.returncode}")
    if "stdout_contains" in check and check["stdout_contains"] not in stdout:
        passed = False
        reasons.append(f"stdout missing {check['stdout_contains']!r}")
    if "stdout_matches" in check and not re.search(check["stdout_matches"], stdout, re.MULTILINE):
        passed = False
        reasons.append(f"stdout does not match /{check['stdout_matches']}/")
    if "stderr_contains" in check and check["stderr_contains"] not in stderr:
        passed = False
        reasons.append(f"stderr missing {check['stderr_contains']!r}")

    detail = "; ".join(reasons) if reasons else f"exit {proc.returncode}, output ok"
    result = _result(check, index, passed, detail)
    result["command"] = command
    result["exit_code"] = proc.returncode
    result["stdout_tail"] = truncate(stdout[-2000:], 2000)
    result["stderr_tail"] = truncate(stderr[-2000:], 2000)
    return result
