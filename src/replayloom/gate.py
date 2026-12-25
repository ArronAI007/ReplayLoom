"""Compare old vs new agent versions and produce a PR gate verdict."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .runner import DEFAULT_RUNS_DIR, replay_case, summarize_run
from .util import SCHEMA_VERSION, diff_manifests, now_iso, truncate


def compare_runs(baseline: dict[str, Any], candidate: dict[str, Any]) -> dict[str, Any]:
    b_ok = baseline.get("status") == "pass"
    c_ok = candidate.get("status") == "pass"
    if b_ok and c_ok:
        status = "stable-pass"
    elif not b_ok and c_ok:
        status = "fixed"
    elif b_ok and not c_ok:
        status = "regression"
    else:
        status = "stable-fail"
    b_manifest = baseline.get("final_state", {}).get("manifest", {})
    c_manifest = candidate.get("final_state", {}).get("manifest", {})
    return {
        "status": status,
        "baseline_status": baseline.get("status"),
        "candidate_status": candidate.get("status"),
        "final_state_diff": diff_manifests(b_manifest, c_manifest),
    }


def decide_gate(
    *,
    baseline: dict[str, Any] | None,
    candidate: dict[str, Any],
    comparison: str,
    allow_still_failing: bool = False,
) -> dict[str, Any]:
    reasons: list[str] = []
    if candidate.get("status") == "pass":
        passed = True
        if comparison == "fixed":
            reasons.append("fixed: baseline failed, candidate passed")
    else:
        base_failed = baseline is not None and baseline.get("status") != "pass"
        if allow_still_failing and base_failed:
            passed = True
            reasons.append("still-failing allowed: baseline failed as well")
        else:
            passed = False
            if comparison == "regression":
                reasons.append("regression: baseline passed, candidate failed")
            elif baseline is not None:
                reasons.append("candidate failed and baseline also failed")
            else:
                reasons.append("candidate failed")
    if candidate.get("status") == "fail":
        failed = candidate.get("required_failed") or [
            c.get("name") for c in candidate.get("checks", []) if not c.get("passed")
        ]
        if failed:
            reasons.append("failed checks: " + ", ".join(str(x) for x in failed))
        if candidate.get("error"):
            reasons.append(str(candidate["error"]))
    elif candidate.get("status") == "error":
        reasons.append("candidate run error: " + str(candidate.get("error") or "unknown"))
    return {"passed": passed, "reasons": reasons}


def run_gate(
    case_paths: list[str | Path],
    *,
    runs_dir: str | Path = DEFAULT_RUNS_DIR,
    baseline_spec: str | list[str] | None = None,
    candidate_spec: str | list[str] | None = None,
    allow_still_failing: bool = False,
    timeout: float | None = None,
    extra_env: dict[str, str] | None = None,
    extra_inherit: list[str] | tuple[str, ...] = (),
    keep_sandbox: bool = False,
) -> dict[str, Any]:
    entries: list[dict[str, Any]] = []
    for case_path in case_paths:
        baseline_report = None
        if baseline_spec is not None:
            baseline_report = replay_case(
                case_path,
                runs_dir=runs_dir,
                agent_spec=baseline_spec,
                label="baseline",
                timeout=timeout,
                extra_env=extra_env,
                extra_inherit=extra_inherit,
                keep_sandbox=keep_sandbox,
            )
        candidate_report = replay_case(
            case_path,
            runs_dir=runs_dir,
            agent_spec=candidate_spec,
            label="candidate",
            timeout=timeout,
            extra_env=extra_env,
            extra_inherit=extra_inherit,
            keep_sandbox=keep_sandbox,
        )
        if baseline_report is not None:
            comparison = compare_runs(baseline_report, candidate_report)
            comparison_status = comparison["status"]
        else:
            comparison = {
                "status": "no-baseline",
                "baseline_status": None,
                "candidate_status": candidate_report.get("status"),
                "final_state_diff": {"added": [], "removed": [], "changed": []},
            }
            comparison_status = "no-baseline"
        gate = decide_gate(
            baseline=baseline_report,
            candidate=candidate_report,
            comparison=comparison_status,
            allow_still_failing=allow_still_failing,
        )
        entries.append(
            {
                "case_id": candidate_report.get("case_id"),
                "case_path": str(Path(case_path)),
                "comparison": comparison,
                "gate": gate,
                "baseline": summarize_run(baseline_report) if baseline_report else None,
                "candidate": summarize_run(candidate_report),
            }
        )

    total = len(entries)
    passed_count = sum(1 for e in entries if e["gate"]["passed"])
    summary = {
        "total": total,
        "passed": passed_count,
        "failed": total - passed_count,
        "regressions": sum(1 for e in entries if e["comparison"]["status"] == "regression"),
        "fixed": sum(1 for e in entries if e["comparison"]["status"] == "fixed"),
        "stable_pass": sum(1 for e in entries if e["comparison"]["status"] == "stable-pass"),
        "stable_fail": sum(1 for e in entries if e["comparison"]["status"] == "stable-fail"),
    }
    verdict = "pass" if summary["failed"] == 0 and total > 0 else "fail"
    return {
        "schema": SCHEMA_VERSION,
        "generated_at": now_iso(),
        "verdict": verdict,
        "baseline_spec": baseline_spec,
        "candidate_spec": candidate_spec if candidate_spec is not None else "case",
        "allow_still_failing": allow_still_failing,
        "summary": summary,
        "cases": entries,
    }


def render_markdown(report: dict[str, Any]) -> str:
    lines: list[str] = []
    verdict = report["verdict"].upper()
    badge = "PASS" if verdict == "PASS" else "FAIL"
    lines.append(f"## ReplayLoom PR Gate: {badge}")
    lines.append("")
    s = report["summary"]
    lines.append(
        f"- Cases: {s['total']} total, {s['passed']} passed, {s['failed']} failed"
    )
    lines.append(
        f"- Comparison: {s['regressions']} regression(s), {s['fixed']} fixed, "
        f"{s['stable_pass']} stable-pass, {s['stable_fail']} stable-fail"
    )
    lines.append(f"- Candidate: `{report.get('candidate_spec')}`")
    if report.get("baseline_spec") is not None:
        lines.append(f"- Baseline: `{report.get('baseline_spec')}`")
    lines.append("")
    lines.append("| Case | Baseline | Candidate | Comparison | Gate |")
    lines.append("| --- | --- | --- | --- | --- |")
    for entry in report["cases"]:
        b = entry["baseline"]["status"] if entry["baseline"] else "—"
        c = entry["candidate"]["status"]
        comparison = entry["comparison"]["status"]
        gate = "PASS" if entry["gate"]["passed"] else "FAIL"
        lines.append(f"| `{entry['case_id']}` | {b} | {c} | {comparison} | {gate} |")
    lines.append("")
    for entry in report["cases"]:
        lines.append(f"### `{entry['case_id']}`")
        lines.append(f"- Gate: {'PASS' if entry['gate']['passed'] else 'FAIL'}")
        for reason in entry["gate"]["reasons"]:
            lines.append(f"- Reason: {truncate(str(reason), 300)}")
        failed = entry["candidate"].get("required_failed") or entry["candidate"].get(
            "checks_failed"
        )
        if failed:
            lines.append(f"- Failed checks: {', '.join(str(x) for x in failed)}")
        diff = entry["comparison"].get("final_state_diff", {})
        if diff and (diff.get("added") or diff.get("removed") or diff.get("changed")):
            parts = []
            for key in ("added", "removed", "changed"):
                if diff.get(key):
                    parts.append(f"{key}: {', '.join(diff[key][:10])}")
            lines.append(f"- Final state diff: {'; '.join(parts)}")
        run_dir = entry["candidate"].get("artifacts", {}).get("run_dir")
        if run_dir:
            lines.append(f"- Candidate artifacts: `{run_dir}`")
        if entry["baseline"] and entry["baseline"].get("artifacts", {}).get("run_dir"):
            lines.append(
                f"- Baseline artifacts: `{entry['baseline']['artifacts']['run_dir']}`"
            )
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"
