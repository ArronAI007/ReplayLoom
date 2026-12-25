import json
from pathlib import Path

from replayloom.case import load_case
from replayloom.runner import replay_case
from replayloom.util import ReplayLoomError, write_json


def test_load_case_resolves_prompt_file(tmp_path):
    case_dir = tmp_path / "case"
    (case_dir / "workspace").mkdir(parents=True)
    (case_dir / "prompt.md").write_text("fix the failing test", encoding="utf-8")
    write_json(
        case_dir / "case.json",
        {
            "schema": 1,
            "id": "prompt-file",
            "task": {"prompt_file": "prompt.md"},
            "workspace": {"kind": "files", "dir": "workspace"},
            "agent": {"name": "pi"},
            "checks": [{"type": "file_exists", "path": "x"}],
        },
    )
    case, loaded_dir = load_case(case_dir)
    assert loaded_dir == case_dir
    assert case["task"]["prompt"] == "fix the failing test"
    assert case["agent"]["command"] == [
        "replayloom-pi-agent",
        "--prompt-file",
        "{prompt_file}",
    ]


def test_replay_clean_env_and_final_state_verification(case_factory, tmp_path, monkeypatch):
    monkeypatch.setenv("MY_SECRET", "topsecret")
    monkeypatch.setenv("ALLOWED_VAR", "from-parent")
    script = (
        "import os,json,pathlib;"
        "pathlib.Path('out.json').write_text(json.dumps({'env':{k: os.environ.get(k) for k in "
        "['MY_SECRET','ALLOWED_VAR','REPLAYLOOM']}, 'value': {'n': 42}}));"
        "pathlib.Path('out.txt').write_text('answer=42\\n')"
    )
    case_dir = case_factory(
        agent={
            "name": "mock",
            "command": ["python3", "-c", script, "{prompt}"],
            "env": {"ALLOWED_VAR": "from-case"},
            "env_mode": "clean",
        },
        checks=[
            {"type": "file_exists", "path": "out.txt"},
            {"type": "file_contains", "path": "out.txt", "text": "answer=42"},
            {"type": "file_matches", "path": "out.txt", "pattern": r"answer=\d+"},
            {"type": "json_equals", "path": "out.json", "pointer": "env.MY_SECRET", "equals": None},
            {"type": "json_equals", "path": "out.json", "pointer": "env.ALLOWED_VAR", "equals": "from-case"},
            {"type": "json_equals", "path": "out.json", "pointer": "env.REPLAYLOOM", "equals": "1"},
            {"type": "json_equals", "path": "out.json", "pointer": "value.n", "equals": 42},
            {"type": "command", "command": ["python3", "-c", "open('out.txt').read() == 'answer=42\\n' or exit(1)"]},
        ],
    )
    report = replay_case(case_dir, runs_dir=tmp_path / "runs", label="candidate")
    assert report["status"] == "pass", report
    assert report["exit_code"] == 0
    assert report["checks_passed"] is True
    assert report["final_state"]["manifest"]["out.txt"]
    run_dir = Path(report["artifacts"]["run_dir"])
    assert (run_dir / "report.json").is_file()
    assert (run_dir / "stdout.log").is_file()
    assert (run_dir / "final_workspace" / "out.txt").is_file()
    assert report["env"]["mode"] == "clean"
    # Clean sandbox is removed after the run.
    assert "sandbox" not in report["artifacts"]


def test_replay_inherit_mode_passes_parent_env(case_factory, tmp_path, monkeypatch):
    monkeypatch.setenv("MY_SECRET", "topsecret")
    script = (
        "import os,pathlib;"
        "pathlib.Path('out.txt').write_text(os.environ.get('MY_SECRET',''))"
    )
    case_dir = case_factory(
        agent={"name": "mock", "command": ["python3", "-c", script, "{prompt}"], "env_mode": "inherit"},
        checks=[{"type": "file_equals", "path": "out.txt", "content": "topsecret"}],
    )
    report = replay_case(case_dir, runs_dir=tmp_path / "runs")
    assert report["status"] == "pass", report


def test_replay_workspace_starts_clean_and_isolated(case_factory, tmp_path):
    script = (
        "import pathlib,sys;"
        "assert not pathlib.Path('leftover.txt').exists();"
        "pathlib.Path('out.txt').write_text('ok')"
    )
    # A previous run's artifact must not leak into the next sandbox.
    first = case_factory(
        agent={"name": "mock", "command": ["python3", "-c", "import pathlib; pathlib.Path('leftover.txt').write_text('x'); pathlib.Path('out.txt').write_text('ok')", "{prompt}"]},
    )
    second = case_factory(
        command=["python3", "-c", script, "{prompt}"],
        checks=[{"type": "file_exists", "path": "out.txt"}],
    )
    runs = tmp_path / "runs"
    assert replay_case(first, runs_dir=runs)["status"] == "pass"
    r2 = replay_case(second, runs_dir=runs)
    assert r2["status"] == "pass", r2
    # The original case workspace stays untouched.
    assert not (second / "workspace" / "out.txt").exists()
    assert not (first / "workspace" / "leftover.txt").exists()


def test_replay_failure_cases(case_factory, tmp_path):
    # Agent exits non-zero even though final state satisfies checks.
    failing_agent = case_factory(
        command=["python3", "-c", "import pathlib,sys; pathlib.Path('out.txt').write_text('x'); sys.exit(2)", "{prompt}"],
    )
    report = replay_case(failing_agent, runs_dir=tmp_path / "runs")
    assert report["status"] == "fail"
    assert report["exit_code"] == 2
    assert report["checks_passed"] is True
    assert report["required_failed"] == []

    # Agent exits 0 but deterministic check fails.
    bad_state = case_factory(
        command=["python3", "-c", "import pathlib; pathlib.Path('out.txt').write_text('wrong')", "{prompt}"],
        checks=[{"name": "content", "type": "file_equals", "path": "out.txt", "content": "right"}],
    )
    report2 = replay_case(bad_state, runs_dir=tmp_path / "runs")
    assert report2["status"] == "fail"
    assert report2["required_failed"] == ["content"]

    # Optional failing check does not block.
    optional = case_factory(
        command=["python3", "-c", "import pathlib; pathlib.Path('out.txt').write_text('x')", "{prompt}"],
        checks=[
            {"name": "required-ok", "type": "file_exists", "path": "out.txt"},
            {"name": "optional-fail", "type": "file_exists", "path": "missing.txt", "required": False},
        ],
    )
    report3 = replay_case(optional, runs_dir=tmp_path / "runs")
    assert report3["status"] == "pass", report3
    assert len(report3["checks"]) == 2


def test_replay_timeout_kills_agent(case_factory, tmp_path):
    case_dir = case_factory(
        command=["python3", "-c", "import time; time.sleep(30)", "{prompt}"],
        task={"prompt": "hang", "timeout_sec": 1},
    )
    report = replay_case(case_dir, runs_dir=tmp_path / "runs", timeout=0.3)
    assert report["status"] == "fail"
    assert report["timed_out"] is True
    assert report["error"] and "timed out" in report["error"]


def test_replay_setup_failure_is_error(case_factory, tmp_path):
    case_dir = case_factory(
        task={"prompt": "x", "timeout_sec": 10, "setup": ["exit 7"]},
    )
    report = replay_case(case_dir, runs_dir=tmp_path / "runs")
    assert report["status"] == "error"
    assert "setup[0] failed with exit 7" in report["error"]


def test_replay_git_workspace(case_factory, tmp_path):
    import subprocess

    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    (repo / "base.txt").write_text("base\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(
        ["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
        cwd=repo,
        check=True,
    )
    # Uncommitted file in the source repo must not appear in the clean clone.
    (repo / "dirty.txt").write_text("dirty", encoding="utf-8")
    case_dir = case_factory(
        ws={"kind": "git", "repo": str(repo), "base": "HEAD"},
        command=[
            "python3",
            "-c",
            "import pathlib,subprocess; assert not pathlib.Path('dirty.txt').exists(); "
            "import os; env={'GIT_AUTHOR_NAME':'a','GIT_AUTHOR_EMAIL':'a@a','GIT_COMMITTER_NAME':'a','GIT_COMMITTER_EMAIL':'a@a'}; "
            "pathlib.Path('base.txt').write_text('fixed\\n'); "
            "pathlib.Path('out.txt').write_text(subprocess.check_output(['git','rev-parse','--abbrev-ref','HEAD']).decode())",
            "{prompt}",
        ],
        checks=[
            {"type": "file_equals", "path": "base.txt", "content": "fixed\n"},
            {"type": "file_contains", "path": "out.txt", "text": "HEAD"},
        ],
    )
    report = replay_case(case_dir, runs_dir=tmp_path / "runs")
    assert report["status"] == "pass", report
    # Source repo untouched.
    assert (repo / "base.txt").read_text(encoding="utf-8") == "base\n"


def test_invalid_case_raises(case_factory, tmp_path):
    case_dir = case_factory(checks=[{"type": "nope"}])
    try:
        load_case(case_dir)
    except ReplayLoomError as exc:
        assert "checks[0].type" in str(exc)
    else:
        raise AssertionError("expected validation error")


def test_replay_sets_trajectory_env_and_artifact(case_factory, tmp_path):
    script = (
        "import os,pathlib;"
        "p = os.environ['REPLAYLOOM_TRAJECTORY'];"
        "pathlib.Path('out.txt').write_text(p);"
        "pathlib.Path(p).write_text('{\"type\":\"agent_start\"}\\n')"
    )
    case_dir = case_factory(
        command=["python3", "-c", script, "{prompt}"],
        checks=[
            {"type": "file_exists", "path": "out.txt"},
            {"type": "file_contains", "path": "out.txt", "text": "trajectory.jsonl"},
        ],
    )
    report = replay_case(case_dir, runs_dir=tmp_path / "runs")
    assert report["status"] == "pass", report
    trajectory = Path(report["artifacts"]["trajectory"])
    assert trajectory.is_file()
    assert trajectory.name == "trajectory.jsonl"
    assert "agent_start" in trajectory.read_text(encoding="utf-8")
    assert "REPLAYLOOM_TRAJECTORY" in report["env"]["keys"]
