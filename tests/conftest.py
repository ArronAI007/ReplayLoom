import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))


def write_case(case_dir: Path, case: dict, workspace_files: dict[str, str] | None = None) -> Path:
    case_dir.mkdir(parents=True, exist_ok=True)
    ws = case_dir / "workspace"
    ws.mkdir(exist_ok=True)
    for rel, content in (workspace_files or {}).items():
        p = ws / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
    (case_dir / "case.json").write_text(json.dumps(case, indent=2), encoding="utf-8")
    return case_dir


@pytest.fixture
def case_factory(tmp_path):
    counter = {"n": 0}

    def factory(
        *,
        command: list[str] | None = None,
        checks: list[dict] | None = None,
        workspace_files: dict[str, str] | None = None,
        agent: dict | None = None,
        task: dict | None = None,
        case_id: str | None = None,
        ws: dict | None = None,
    ) -> Path:
        counter["n"] += 1
        cid = case_id or f"case-{counter['n']}"
        case = {
            "schema": 1,
            "id": cid,
            "title": f"Test {cid}",
            "task": task or {"prompt": "do the task", "timeout_sec": 30},
            "workspace": ws or {"kind": "files", "dir": "workspace"},
            "agent": agent
            or {"name": "mock", "command": command or ["python3", "-c", "pass", "{prompt}"]},
            "checks": checks
            or [{"name": "exists", "type": "file_exists", "path": "out.txt"}],
        }
        return write_case(tmp_path / cid, case, workspace_files)

    return factory
