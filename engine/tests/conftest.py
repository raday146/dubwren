import json
import os
import subprocess
import sys
from collections.abc import Iterator
from typing import Any

import pytest


class StdioEngine:
    """Test client driving `python -m dubwren_engine --stdio` the way core does."""

    def __init__(self, *extra_args: str, env: dict[str, str] | None = None) -> None:
        self.proc = subprocess.Popen(
            [sys.executable, "-m", "dubwren_engine", "--stdio", *extra_args],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env={**os.environ, **(env or {})},
        )

    def send_raw(self, line: str) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(line + "\n")
        self.proc.stdin.flush()

    def read_line(self) -> str:
        assert self.proc.stdout is not None
        return self.proc.stdout.readline()

    def call(self, method: str, req_id: int = 1) -> dict[str, Any]:
        self.send_raw(json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method}))
        return json.loads(self.read_line())

    def close(self) -> tuple[int, str]:
        """Close stdin like core does on quit; return (exit code, captured stderr)."""
        assert self.proc.stdin is not None
        assert self.proc.stdout is not None
        assert self.proc.stderr is not None
        self.proc.stdin.close()
        code = self.proc.wait(timeout=5)
        err = self.proc.stderr.read()
        self.proc.stdout.close()
        self.proc.stderr.close()
        return code, err


@pytest.fixture
def engine() -> Iterator[StdioEngine]:
    eng = StdioEngine()
    yield eng
    if eng.proc.poll() is None:
        eng.proc.kill()
        eng.proc.wait()
    for stream in (eng.proc.stdin, eng.proc.stdout, eng.proc.stderr):
        if stream and not stream.closed:
            stream.close()
