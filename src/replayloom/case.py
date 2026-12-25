"""Regression case format, loading and validation."""

from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

from .agents import ADAPTERS, resolve_command_spec
from .util import (
    DEFAULT_EXCLUDES,
    SCHEMA_VERSION,
    ReplayLoomError,
    read_json,
    safe_relpath,
)

CHECK_TYPES = {
    "file_exists",
    "file_absent",
    "file_contains",
    "file_not_contains",
    "file_matches",
    "file_sha256",
    "file_equals",
    "json_equals",
    "command",
}


def resolve_case_path(path: str | Path) -> Path:
    p = Path(path).expanduser().resolve()
    if p.is_dir():
        p = p / "case.json"
    return p


def load_case(path: str | Path) -> tuple[dict[str, Any], Path]:
    """Load case.json and resolve prompt_file content into task.prompt.

    Returns (case_dict, case_dir). Paths inside the returned dict are still
    relative to case_dir; sandbox materialization resolves them.
    """
    case_file = resolve_case_path(path)
    case = read_json(case_file)
    if not isinstance(case, dict):
        raise ReplayLoomError(f"case must be a JSON object: {case_file}")
    case = copy.deepcopy(case)
    case_dir = case_file.parent

    errors = validate_case_shape(case)
    if errors:
        raise ReplayLoomError("invalid case:\n- " + "\n- ".join(errors))

    task = case.setdefault("task", {})
    if "prompt" not in task:
        prompt_rel = task.get("prompt_file")
        if not prompt_rel:
            raise ReplayLoomError("case.task requires prompt or prompt_file")
        prompt_path = safe_relpath(case_dir, prompt_rel)
        if not prompt_path.is_file():
            raise ReplayLoomError(f"prompt_file not found: {prompt_path}")
        task["prompt"] = prompt_path.read_text(encoding="utf-8")

    ws = case.setdefault("workspace", {})
    kind = ws.get("kind", "files")
    if kind == "files":
        ws_dir_rel = ws.get("dir", "workspace")
        ws_dir = safe_relpath(case_dir, ws_dir_rel)
        if not ws_dir.is_dir():
            raise ReplayLoomError(f"case workspace directory not found: {ws_dir}")
        ws["_resolved_dir"] = str(ws_dir)
    elif kind == "git":
        repo_rel = ws.get("repo")
        if not repo_rel:
            raise ReplayLoomError("git workspace requires 'repo'")
        repo = Path(repo_rel).expanduser()
        if not repo.is_absolute():
            repo = (case_dir / repo).resolve()
        if not repo.exists():
            raise ReplayLoomError(f"git workspace repo not found: {repo}")
        ws["_resolved_repo"] = str(repo)

    agent = case.setdefault("agent", {})
    if "command" not in agent:
        name = agent.get("name")
        if name in ADAPTERS:
            agent["command"] = list(ADAPTERS[name]["command"])
        else:
            raise ReplayLoomError(
                "case.agent requires command (or a name matching a built-in adapter: "
                + ", ".join(sorted(ADAPTERS))
                + ")"
            )
    agent["command"] = resolve_command_spec(agent["command"])

    return case, case_dir


def validate_case_shape(case: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    if not isinstance(case, dict):
        return ["case must be a JSON object"]
    schema = case.get("schema", SCHEMA_VERSION)
    if schema != SCHEMA_VERSION:
        errors.append(f"unsupported schema version: {schema}")
    if not isinstance(case.get("id"), str) or not case["id"].strip():
        errors.append("id must be a non-empty string")

    task = case.get("task")
    if not isinstance(task, dict):
        errors.append("task must be an object")
    else:
        has_prompt = isinstance(task.get("prompt"), str) and task["prompt"].strip()
        has_prompt_file = isinstance(task.get("prompt_file"), str) and task["prompt_file"].strip()
        if not has_prompt and not has_prompt_file:
            errors.append("task requires prompt or prompt_file")
        timeout = task.get("timeout_sec", 600)
        if not isinstance(timeout, (int, float)) or timeout <= 0:
            errors.append("task.timeout_sec must be a positive number")
        setup = task.get("setup", [])
        if not isinstance(setup, list) or not all(isinstance(x, str) for x in setup):
            errors.append("task.setup must be a list of strings")

    ws = case.get("workspace", {"kind": "files"})
    if not isinstance(ws, dict):
        errors.append("workspace must be an object")
    else:
        kind = ws.get("kind", "files")
        if kind not in {"files", "git"}:
            errors.append("workspace.kind must be 'files' or 'git'")
        if kind == "files":
            if not isinstance(ws.get("dir", "workspace"), str):
                errors.append("workspace.dir must be a string")
        else:
            if not isinstance(ws.get("repo"), str) or not ws["repo"]:
                errors.append("workspace.repo is required for git workspace")
            if not isinstance(ws.get("base", "HEAD"), str):
                errors.append("workspace.base must be a string")
        excludes = ws.get("exclude", [])
        if not isinstance(excludes, list) or not all(isinstance(x, str) for x in excludes):
            errors.append("workspace.exclude must be a list of strings")

    agent = case.get("agent")
    if not isinstance(agent, dict):
        errors.append("agent must be an object")
    else:
        name = agent.get("name")
        if name is not None and not isinstance(name, str):
            errors.append("agent.name must be a string")
        cmd = agent.get("command")
        if cmd is not None:
            try:
                resolved = resolve_command_spec(cmd)
                if not resolved:
                    errors.append("agent.command must not be empty")
            except ReplayLoomError as exc:
                errors.append(f"agent.command: {exc}")
        elif name not in ADAPTERS:
            errors.append("agent.command is required unless agent.name is a built-in adapter")
        env = agent.get("env", {})
        if not isinstance(env, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in env.items()
        ):
            errors.append("agent.env must be a string-to-string object")
        inherit = agent.get("inherit_env", [])
        if not isinstance(inherit, list) or not all(isinstance(x, str) for x in inherit):
            errors.append("agent.inherit_env must be a list of strings")
        mode = agent.get("env_mode", "clean")
        if mode not in {"clean", "inherit"}:
            errors.append("agent.env_mode must be 'clean' or 'inherit'")

    checks = case.get("checks")
    if not isinstance(checks, list):
        errors.append("checks must be a list")
    else:
        if not checks:
            errors.append("checks must contain at least one deterministic check")
        for i, check in enumerate(checks):
            errors.extend(_validate_check(check, i))

    return errors


def _validate_check(check: Any, index: int) -> list[str]:
    where = f"checks[{index}]"
    if not isinstance(check, dict):
        return [f"{where} must be an object"]
    ctype = check.get("type")
    if ctype not in CHECK_TYPES:
        return [f"{where}.type must be one of: {', '.join(sorted(CHECK_TYPES))}"]
    errors: list[str] = []
    if ctype in {"file_exists", "file_absent", "file_contains", "file_not_contains",
                 "file_matches", "file_sha256", "file_equals"}:
        if not isinstance(check.get("path"), str) or not check["path"]:
            errors.append(f"{where}.path is required")
    if ctype in {"file_contains", "file_not_contains"}:
        if not isinstance(check.get("text"), str):
            errors.append(f"{where}.text is required")
    if ctype == "file_matches":
        if not isinstance(check.get("pattern"), str):
            errors.append(f"{where}.pattern is required")
        else:
            import re

            try:
                re.compile(check["pattern"])
            except re.error as exc:
                errors.append(f"{where}.pattern invalid regex: {exc}")
    if ctype == "file_sha256":
        if not isinstance(check.get("sha256"), str) or len(check["sha256"]) != 64:
            errors.append(f"{where}.sha256 must be a 64-char hex string")
    if ctype == "file_equals":
        if not isinstance(check.get("content"), str):
            errors.append(f"{where}.content must be a string")
    if ctype == "json_equals":
        if not isinstance(check.get("path"), str) or not check["path"]:
            errors.append(f"{where}.path is required")
        if not isinstance(check.get("pointer"), str):
            errors.append(f"{where}.pointer is required")
        if "equals" not in check:
            errors.append(f"{where}.equals is required")
    if ctype == "command":
        try:
            cmd = resolve_command_spec(check.get("command"))
        except ReplayLoomError as exc:
            errors.append(f"{where}.command: {exc}")
            cmd = None
        if cmd is not None and not cmd:
            errors.append(f"{where}.command must not be empty")
        expect = check.get("expect_exit", 0)
        if not isinstance(expect, int):
            errors.append(f"{where}.expect_exit must be an integer")
        timeout = check.get("timeout_sec", 120)
        if not isinstance(timeout, (int, float)) or timeout <= 0:
            errors.append(f"{where}.timeout_sec must be a positive number")
    if "required" in check and not isinstance(check["required"], bool):
        errors.append(f"{where}.required must be a boolean")
    if "name" in check and not isinstance(check["name"], str):
        errors.append(f"{where}.name must be a string")
    return errors


def case_excludes(case: dict[str, Any]) -> list[str]:
    ws = case.get("workspace", {})
    excludes = set(DEFAULT_EXCLUDES)
    excludes.update(ws.get("exclude", []) or [])
    return sorted(excludes)
