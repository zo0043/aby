from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

PY_ROOT = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).resolve().parent / "fixtures"


def load_fixture(name: str):
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def load_text(name: str) -> str:
    return (FIXTURES / name).read_text(encoding="utf-8")


@pytest.fixture(scope="session")
def fixtures() -> Path:
    return FIXTURES


@pytest.fixture()
def cli():
    def run(*args: str, timeout: int = 120) -> subprocess.CompletedProcess[str]:
        env = dict(os.environ)
        env["PYTHONPATH"] = str(PY_ROOT) + os.pathsep + env.get("PYTHONPATH", "")
        return subprocess.run(
            [sys.executable, "-m", "aby_data", *args],
            cwd=str(PY_ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout,
        )

    return run


def stderr_json(result: subprocess.CompletedProcess[str]) -> dict:
    """Assert stderr is exactly one JSON object and return it."""

    lines = [line for line in result.stderr.splitlines() if line.strip()]
    assert len(lines) == 1, f"expected exactly one stderr JSON line, got: {result.stderr!r}"
    payload = json.loads(lines[0])
    assert "code" in payload and "message" in payload
    return payload
