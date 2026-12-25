"""Agent adapters and command-spec resolution.

Adapters are intentionally thin: every CLI agent has a non-interactive headless
invocation, and every invocation is fully overridable from a case file or CLI.
"""

from __future__ import annotations

import json
import shlex
from typing import Any, Iterable

from .util import ReplayLoomError

# Step 1 of the pipeline: "replay Pi / Codex / Claude / OpenCode".
# These are defaults and can be overridden per case or per gate invocation.
ADAPTERS: dict[str, dict[str, Any]] = {
    "pi": {
        "command": ["replayloom-pi-agent", "--prompt-file", "{prompt_file}"],
        "notes": "Pi coding agent via @earendil-works/pi-coding-agent SDK (in-memory session).",
    },
    "codex": {
        "command": ["codex", "exec", "--full-auto", "{prompt}"],
        "notes": "OpenAI Codex CLI non-interactive exec.",
    },
    "claude": {
        "command": ["claude", "-p", "{prompt}", "--dangerously-skip-permissions"],
        "notes": "Claude Code print mode with non-interactive permissions.",
    },
    "opencode": {
        "command": ["opencode", "run", "{prompt}"],
        "notes": "OpenCode headless run.",
    },
}

PROMPT_PLACEHOLDER = "{prompt}"
PROMPT_FILE_PLACEHOLDER = "{prompt_file}"
SANDBOX_PLACEHOLDER = "{sandbox}"


def list_adapters() -> dict[str, dict[str, Any]]:
    return {name: {"command": list(info["command"]), "notes": info["notes"]} for name, info in ADAPTERS.items()}


def resolve_command_spec(spec: str | Iterable[str] | None) -> list[str] | None:
    """Resolve an agent spec into a command template.

    Accepts: an adapter name ("pi", "claude", ...), a JSON array string
    ('["pi", "-p", "{prompt}"]'), a shell-like string, or an argv list.
    """
    if spec is None:
        return None
    if isinstance(spec, str):
        stripped = spec.strip()
        if not stripped:
            raise ReplayLoomError("agent command spec is empty")
        if stripped in ADAPTERS:
            return list(ADAPTERS[stripped]["command"])
        if stripped.startswith("["):
            try:
                parsed = json.loads(stripped)
            except json.JSONDecodeError as exc:
                raise ReplayLoomError(f"invalid JSON command spec: {exc}") from exc
            if not isinstance(parsed, list) or not all(isinstance(x, str) for x in parsed):
                raise ReplayLoomError("JSON command spec must be a list of strings")
            if not parsed:
                raise ReplayLoomError("command spec must not be empty")
            return parsed
        try:
            parts = shlex.split(stripped)
        except ValueError as exc:
            raise ReplayLoomError(f"invalid command spec: {exc}") from exc
        if not parts:
            raise ReplayLoomError("command spec must not be empty")
        return parts
    parts = [str(item) for item in spec]
    if not parts:
        raise ReplayLoomError("command spec must not be empty")
    return parts


def ensure_prompt_placeholder(command: list[str] | str) -> list[str]:
    """Return a command template that always has a prompt placeholder.

    Commands without {prompt}/{prompt_file} get {prompt} appended as the last arg.
    """
    template = resolve_command_spec(command)
    assert template is not None
    if any(PROMPT_PLACEHOLDER in part or PROMPT_FILE_PLACEHOLDER in part for part in template):
        return template
    return [*template, PROMPT_PLACEHOLDER]


def render_command(
    template: Iterable[str],
    *,
    prompt: str,
    prompt_file: str,
    sandbox_root: str,
) -> list[str]:
    rendered: list[str] = []
    for part in template:
        rendered.append(
            part.replace(PROMPT_PLACEHOLDER, prompt)
            .replace(PROMPT_FILE_PLACEHOLDER, prompt_file)
            .replace(SANDBOX_PLACEHOLDER, sandbox_root)
        )
    return rendered
