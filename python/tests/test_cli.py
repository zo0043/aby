from __future__ import annotations

import json
from pathlib import Path

from tests.conftest import stderr_json


def test_fixture_cli_success_outputs_one_json_object(cli, tmp_path: Path) -> None:
    out = tmp_path / "snap"
    result = cli(
        "fixture",
        "--symbol",
        "510300",
        "--replay-date",
        "2026-01-06",
        "--baseline-date",
        "2026-01-05",
        "--seed",
        "42",
        "--bars",
        "48",
        "--format",
        "jsonl",
        "--out",
        str(out),
        "--include-sealed",
    )
    assert result.returncode == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["ok"] is True
    assert payload["command"] == "fixture"
    assert payload["snapshotId"].startswith("sha256:")
    assert payload["sealed"]["paths"] == ["sealed/outcome_bars_5m.jsonl"]
    assert (out / "manifest.json").is_file()
    # stdout is a single JSON object as well.
    assert len(result.stdout.strip().splitlines()) == 1


def test_fixture_reproducible_across_processes(cli, tmp_path: Path) -> None:
    one = cli("fixture", "--out", str(tmp_path / "a"))
    two = cli("fixture", "--out", str(tmp_path / "b"))
    assert one.returncode == 0 and two.returncode == 0
    assert json.loads(one.stdout)["snapshotId"] == json.loads(two.stdout)["snapshotId"]


def test_existing_directory_is_refused_with_json_error(cli, tmp_path: Path) -> None:
    out = tmp_path / "snap"
    assert cli("fixture", "--out", str(out)).returncode == 0
    result = cli("fixture", "--out", str(out))
    assert result.returncode == 2
    payload = stderr_json(result)
    assert payload["code"] == "SNAPSHOT_EXISTS"
    assert payload["details"]["path"] == str(out.resolve())


def test_force_only_for_fixture_and_format_guard(cli, tmp_path: Path) -> None:
    out = tmp_path / "snap"
    assert cli("fixture", "--out", str(out)).returncode == 0
    forced = cli("fixture", "--out", str(out), "--force", "--seed", "7")
    assert forced.returncode == 0
    assert json.loads(forced.stdout)["seed"] == 7

    parquet = cli("fixture", "--out", str(tmp_path / "p"), "--format", "parquet")
    assert parquet.returncode == 4
    assert stderr_json(parquet)["code"] == "UNSUPPORTED_FORMAT"


def test_argument_errors_are_json_with_exit_2(cli) -> None:
    missing = cli("fixture")
    assert missing.returncode == 2
    assert stderr_json(missing)["code"] == "ARGUMENT_INVALID"

    bad_date = cli("fixture", "--out", "/tmp/aby-never", "--replay-date", "not-a-date")
    assert bad_date.returncode == 2
    payload = stderr_json(bad_date)
    assert payload["code"] == "ARGUMENT_INVALID"


def test_validate_and_manifest_commands(cli, tmp_path: Path) -> None:
    out = tmp_path / "snap"
    assert cli("fixture", "--out", str(out)).returncode == 0
    validated = cli("validate", str(out))
    assert validated.returncode == 0
    summary = json.loads(validated.stdout)
    assert summary["ok"] is True
    assert summary["overall"] in {"ready", "degraded", "blocked"}

    manifest = cli("manifest", str(out))
    assert manifest.returncode == 0
    payload = json.loads(manifest.stdout)
    assert payload["snapshotId"] == summary["snapshotId"]
    assert payload["sealed"]["scoringAllowed"] is False
    assert "versions" in payload and "compat" in payload

    missing = cli("validate", str(tmp_path / "nope"))
    assert missing.returncode == 2
    assert stderr_json(missing)["code"] == "SNAPSHOT_NOT_FOUND"

    (out / "stream/news.jsonl").write_text("{}\n", encoding="utf-8")
    tampered = cli("validate", str(out))
    assert tampered.returncode == 2
    assert stderr_json(tampered)["code"] == "CHECKSUM_MISMATCH"


def test_refresh_never_runs_against_live_sources_in_tests(cli) -> None:
    # Argument validation fails before any adapter import / network call.
    result = cli("refresh", "--replay-date", "2026-13-40", "--out", "/tmp/aby-never")
    assert result.returncode == 2
    assert stderr_json(result)["code"] == "ARGUMENT_INVALID"
