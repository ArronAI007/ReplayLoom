"""Command-line interface for ReplayLoom."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from . import __version__
from .agents import list_adapters
from .capture import case_new_from_bundle, record_failure
from .case import load_case
from .gate import render_markdown, run_gate
from .runner import DEFAULT_RUNS_DIR, replay_case, run_summary_line
from .util import ReplayLoomError, write_json


def parse_env_pairs(items: list[str] | None) -> dict[str, str]:
    out: dict[str, str] = {}
    for item in items or []:
        if "=" not in item:
            raise ReplayLoomError(f"--env expects KEY=VALUE, got: {item}")
        key, value = item.split("=", 1)
        if not key:
            raise ReplayLoomError(f"--env expects non-empty KEY, got: {item}")
        out[key] = value
    return out


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="replayloom",
        description="Turn real agent failures into replayable regression cases and PR gates.",
    )
    parser.add_argument("--version", action="version", version=f"replayloom {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    # agents
    p_agents = sub.add_parser("agents", help="List built-in agent adapters.")
    p_agents.add_argument("--json", action="store_true", help="Print JSON.")

    # record
    p_record = sub.add_parser(
        "record", help="Run an agent command in a real workspace and capture the failure bundle."
    )
    p_record.add_argument("--agent", default="custom", help="Agent name (pi/codex/claude/opencode/custom).")
    task_group = p_record.add_mutually_exclusive_group(required=True)
    task_group.add_argument("--task", help="Task prompt text.")
    task_group.add_argument("--task-file", help="File containing the task prompt.")
    p_record.add_argument("--workspace", default=".", help="Real workspace directory (default: .).")
    p_record.add_argument("-o", "--out", required=True, help="Output bundle directory.")
    p_record.add_argument("--env", action="append", default=[], metavar="KEY=VALUE", help="Extra env for the run.")
    p_record.add_argument("--timeout", type=float, default=1800, help="Agent timeout in seconds (default: 1800).")
    p_record.add_argument("--force", action="store_true", help="Overwrite a non-empty bundle directory.")
    p_record.add_argument(
        "agent_command",
        nargs=argparse.REMAINDER,
        help="Agent command, use `--` before it. Defaults to the adapter's headless command.",
    )
    p_record.add_argument("--json", action="store_true", help="Print manifest JSON.")

    # case
    p_case = sub.add_parser("case", help="Create or validate regression cases.")
    case_sub = p_case.add_subparsers(dest="case_command", required=True)
    p_new = case_sub.add_parser("new", help="Convert a captured bundle into a regression case.")
    p_new.add_argument("--from-bundle", required=True, help="Captured bundle directory.")
    p_new.add_argument("-o", "--out", required=True, help="Output case directory.")
    p_new.add_argument("--id", dest="case_id", help="Case id (default derived from bundle).")
    p_new.add_argument("--title", help="Case title.")
    p_new.add_argument(
        "--verify-command",
        action="append",
        default=[],
        metavar="CMD",
        help="Command expected to exit 0 (repeatable), e.g. 'pytest -q'.",
    )
    p_new.add_argument("--expect-file", action="append", default=[], metavar="PATH", help="File that must exist (repeatable).")
    p_new.add_argument(
        "--expect-contains",
        action="append",
        default=[],
        metavar="PATH=TEXT",
        help="File must contain text (repeatable).",
    )
    p_new.add_argument(
        "--expect-sha256",
        action="append",
        default=[],
        metavar="PATH=HASH",
        help="File must have exact sha256 (repeatable).",
    )
    p_new.add_argument("--agent-name", help="Override agent name.")
    p_new.add_argument("--agent-command", help="Override agent command template (JSON list or shell string).")
    p_new.add_argument("--timeout", type=float, default=600, help="Replay timeout in seconds (default: 600).")
    p_new.add_argument("--force", action="store_true", help="Overwrite an existing case directory.")

    p_validate = case_sub.add_parser("validate", help="Validate a case file/directory.")
    p_validate.add_argument("case", help="Case directory or case.json.")

    # replay
    p_replay = sub.add_parser("replay", help="Replay one case in a clean environment and verify final state.")
    p_replay.add_argument("case", help="Case directory or case.json.")
    p_replay.add_argument("--agent", help="Override agent command: adapter name, JSON list, or shell string.")
    p_replay.add_argument("--runs-dir", default=DEFAULT_RUNS_DIR, help=f"Runs directory (default: {DEFAULT_RUNS_DIR}).")
    p_replay.add_argument("--timeout", type=float, help="Override case timeout in seconds.")
    p_replay.add_argument("--env", action="append", default=[], metavar="KEY=VALUE", help="Extra env for replay.")
    p_replay.add_argument("--inherit-env", action="append", default=[], metavar="KEY", help="Extra env keys to inherit in clean mode.")
    p_replay.add_argument("--keep-sandbox", action="store_true", help="Keep the temporary sandbox for debugging.")
    p_replay.add_argument("--json", action="store_true", help="Print the full JSON report.")

    # gate
    p_gate = sub.add_parser("gate", help="Replay cases, compare old vs new, and emit a PR gate verdict.")
    p_gate.add_argument("cases", nargs="+", help="Case directories or case.json files.")
    p_gate.add_argument("--runs-dir", default=DEFAULT_RUNS_DIR, help=f"Runs directory (default: {DEFAULT_RUNS_DIR}).")
    p_gate.add_argument("--baseline", help="Old version command: adapter name, JSON list, or shell string.")
    p_gate.add_argument("--candidate", help="New version command (default: each case's agent config).")
    p_gate.add_argument(
        "--allow-still-failing",
        action="store_true",
        help="Do not fail the gate when both baseline and candidate fail.",
    )
    p_gate.add_argument("--timeout", type=float, help="Override case timeout in seconds.")
    p_gate.add_argument("--env", action="append", default=[], metavar="KEY=VALUE", help="Extra env for replay.")
    p_gate.add_argument("--inherit-env", action="append", default=[], metavar="KEY", help="Extra env keys to inherit.")
    p_gate.add_argument("--keep-sandbox", action="store_true", help="Keep temporary sandboxes.")
    p_gate.add_argument("--report-json", help="Write gate JSON report to this path.")
    p_gate.add_argument("--report-md", help="Write gate Markdown report to this path.")
    p_gate.add_argument("--json", action="store_true", help="Print gate JSON instead of Markdown.")

    return parser


def _cmd_agents(args: argparse.Namespace) -> int:
    adapters = list_adapters()
    if args.json:
        print(json.dumps(adapters, ensure_ascii=False, indent=2))
    else:
        for name, info in adapters.items():
            print(f"{name}: {json.dumps(info['command'])}  # {info['notes']}")
    return 0


def _cmd_record(args: argparse.Namespace) -> int:
    if args.task_file:
        task_path = Path(args.task_file).expanduser()
        if not task_path.is_file():
            raise ReplayLoomError(f"task file not found: {task_path}")
        task = task_path.read_text(encoding="utf-8")
    else:
        task = args.task

    command: list[str] | None = None
    remainder = list(args.agent_command or [])
    if remainder and remainder[0] == "--":
        remainder = remainder[1:]
    if remainder:
        command = remainder

    manifest = record_failure(
        agent=args.agent,
        task=task,
        workspace=args.workspace,
        out_dir=args.out,
        command=command,
        env=parse_env_pairs(args.env),
        timeout=args.timeout,
        force=args.force,
    )
    if args.json:
        print(json.dumps(manifest, ensure_ascii=False, indent=2))
    else:
        changed = manifest["files"]["changed"]
        total_changed = len(changed["added"]) + len(changed["removed"]) + len(changed["changed"])
        print(f"Captured failure bundle: {Path(args.out).resolve()}")
        print(
            f"agent={manifest['agent']} exit_code={manifest['exit_code']} "
            f"timed_out={manifest['timed_out']} changed_files={total_changed} "
            f"duration_ms={manifest['duration_ms']}"
        )
        print("Secrets in environment.json are redacted; prompt/logs are stored verbatim.")
    return 0


def _cmd_case_new(args: argparse.Namespace) -> int:
    case_file = case_new_from_bundle(
        args.from_bundle,
        args.out,
        case_id=args.case_id,
        title=args.title,
        verify_commands=args.verify_command,
        expect_files=args.expect_file,
        expect_contains=args.expect_contains,
        expect_sha256=args.expect_sha256,
        agent_name=args.agent_name,
        agent_command=args.agent_command,
        timeout=args.timeout,
        force=args.force,
    )
    case, _ = load_case(case_file)
    print(f"Created case: {case_file}")
    print(f"id={case['id']} checks={len(case['checks'])}")
    for check in case["checks"]:
        print(f"  - {check.get('name') or check['type']}: {check['type']}")
    return 0


def _cmd_case_validate(args: argparse.Namespace) -> int:
    case, _ = load_case(args.case)
    print(f"valid: {case['id']} ({len(case['checks'])} checks)")
    return 0


def _cmd_replay(args: argparse.Namespace) -> int:
    report = replay_case(
        args.case,
        runs_dir=args.runs_dir,
        agent_spec=args.agent,
        timeout=args.timeout,
        extra_env=parse_env_pairs(args.env),
        extra_inherit=args.inherit_env,
        keep_sandbox=args.keep_sandbox,
    )
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(run_summary_line(report))
        for check in report.get("checks", []):
            mark = "PASS" if check.get("passed") else "FAIL"
            req = "" if check.get("required", True) else " (optional)"
            print(f"  [{mark}] {check.get('name')}{req}: {check.get('detail')}")
        print(f"artifacts: {report['artifacts']['run_dir']}")
    return 0 if report.get("status") == "pass" else 1


def _cmd_gate(args: argparse.Namespace) -> int:
    report = run_gate(
        args.cases,
        runs_dir=args.runs_dir,
        baseline_spec=args.baseline,
        candidate_spec=args.candidate,
        allow_still_failing=args.allow_still_failing,
        timeout=args.timeout,
        extra_env=parse_env_pairs(args.env),
        extra_inherit=args.inherit_env,
        keep_sandbox=args.keep_sandbox,
    )
    markdown = render_markdown(report)
    if args.report_json:
        write_json(Path(args.report_json), report)
    if args.report_md:
        md_path = Path(args.report_md)
        md_path.parent.mkdir(parents=True, exist_ok=True)
        md_path.write_text(markdown, encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(markdown, end="")
        for entry in report["cases"]:
            if not entry["gate"]["passed"]:
                # Make failures easy to spot at the end of CI logs.
                print(
                    f"GATE FAIL: {entry['case_id']} ({entry['comparison']['status']})"
                    + (f" — {'; '.join(entry['gate']['reasons'])}" if entry["gate"]["reasons"] else ""),
                    file=sys.stderr,
                )
    return 0 if report["verdict"] == "pass" else 1


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "agents":
            return _cmd_agents(args)
        if args.command == "record":
            return _cmd_record(args)
        if args.command == "case":
            if args.case_command == "new":
                return _cmd_case_new(args)
            if args.case_command == "validate":
                return _cmd_case_validate(args)
        if args.command == "replay":
            return _cmd_replay(args)
        if args.command == "gate":
            return _cmd_gate(args)
    except ReplayLoomError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("interrupted", file=sys.stderr)
        return 130
    parser.error("unknown command")
    return 2
