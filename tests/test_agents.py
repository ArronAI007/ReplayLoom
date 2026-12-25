import pytest

from replayloom.agents import (
    ADAPTERS,
    ensure_prompt_placeholder,
    render_command,
    resolve_command_spec,
)
from replayloom.util import ReplayLoomError


def test_builtin_adapters_cover_expected_agents():
    assert {"pi", "codex", "claude", "opencode"} <= set(ADAPTERS)
    assert render_command(
        ADAPTERS["claude"]["command"], prompt="fix it", prompt_file="/p", sandbox_root="/s"
    ) == ["claude", "-p", "fix it", "--dangerously-skip-permissions"]


def test_resolve_command_spec_forms():
    assert resolve_command_spec("pi") == [
        "replayloom-pi-agent",
        "--prompt-file",
        "{prompt_file}",
    ]
    assert resolve_command_spec('["a", "b c", "{prompt}"]') == ["a", "b c", "{prompt}"]
    assert resolve_command_spec('a "b c" {prompt}') == ["a", "b c", "{prompt}"]
    assert resolve_command_spec(["x", "{prompt}"]) == ["x", "{prompt}"]
    with pytest.raises(ReplayLoomError):
        resolve_command_spec("")
    with pytest.raises(ReplayLoomError):
        resolve_command_spec("[]")


def test_ensure_prompt_placeholder_appends_only_when_missing():
    assert ensure_prompt_placeholder(["agent", "--run"]) == ["agent", "--run", "{prompt}"]
    assert ensure_prompt_placeholder(["agent", "{prompt_file}"]) == ["agent", "{prompt_file}"]


def test_render_command_placeholders():
    rendered = render_command(
        ["agent", "--prompt={prompt}", "--file", "{prompt_file}", "--root", "{sandbox}"],
        prompt="do X",
        prompt_file="/tmp/prompt.md",
        sandbox_root="/tmp/sandbox",
    )
    assert rendered == [
        "agent",
        "--prompt=do X",
        "--file",
        "/tmp/prompt.md",
        "--root",
        "/tmp/sandbox",
    ]
