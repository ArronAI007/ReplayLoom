"""Clean-environment materialization for replay."""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .case import case_excludes
from .util import ReplayLoomError, copy_tree_filtered, decode_output, truncate

# Always inherited in clean mode so agents can locate binaries and user config.
DEFAULT_INHERIT_ENV = (
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "TZ",
    "TERM",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SHELL",
    "USER",
    "LOGNAME",
)

# Provider / agent credentials and config locations passed through in clean mode,
# so a clean workspace does not break model access. Values are never persisted.
AUTH_ENV_KEYS = (
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_ORG_ID",
    "OPENAI_PROJECT_ID",
    "GOOGLE_API_KEY",
    "GEMINI_API_KEY",
    "GEMINI_BASE_URL",
    "OPENROUTER_API_KEY",
    "XAI_API_KEY",
    "DEEPSEEK_API_KEY",
    "MISTRAL_API_KEY",
    "GROQ_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "AZURE_OPENAI_ENDPOINT",
    "AZURE_OPENAI_API_VERSION",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "OPENCODE_CONFIG",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "PI_CODING_AGENT_DIR",
)
AUTH_ENV_PREFIXES = ("ANTHROPIC_", "OPENAI_", "CLAUDE_", "CODEX_", "OPENCODE_", "PI_")


class SandboxError(ReplayLoomError):
    pass


@dataclass
class MaterializedSandbox:
    root: Path
    workspace: Path
    prompt_file: Path
    env: dict[str, str]
    env_mode: str


def build_env(
    agent: dict[str, Any] | None = None,
    *,
    extra_env: dict[str, str] | None = None,
    extra_inherit: list[str] | tuple[str, ...] = (),
    include_auth: bool = True,
) -> tuple[dict[str, str], str]:
    """Return (env, mode). clean mode only keeps an explicit allowlist."""
    agent = agent or {}
    mode = agent.get("env_mode", "clean")
    if mode == "inherit":
        env = dict(os.environ)
    else:
        inherit = set(DEFAULT_INHERIT_ENV)
        inherit.update(agent.get("inherit_env", []) or [])
        inherit.update(extra_inherit)
        if include_auth and agent.get("inherit_auth", True):
            inherit.update(AUTH_ENV_KEYS)
            for key in os.environ:
                if key.startswith(AUTH_ENV_PREFIXES):
                    inherit.add(key)
        env = {k: os.environ[k] for k in inherit if k in os.environ}
    env.update({str(k): str(v) for k, v in (agent.get("env") or {}).items()})
    env.update({str(k): str(v) for k, v in (extra_env or {}).items()})
    env.setdefault("TERM", "dumb")
    env["REPLAYLOOM"] = "1"
    return env, mode


def materialize_case(
    case: dict[str, Any],
    case_dir: Path,
    work_parent: Path,
    *,
    extra_env: dict[str, str] | None = None,
    extra_inherit: list[str] | tuple[str, ...] = (),
) -> MaterializedSandbox:
    """Create an isolated temp dir with a pristine workspace and prompt file."""
    work_parent.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(prefix="sandbox-", dir=str(work_parent)))
    workspace = root / "workspace"
    try:
        ws = case.get("workspace", {"kind": "files"})
        kind = ws.get("kind", "files")
        excludes = case_excludes(case)
        if kind == "files":
            src = Path(ws["_resolved_dir"]) if "_resolved_dir" in ws else safe_dir(case_dir, ws.get("dir", "workspace"))
            if not src.is_dir():
                raise SandboxError(f"workspace source not found: {src}")
            copy_tree_filtered(src, workspace, excludes)
        elif kind == "git":
            repo = Path(ws["_resolved_repo"]) if "_resolved_repo" in ws else Path(ws["repo"])
            base = ws.get("base", "HEAD")
            workspace.mkdir(parents=True, exist_ok=True)
            clone = subprocess.run(
                ["git", "clone", "--quiet", "--no-hardlinks", str(repo), str(workspace)],
                capture_output=True,
                text=True,
            )
            if clone.returncode != 0:
                raise SandboxError(f"git clone failed: {truncate(clone.stderr.strip())}")
            checkout = subprocess.run(
                ["git", "-C", str(workspace), "checkout", "--quiet", "--detach", base],
                capture_output=True,
                text=True,
            )
            if checkout.returncode != 0:
                raise SandboxError(f"git checkout {base} failed: {truncate(checkout.stderr.strip())}")
            # Deterministic git identity so agent commits do not fail.
            _git_config(workspace)
        else:
            raise SandboxError(f"unsupported workspace kind: {kind}")

        env, mode = build_env(
            case.get("agent", {}), extra_env=extra_env, extra_inherit=extra_inherit
        )
        env["REPLAYLOOM_SANDBOX"] = str(root)
        env["REPLAYLOOM_WORKSPACE"] = str(workspace)

        prompt = case["task"]["prompt"]
        prompt_file = root / "prompt.md"
        prompt_file.write_text(prompt, encoding="utf-8")

        setup_errors = _run_setup(case, workspace, env)
        if setup_errors:
            raise SandboxError(setup_errors)

        return MaterializedSandbox(
            root=root,
            workspace=workspace,
            prompt_file=prompt_file,
            env=env,
            env_mode=mode,
        )
    except Exception:
        shutil.rmtree(root, ignore_errors=True)
        raise


def safe_dir(base: Path, rel: str) -> Path:
    p = Path(rel)
    if p.is_absolute():
        return p
    return (base / p).resolve()


def _git_config(workspace: Path) -> None:
    for key, value in (
        ("user.email", "replayloom@local"),
        ("user.name", "ReplayLoom"),
    ):
        subprocess.run(
            ["git", "-C", str(workspace), "config", key, value],
            capture_output=True,
            text=True,
        )


def _run_setup(case: dict[str, Any], workspace: Path, env: dict[str, str]) -> str:
    setup = case.get("task", {}).get("setup", []) or []
    for i, command in enumerate(setup):
        timeout = float(case.get("task", {}).get("timeout_sec", 600))
        try:
            proc = subprocess.run(
                command,
                shell=True,
                cwd=str(workspace),
                env=env,
                capture_output=True,
                timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            return f"setup[{i}] timed out after {timeout}s: {command}"
        if proc.returncode != 0:
            return (
                f"setup[{i}] failed with exit {proc.returncode}: {command}\n"
                f"{truncate(decode_output(proc.stderr or proc.stdout).strip())}"
            )
    return ""
