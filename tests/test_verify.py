import hashlib
import json
from pathlib import Path

from replayloom.verify import run_checks


def test_all_check_types_pass(tmp_path):
    ws = tmp_path
    (ws / "a.txt").write_text("hello world\nline2\n", encoding="utf-8")
    (ws / "data.json").write_text(json.dumps({"a": {"b": [1, 2, {"c": "ok"}]}}), encoding="utf-8")
    digest = hashlib.sha256(b"hello world\nline2\n").hexdigest()
    checks = [
        {"type": "file_exists", "path": "a.txt"},
        {"type": "file_absent", "path": "missing.txt"},
        {"type": "file_contains", "path": "a.txt", "text": "world"},
        {"type": "file_not_contains", "path": "a.txt", "text": "forbidden"},
        {"type": "file_matches", "path": "a.txt", "pattern": r"line\d+"},
        {"type": "file_sha256", "path": "a.txt", "sha256": digest},
        {"type": "file_equals", "path": "a.txt", "content": "hello world\nline2\n"},
        {"type": "json_equals", "path": "data.json", "pointer": "a.b[2].c", "equals": "ok"},
        {"type": "json_equals", "path": "data.json", "pointer": "a.b.1", "equals": 2},
        {
            "type": "command",
            "command": ["python3", "-c", "print('verified')"],
            "stdout_contains": "verified",
        },
    ]
    results = run_checks(checks, ws, {})
    assert all(r["passed"] for r in results), results


def test_checks_fail_with_actionable_details(tmp_path):
    ws = tmp_path
    (ws / "a.txt").write_text("hello", encoding="utf-8")
    (ws / "data.json").write_text('{"x": 1}', encoding="utf-8")
    checks = [
        {"name": "missing", "type": "file_exists", "path": "nope.txt"},
        {"name": "present", "type": "file_absent", "path": "a.txt"},
        {"name": "absent-text", "type": "file_contains", "path": "a.txt", "text": "zzz"},
        {"name": "forbidden-text", "type": "file_not_contains", "path": "a.txt", "text": "hello"},
        {"name": "regex", "type": "file_matches", "path": "a.txt", "pattern": "^bye"},
        {"name": "sha", "type": "file_sha256", "path": "a.txt", "sha256": "0" * 64},
        {"name": "equals", "type": "file_equals", "path": "a.txt", "content": "other"},
        {"name": "json-missing-key", "type": "json_equals", "path": "data.json", "pointer": "y", "equals": 1},
        {"name": "json-value", "type": "json_equals", "path": "data.json", "pointer": "x", "equals": 2},
        {"name": "cmd-exit", "type": "command", "command": ["python3", "-c", "import sys; sys.exit(3)"], "expect_exit": 0},
        {"name": "cmd-expected-exit", "type": "command", "command": ["python3", "-c", "import sys; print('bad'); sys.exit(3)"], "expect_exit": 3, "stdout_contains": "good"},
    ]
    results = run_checks(checks, ws, {})
    assert not any(r["passed"] for r in results)
    by_name = {r["name"]: r for r in results}
    assert "missing" in by_name["missing"]["detail"]
    assert by_name["cmd-exit"]["exit_code"] == 3
    assert "stdout missing" in by_name["cmd-expected-exit"]["detail"]
    assert "exit expected 0, got 3" in by_name["cmd-exit"]["detail"]


def test_path_traversal_and_optional_checks(tmp_path):
    ws = tmp_path / "ws"
    ws.mkdir()
    (tmp_path / "outside.txt").write_text("secret", encoding="utf-8")
    checks = [
        {"name": "escape", "type": "file_exists", "path": "../outside.txt"},
        {"name": "optional", "type": "file_exists", "path": "missing.txt", "required": False},
    ]
    results = run_checks(checks, ws, {})
    assert not results[0]["passed"]
    assert "escapes workspace" in results[0]["detail"]
    assert results[1]["passed"] is False
    assert results[1]["required"] is False
