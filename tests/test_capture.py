import json
import subprocess
from pathlib import Path

import pytest

from replayloom.capture import case_new_from_bundle, record_failure
from replayloom.case import load_case
from replayloom.runner import replay_case
from replayloom.util import ReplayLoomError, read_json, snapshot_manifest


def make_workspace(tmp_path: Path) -> Path:
    ws = tmp_path / "workspace"
    ws.mkdir()
    (ws / "README.md").write_text("original\n", encoding="utf-8")
    subprocess.run(["git", "init", "-q"], cwd=ws, check=True)
    subprocess.run(["git", "add", "."], cwd=ws, check=True)
    subprocess.run(
        ["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
        cwd=ws,
        check=True,
    )
    return ws


FAIL_CMD = [
    "python3",
    "-c",
    "import pathlib,sys; pathlib.Path('out.txt').write_text('bad'); print('failing run'); print('err', file=sys.stderr); sys.exit(1)",
    "{prompt}",
]


def test_record_captures_bundle_and_redacts_secrets(tmp_path):
    ws = make_workspace(tmp_path)
    bundle = tmp_path / "bundle"
    manifest = record_failure(
        agent="mock",
        task="Fix the output file",
        workspace=ws,
        out_dir=bundle,
        command=FAIL_CMD,
        env={"SECRET_TOKEN": "super-secret-value", "MY_FLAG": "1"},
    )
    assert manifest["exit_code"] == 1
    assert manifest["timed_out"] is False
    assert manifest["git"]["is_repo"] is True
    assert manifest["files"]["changed"]["added"] == ["out.txt"]

    assert (bundle / "prompt.md").read_text(encoding="utf-8") == "Fix the output file"
    assert (bundle / "initial" / "README.md").read_text(encoding="utf-8") == "original\n"
    assert not (bundle / "initial" / "out.txt").exists()
    assert (bundle / "final" / "out.txt").read_text(encoding="utf-8") == "bad"
    assert "failing run" in (bundle / "logs" / "stdout.log").read_text(encoding="utf-8")
    assert "err" in (bundle / "logs" / "stderr.log").read_text(encoding="utf-8")

    env = read_json(bundle / "environment.json")
    assert env["env"]["SECRET_TOKEN"] == "<redacted>"
    assert env["env"]["MY_FLAG"] == "1"
    raw = (bundle / "environment.json").read_text(encoding="utf-8")
    assert "super-secret-value" not in raw
    assert manifest["command_template"] == FAIL_CMD

    # Capture again without --force refuses to overwrite.
    with pytest.raises(ReplayLoomError):
        record_failure(
            agent="mock",
            task="x",
            workspace=ws,
            out_dir=bundle,
            command=FAIL_CMD,
        )


def test_record_uses_pi_adapter_default_command(tmp_path, monkeypatch):
    ws = make_workspace(tmp_path)
    # Simulate the installed console script that launches the Pi SDK runner.
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    fake_agent = bin_dir / "replayloom-pi-agent"
    fake_agent.write_text(
        "#!/bin/sh\nprintf '%s\\n' \"$@\" > args.txt\nprintf 'done'\n", encoding="utf-8"
    )
    fake_agent.chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}:{__import__('os').environ['PATH']}")
    bundle = tmp_path / "bundle"
    manifest = record_failure(
        agent="pi", task="hello pi", workspace=ws, out_dir=bundle
    )
    assert manifest["exit_code"] == 0
    assert manifest["command_template"] == [
        "replayloom-pi-agent",
        "--prompt-file",
        "{prompt_file}",
    ]
    args = (ws / "args.txt").read_text(encoding="utf-8").splitlines()
    assert args[0] == "--prompt-file"
    assert args[1] == str(bundle / "prompt.md")
    assert (bundle / "prompt.md").read_text(encoding="utf-8") == "hello pi"
    assert manifest["files"]["changed"]["added"] == ["args.txt"]


def test_record_sets_trajectory_path_and_manifest(tmp_path):
    ws = make_workspace(tmp_path)
    bundle = tmp_path / "bundle"
    manifest = record_failure(
        agent="custom",
        task="Record a trajectory",
        workspace=ws,
        out_dir=bundle,
        command=[
            "python3",
            "-c",
            "import os,pathlib; p=os.environ['REPLAYLOOM_TRAJECTORY']; "
            "pathlib.Path(p).write_text('{\"type\":\"session\"}\\n'); "
            "pathlib.Path('out.txt').write_text(p)",
            "{prompt}",
        ],
    )
    assert manifest["trajectory_file"] == "trajectory.jsonl"
    assert (bundle / "trajectory.jsonl").is_file()
    assert "session" in (bundle / "trajectory.jsonl").read_text(encoding="utf-8")
    assert (ws / "out.txt").read_text(encoding="utf-8") == str(bundle / "trajectory.jsonl")


def test_case_new_from_bundle_and_replay(tmp_path):
    ws = make_workspace(tmp_path)
    bundle = tmp_path / "bundle"
    record_failure(agent="mock", task="Fix out.txt", workspace=ws, out_dir=bundle, command=FAIL_CMD)

    case_dir = tmp_path / "cases" / "fix-out"
    case_file = case_new_from_bundle(
        bundle,
        case_dir,
        case_id="fix-out",
        expect_contains=["out.txt=fixed"],
        title="out.txt must be fixed",
    )
    assert case_file == case_dir / "case.json"
    case, _ = load_case(case_file)
    assert case["id"] == "fix-out"
    assert case["task"]["prompt"] == "Fix out.txt"
    assert (case_dir / "workspace" / "README.md").read_text(encoding="utf-8") == "original\n"
    assert not (case_dir / "workspace" / "out.txt").exists()
    assert case["checks"] == [
        {"name": "contains:out.txt", "type": "file_contains", "path": "out.txt", "text": "fixed"}
    ]

    # The captured failed agent replays as a failure.
    failed = replay_case(case_file, runs_dir=tmp_path / "runs", label="baseline")
    assert failed["status"] == "fail"

    # A fixed agent passes deterministic verification.
    fixed_cmd = [
        "python3",
        "-c",
        "import pathlib; pathlib.Path('out.txt').write_text('fixed')",
        "{prompt}",
    ]
    passed = replay_case(case_file, runs_dir=tmp_path / "runs", agent_spec=fixed_cmd, label="candidate")
    assert passed["status"] == "pass", passed


def test_case_new_draft_checks_from_changed_artifacts(tmp_path):
    ws = make_workspace(tmp_path)
    bundle = tmp_path / "bundle"
    record_failure(
        agent="mock",
        task="Create generated files",
        workspace=ws,
        out_dir=bundle,
        command=[
            "python3",
            "-c",
            "import pathlib; pathlib.Path('a.txt').write_text('a'); pathlib.Path('b').mkdir(); pathlib.Path('b/c.txt').write_text('c'); pathlib.Path('README.md').write_text('changed')",
            "{prompt}",
        ],
    )
    case_file = case_new_from_bundle(bundle, tmp_path / "case")
    case, _ = load_case(case_file)
    paths = sorted(c["path"] for c in case["checks"])
    assert paths == ["README.md", "a.txt", "b/c.txt"]
    assert all(c["type"] == "file_exists" for c in case["checks"])


def test_case_new_requires_checks_when_no_changes(tmp_path):
    ws = make_workspace(tmp_path)
    bundle = tmp_path / "bundle"
    record_failure(
        agent="mock",
        task="Do nothing",
        workspace=ws,
        out_dir=bundle,
        command=["python3", "-c", "pass", "{prompt}"],
    )
    with pytest.raises(ReplayLoomError):
        case_new_from_bundle(bundle, tmp_path / "case")
    case_file = case_new_from_bundle(
        bundle, tmp_path / "case2", verify_commands=["python3 -c 'import sys; sys.exit(0)'"]
    )
    case, _ = load_case(case_file)
    assert case["checks"][0]["type"] == "command"


def test_case_new_expect_sha256_and_validation(tmp_path):
    ws = make_workspace(tmp_path)
    bundle = tmp_path / "bundle"
    record_failure(
        agent="mock",
        task="Write hash",
        workspace=ws,
        out_dir=bundle,
        command=["python3", "-c", "import pathlib; pathlib.Path('h.txt').write_text('abc')", "{prompt}"],
    )
    case_file = case_new_from_bundle(
        bundle,
        tmp_path / "case",
        expect_files=["h.txt"],
        expect_sha256=["h.txt=" + __import__("hashlib").sha256(b"abc").hexdigest()],
    )
    case, _ = load_case(case_file)
    types = [c["type"] for c in case["checks"]]
    assert types == ["file_exists", "file_sha256"]
    with pytest.raises(ReplayLoomError):
        case_new_from_bundle(bundle, tmp_path / "case2", expect_contains=["bad-spec"])


def test_snapshot_manifest_ignores_excluded_dirs(tmp_path):
    root = tmp_path / "root"
    (root / "src").mkdir(parents=True)
    (root / "src" / "a.py").write_text("a", encoding="utf-8")
    (root / ".git").mkdir()
    (root / ".git" / "HEAD").write_text("ref", encoding="utf-8")
    (root / "__pycache__").mkdir()
    (root / "__pycache__" / "x.pyc").write_bytes(b"x")
    manifest = snapshot_manifest(root)
    assert list(manifest) == ["src/a.py"]
