import json
from pathlib import Path

from replayloom.cli import main
from replayloom.gate import compare_runs, decide_gate, render_markdown, run_gate
from replayloom.util import read_json

FIX_CMD = [
    "python3",
    "-c",
    "import pathlib; pathlib.Path('out.txt').write_text('fixed')",
    "{prompt}",
]
BROKEN_CMD = [
    "python3",
    "-c",
    "import pathlib; pathlib.Path('out.txt').write_text('broken')",
    "{prompt}",
]


def case_for(case_factory):
    return case_factory(
        checks=[{"name": "content", "type": "file_equals", "path": "out.txt", "content": "fixed"}],
    )


def test_compare_runs_statuses():
    pass_run = {"status": "pass", "final_state": {"manifest": {"a": "1"}}}
    fail_run = {"status": "fail", "final_state": {"manifest": {"a": "2", "b": "3"}}}
    assert compare_runs(pass_run, pass_run)["status"] == "stable-pass"
    assert compare_runs(fail_run, pass_run)["status"] == "fixed"
    reg = compare_runs(pass_run, fail_run)
    assert reg["status"] == "regression"
    assert reg["final_state_diff"] == {"added": ["b"], "removed": [], "changed": ["a"]}
    assert compare_runs(fail_run, fail_run)["status"] == "stable-fail"


def test_decide_gate_rules():
    pass_run = {"status": "pass"}
    fail_run = {"status": "fail", "required_failed": ["content"]}
    assert decide_gate(baseline=fail_run, candidate=pass_run, comparison="fixed")["passed"]
    reg = decide_gate(baseline=pass_run, candidate=fail_run, comparison="regression")
    assert reg["passed"] is False
    assert any("regression" in r for r in reg["reasons"])
    still = decide_gate(baseline=fail_run, candidate=fail_run, comparison="stable-fail")
    assert still["passed"] is False
    allowed = decide_gate(
        baseline=fail_run, candidate=fail_run, comparison="stable-fail", allow_still_failing=True
    )
    assert allowed["passed"] is True
    no_base = decide_gate(baseline=None, candidate=fail_run, comparison="no-baseline")
    assert no_base["passed"] is False


def test_run_gate_fixed_and_regression(case_factory, tmp_path):
    case_dir = case_for(case_factory)
    runs = tmp_path / "runs"
    fixed = run_gate(
        [case_dir], runs_dir=runs, baseline_spec=BROKEN_CMD, candidate_spec=FIX_CMD
    )
    assert fixed["verdict"] == "pass"
    assert fixed["cases"][0]["comparison"]["status"] == "fixed"
    assert fixed["summary"]["fixed"] == 1
    assert fixed["summary"]["regressions"] == 0

    regression = run_gate(
        [case_dir], runs_dir=runs, baseline_spec=FIX_CMD, candidate_spec=BROKEN_CMD
    )
    assert regression["verdict"] == "fail"
    assert regression["cases"][0]["comparison"]["status"] == "regression"
    assert regression["cases"][0]["gate"]["passed"] is False
    assert regression["summary"]["regressions"] == 1
    md = render_markdown(regression)
    assert "FAIL" in md
    assert "regression" in md


def test_run_gate_candidate_defaults_to_case_agent_and_allow_still_failing(case_factory, tmp_path):
    case_dir = case_factory(
        command=BROKEN_CMD,
        checks=[{"name": "content", "type": "file_equals", "path": "out.txt", "content": "fixed"}],
    )
    runs = tmp_path / "runs"
    # No baseline: candidate is case agent, fails.
    res = run_gate([case_dir], runs_dir=runs)
    assert res["verdict"] == "fail"
    assert res["cases"][0]["comparison"]["status"] == "no-baseline"
    assert res["cases"][0]["candidate"]["status"] == "fail"

    # Baseline also fails; still-failing is blocked by default and allowed on request.
    blocked = run_gate([case_dir], runs_dir=runs, baseline_spec=BROKEN_CMD)
    assert blocked["verdict"] == "fail"
    assert blocked["cases"][0]["comparison"]["status"] == "stable-fail"
    allowed = run_gate(
        [case_dir], runs_dir=runs, baseline_spec=BROKEN_CMD, allow_still_failing=True
    )
    assert allowed["verdict"] == "pass"

    # Candidate spec can be a built-in adapter name / shell string.
    res_candidate = run_gate(
        [case_dir],
        runs_dir=runs,
        baseline_spec=BROKEN_CMD,
        candidate_spec=" ".join(
            ["python3", "-c", "import pathlib; pathlib.Path('out.txt').write_text('fixed')", "{prompt}"]
        ),
    )
    # Shell splitting of the unquoted -c script is not valid Python, so candidate errors
    # rather than passes: this asserts command specs are honored as given.
    assert res_candidate["verdict"] == "fail"


def test_gate_cli_exit_codes_and_reports(tmp_path):
    root = Path(__file__).resolve().parents[1]
    example = root / "examples" / "hello-fix"
    runs = tmp_path / "runs"
    report_json = tmp_path / "reports" / "gate.json"
    report_md = tmp_path / "reports" / "gate.md"
    baseline_fail = '["python3","-c","pass","{prompt}"]'
    candidate_pass = (
        '["python3","-c","from pathlib import Path; Path(\'hello.txt\').write_text(\'hello\\\\n\')",'
        '"{prompt}"]'
    )

    code = main(
        [
            "gate",
            str(example),
            "--runs-dir",
            str(runs),
            "--baseline",
            baseline_fail,
            "--candidate",
            candidate_pass,
            "--report-json",
            str(report_json),
            "--report-md",
            str(report_md),
        ]
    )
    assert code == 0
    data = read_json(report_json)
    assert data["verdict"] == "pass"
    assert data["cases"][0]["comparison"]["status"] == "fixed"
    assert "ReplayLoom PR Gate: PASS" in report_md.read_text(encoding="utf-8")

    # Regression: candidate does nothing, baseline passes.
    code2 = main(
        [
            "gate",
            str(example),
            "--runs-dir",
            str(runs),
            "--baseline",
            candidate_pass,
            "--candidate",
            baseline_fail,
            "--json",
        ]
    )
    assert code2 == 1
    assert data["cases"][0]["candidate"]["status"] == "pass"

    # Replay CLI exit codes.
    assert main(["replay", str(example), "--runs-dir", str(runs)]) == 0
    assert (
        main(["replay", str(example), "--agent", baseline_fail, "--runs-dir", str(runs)]) == 1
    )
    # Invalid case -> usage error code 2.
    assert main(["case", "validate", str(tmp_path / "missing")]) == 2


def test_gate_cli_prints_markdown_and_failure_to_stderr(tmp_path, capsys):
    root = Path(__file__).resolve().parents[1]
    example = root / "examples" / "hello-fix"
    candidate_pass = (
        '["python3","-c","from pathlib import Path; Path(\'hello.txt\').write_text(\'hello\\\\n\')",'
        '"{prompt}"]'
    )
    code = main(
        [
            "gate",
            str(example),
            "--runs-dir",
            str(tmp_path / "runs"),
            "--baseline",
            candidate_pass,
            "--candidate",
            '["python3","-c","pass","{prompt}"]',
        ]
    )
    assert code == 1
    captured = capsys.readouterr()
    assert "## ReplayLoom PR Gate: FAIL" in captured.out
    assert "GATE FAIL: demo-hello-fix (regression)" in captured.err


def test_cli_record_case_new_validate(tmp_path, capsys):
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "README.md").write_text("x", encoding="utf-8")
    bundle = tmp_path / "bundle"
    code = main(
        [
            "record",
            "--agent",
            "mock",
            "--task",
            "write out.txt",
            "--workspace",
            str(ws),
            "-o",
            str(bundle),
            "--json",
            "--",
            "python3",
            "-c",
            "import pathlib,sys; pathlib.Path('out.txt').write_text('bad'); sys.exit(1)",
            "{prompt}",
        ]
    )
    assert code == 0
    manifest = json.loads(capsys.readouterr().out)
    assert manifest["exit_code"] == 1

    case_dir = tmp_path / "case"
    code = main(
        [
            "case",
            "new",
            "--from-bundle",
            str(bundle),
            "-o",
            str(case_dir),
            "--expect-contains",
            "out.txt=fixed",
        ]
    )
    assert code == 0
    assert "Created case" in capsys.readouterr().out
    assert main(["case", "validate", str(case_dir)]) == 0
    assert "valid:" in capsys.readouterr().out


def test_cli_still_failing_flag(tmp_path):
    root = Path(__file__).resolve().parents[1]
    example = root / "examples" / "hello-fix"
    runs = tmp_path / "runs"
    broken = '["python3","-c","pass","{prompt}"]'
    args = [
        "gate",
        str(example),
        "--runs-dir",
        str(runs),
        "--baseline",
        broken,
        "--candidate",
        broken,
        "--json",
    ]
    assert main(args) == 1
    assert main([*args, "--allow-still-failing"]) == 0
