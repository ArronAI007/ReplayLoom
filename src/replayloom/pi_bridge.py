"""`replayloom-pi-agent`: launch the Pi coding agent SDK runner.

The actual agent integration lives in ``agent/pi_runner.mjs`` and uses
``@earendil-works/pi-coding-agent``'s SDK directly. This tiny launcher finds
Node and the runner script, then hands the process over to it.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

DEFAULT_RUNNER = Path(__file__).resolve().parent / "agent" / "pi_runner.mjs"


def runner_path() -> Path:
    override = os.environ.get("REPLAYLOOM_PI_RUNNER")
    if override:
        return Path(override).expanduser().resolve()
    return DEFAULT_RUNNER


def _find_node() -> str | None:
    node_name = os.environ.get("REPLAYLOOM_NODE", "node")
    if os.sep in node_name or (os.altsep and os.altsep in node_name):
        candidate = Path(node_name).expanduser()
        return str(candidate) if candidate.is_file() else shutil.which(node_name)
    return shutil.which(node_name)


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    runner = runner_path()
    if not runner.is_file():
        print(f"replayloom-pi-agent: runner script not found: {runner}", file=sys.stderr)
        return 2
    node = _find_node()
    if not node:
        print(
            "replayloom-pi-agent: Node.js not found (requires Node.js >= 22.19 for "
            "@earendil-works/pi-coding-agent). Install Node or set REPLAYLOOM_NODE.",
            file=sys.stderr,
        )
        return 127

    command = [node, str(runner), *args]
    if os.name == "posix":
        # Replace this process so signals and process-group timeouts hit Node directly.
        os.execv(node, command)
    return subprocess.run(command, check=False).returncode


if __name__ == "__main__":
    raise SystemExit(main())
