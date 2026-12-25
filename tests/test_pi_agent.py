import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
RUNNER = ROOT / "src" / "replayloom" / "agent" / "pi_runner.mjs"
NODE = shutil.which("node")

FAKE_SDK = """
export class SessionManager {
  static inMemory() { return { inMemory: true }; }
}

export class ModelRuntime {
  static async create() {
    return {
      getAllModels(provider) {
        const models = [
          { provider: "mock", id: "mock-model", name: "Mock Model" },
          { provider: "mock", id: "mock-pro", name: "Mock Pro" },
          { provider: "other", id: "other-model", name: "Other Model" },
        ];
        return provider ? models.filter((m) => m.provider === provider) : models;
      },
    };
  }
}

export async function createAgentSession(options) {
  const listeners = [];
  let finalText = "";
  const session = {
    sessionId: "fake-session-id",
    model: options.model || { provider: "mock", id: "mock-model" },
    messages: [],
    subscribe(fn) { listeners.push(fn); return () => {}; },
    async prompt(text) {
      if (process.env.FAKE_THROW) throw new Error(process.env.FAKE_THROW);
      const stopReason = process.env.FAKE_STOP || "stop";
      finalText = "done: " + text + " | model=" + session.model.provider + "/" + session.model.id;
      const msg = {
        role: "assistant",
        content: [{ type: "text", text: finalText }],
        stopReason,
        ...(process.env.FAKE_ERROR ? { errorMessage: process.env.FAKE_ERROR } : {}),
      };
      for (const fn of listeners) fn({ type: "agent_start" });
      for (const fn of listeners) {
        fn({
          type: "message_update",
          message: { role: "assistant", content: [msg.content[0]] },
          usage: { input: 1, output: 2 },
          assistantMessageEvent: {
            type: "text_delta",
            contentIndex: 0,
            delta: finalText,
            partial: { role: "assistant", content: [msg.content[0]] },
          },
        });
      }
      session.messages.push(msg);
      for (const fn of listeners) fn({ type: "message_end", message: msg });
      for (const fn of listeners) fn({ type: "agent_settled", aborted: stopReason === "aborted" });
    },
    getLastAssistantText() { return finalText; },
    dispose() {},
  };
  return { session, modelFallbackMessage: "fallback-note" };
}
"""


def run_runner(tmp_path, args, extra_env=None):
    fake = tmp_path / "fake-pi-sdk.mjs"
    fake.write_text(FAKE_SDK, encoding="utf-8")
    env = dict(os.environ)
    env["PI_CODING_AGENT_MODULE"] = str(fake)
    env.update(extra_env or {})
    return subprocess.run(
        [NODE, str(RUNNER), *args],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )


@pytest.mark.skipif(NODE is None, reason="node is not installed")
def test_runner_help_does_not_load_sdk(tmp_path):
    proc = subprocess.run(
        [NODE, str(RUNNER), "--help"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0
    assert "Usage: replayloom-pi-agent" in proc.stdout
    assert "--prompt-file" in proc.stdout


@pytest.mark.skipif(NODE is None, reason="node is not installed")
def test_runner_runs_fake_sdk_session_and_writes_events(tmp_path):
    prompt = tmp_path / "prompt.md"
    prompt.write_text("fix the bug", encoding="utf-8")
    events = tmp_path / "run" / "trajectory.jsonl"
    proc = run_runner(
        tmp_path,
        [
            "--prompt-file",
            str(prompt),
            "--events",
            str(events),
            "--model",
            "mock-model",
            "--thinking",
            "high",
            "--tools",
            "read,bash",
        ],
    )
    assert proc.returncode == 0, proc.stderr
    assert "done: fix the bug | model=mock/mock-model" in proc.stdout
    lines = [json.loads(line) for line in events.read_text(encoding="utf-8").splitlines()]
    assert lines[0]["type"] == "session"
    assert lines[0]["id"] == "fake-session-id"
    assert lines[0]["cwd"] == str(tmp_path)
    types = [line["type"] for line in lines]
    assert types == [
        "session",
        "agent_start",
        "message_update",
        "message_end",
        "agent_settled",
    ]
    update = lines[2]
    assert "message" not in update
    assert "partial" not in update["assistantMessageEvent"]
    assert update["assistantMessageEvent"]["delta"].startswith("done: fix the bug")
    assert lines[3]["message"]["content"][0]["text"].startswith("done: fix the bug")


@pytest.mark.skipif(NODE is None, reason="node is not installed")
def test_runner_uses_trajectory_env_and_resolves_provider_prefix(tmp_path):
    prompt = tmp_path / "prompt.md"
    prompt.write_text("task", encoding="utf-8")
    events = tmp_path / "env-trajectory.jsonl"
    proc = run_runner(
        tmp_path,
        ["--prompt-file", str(prompt), "--model", "mock/mock-pro"],
        extra_env={"REPLAYLOOM_TRAJECTORY": str(events)},
    )
    assert proc.returncode == 0, proc.stderr
    assert "model=mock/mock-pro" in proc.stdout
    assert events.is_file()
    assert json.loads(events.read_text(encoding="utf-8").splitlines()[0])["type"] == "session"


@pytest.mark.skipif(NODE is None, reason="node is not installed")
def test_runner_reports_assistant_error_and_missing_model(tmp_path):
    prompt = tmp_path / "prompt.md"
    prompt.write_text("task", encoding="utf-8")
    events = tmp_path / "trajectory.jsonl"
    failed = run_runner(
        tmp_path,
        ["--prompt-file", str(prompt), "--events", str(events), "--model", "mock-model"],
        extra_env={"FAKE_STOP": "error", "FAKE_ERROR": "provider exploded"},
    )
    assert failed.returncode == 1
    assert "stopReason=error" in failed.stderr
    assert "provider exploded" in failed.stderr
    assert events.is_file()

    aborted = run_runner(
        tmp_path,
        ["--prompt-file", str(prompt), "--model", "mock-model"],
        extra_env={"FAKE_STOP": "aborted"},
    )
    assert aborted.returncode == 1
    assert "stopReason=aborted" in aborted.stderr

    no_model = run_runner(tmp_path, ["--prompt-file", str(prompt), "--model", "does-not-exist"])
    assert no_model.returncode == 1
    assert "no model matches" in no_model.stderr

    ambiguous = run_runner(tmp_path, ["--prompt-file", str(prompt), "--model", "mock"])
    assert ambiguous.returncode == 1
    assert "ambiguous" in ambiguous.stderr

    missing_prompt = run_runner(tmp_path, ["--model", "mock-model"])
    assert missing_prompt.returncode == 1
    assert "missing prompt" in missing_prompt.stderr


def test_pi_bridge_launches_node_runner(tmp_path):
    fake_node = tmp_path / "fake-node"
    fake_node.write_text("#!/bin/sh\nfor arg in \"$@\"; do printf '%s\\n' \"$arg\"; done\n", encoding="utf-8")
    fake_node.chmod(0o755)
    fake_runner = tmp_path / "pi_runner.mjs"
    fake_runner.write_text("", encoding="utf-8")
    env = dict(os.environ)
    env["PYTHONPATH"] = str(ROOT / "src")
    env["REPLAYLOOM_NODE"] = str(fake_node)
    env["REPLAYLOOM_PI_RUNNER"] = str(fake_runner)
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "replayloom.pi_bridge",
            "--prompt-file",
            "prompt.md",
            "--model",
            "mock/mock-model",
        ],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    lines = proc.stdout.splitlines()
    assert lines == [
        str(fake_runner),
        "--prompt-file",
        "prompt.md",
        "--model",
        "mock/mock-model",
    ]


def test_pi_bridge_reports_missing_node_and_runner(tmp_path):
    env = dict(os.environ)
    env["PYTHONPATH"] = str(ROOT / "src")
    env["REPLAYLOOM_NODE"] = "definitely-not-a-real-node-binary-replayloom"
    env["REPLAYLOOM_PI_RUNNER"] = str(RUNNER)
    proc = subprocess.run(
        [sys.executable, "-m", "replayloom.pi_bridge", "--help"],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 127
    assert "Node.js not found" in proc.stderr

    env["REPLAYLOOM_PI_RUNNER"] = str(tmp_path / "missing-runner.mjs")
    proc2 = subprocess.run(
        [sys.executable, "-m", "replayloom.pi_bridge", "--help"],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc2.returncode == 2
    assert "runner script not found" in proc2.stderr


@pytest.mark.skipif(NODE is None, reason="node is not installed")
def test_runner_script_is_packaged_with_python_package():
    assert RUNNER.is_file()
    # The real SDK dependency is declared for Node consumers.
    pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    assert "@earendil-works/pi-coding-agent" in pkg["dependencies"]
