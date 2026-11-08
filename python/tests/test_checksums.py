from __future__ import annotations

import json
from pathlib import Path

import pytest

from aby_data.errors import ChecksumMismatch, ManifestInvalid
from aby_data.fixture import generate_fixture
from aby_data.snapshot import validate_snapshot


def test_tampered_data_file_is_detected(tmp_path: Path) -> None:
    out, _ = generate_fixture(str(tmp_path / "snap"))
    target = Path(out) / "stream/news.jsonl"
    target.write_text(target.read_text(encoding="utf-8") + "{}\n", encoding="utf-8")
    with pytest.raises(ChecksumMismatch) as excinfo:
        validate_snapshot(out)
    assert excinfo.value.exit_code == 2
    assert excinfo.value.details["path"] == "stream/news.jsonl"


def test_tampered_manifest_snapshot_id_is_detected(tmp_path: Path) -> None:
    out, _ = generate_fixture(str(tmp_path / "snap"))
    manifest_path = Path(out) / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["snapshotId"] = "sha256:" + "0" * 64
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    with pytest.raises(ChecksumMismatch):
        validate_snapshot(out)


def test_missing_checksum_entry_is_detected(tmp_path: Path) -> None:
    out, _ = generate_fixture(str(tmp_path / "snap"))
    checksums = Path(out) / "checksums.sha256"
    lines = [line for line in checksums.read_text(encoding="utf-8").splitlines() if "manifest.json" not in line]
    checksums.write_text("\n".join(lines) + "\n", encoding="utf-8")
    with pytest.raises(ChecksumMismatch) as excinfo:
        validate_snapshot(out)
    assert "manifest.json" in excinfo.value.details["missing"]


def test_unlisted_extra_file_is_detected(tmp_path: Path) -> None:
    out, _ = generate_fixture(str(tmp_path / "snap"))
    (Path(out) / "stream" / "extra.jsonl").write_text("{}\n", encoding="utf-8")
    with pytest.raises(ChecksumMismatch) as excinfo:
        validate_snapshot(out)
    assert excinfo.value.details["path"] == "stream/extra.jsonl"


def test_row_count_mismatch_is_detected(tmp_path: Path) -> None:
    out, _ = generate_fixture(str(tmp_path / "snap"))
    manifest_path = Path(out) / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    target = next(entry for entry in manifest["files"] if entry["path"] == "stream/news.jsonl")
    target["rows"] += 1
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    checksums_path = Path(out) / "checksums.sha256"
    from aby_data.hashing import sha256_file

    lines = []
    for line in checksums_path.read_text(encoding="utf-8").splitlines():
        digest, _, rel = line.partition("  ")
        if rel == "manifest.json":
            digest = sha256_file(manifest_path)
        lines.append(f"{digest}  {rel}")
    checksums_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    with pytest.raises(ManifestInvalid) as excinfo:
        validate_snapshot(out)
    assert excinfo.value.details["path"] == "stream/news.jsonl"


def test_partial_snapshot_is_explicit(tmp_path: Path) -> None:
    from aby_data.adapters.baostock import clean_calendar
    from aby_data.snapshot import SnapshotData, write_snapshot

    data = SnapshotData(
        symbol="510300",
        replay_date="2026-01-06",
        baseline_trade_date="2026-01-05",
        baseline_as_of="2026-01-05T15:00:00+08:00",
        readiness_as_of="2026-01-06T09:15:00+08:00",
        created_at="2026-01-06T16:00:00+08:00",
        bars=[],
        daily=[],
        calendar=clean_calendar([{"calendar_date": "2026-01-05", "is_trading_day": "1"}]),
        news=[],
        social=[],
        fundflow=[],
        holdings=[],
        missing=[],
        expected_bars=48,
    )
    out, manifest = write_snapshot(tmp_path / "partial", data, allow_partial=True)
    assert manifest["readiness"]["market"]["state"] == "missing"
    datasets = {entry["dataset"] for entry in manifest["missing"]}
    assert {"bars_5m", "bars_daily", "news", "sentiment", "moneyflow"} <= datasets
    summary = validate_snapshot(out)
    assert summary["ok"] is True
    assert summary["readiness"]["market"]["state"] == "missing"


def test_writer_rejects_47_bars(tmp_path: Path) -> None:
    from aby_data.errors import CoverageInvalid
    from aby_data.fixture import build_fixture
    from aby_data.snapshot import write_snapshot

    data = build_fixture()
    data.bars = data.bars[:-1]
    with pytest.raises(CoverageInvalid) as excinfo:
        write_snapshot(tmp_path / "short", data)
    assert excinfo.value.details == {"expected": 48, "actual": 47}
    assert not (tmp_path / "short").exists()


def test_validator_rejects_coverage_mismatch(tmp_path: Path) -> None:
    from aby_data.errors import CoverageInvalid
    from aby_data.hashing import sha256_file

    out, _ = generate_fixture(str(tmp_path / "snap"))
    manifest_path = Path(out) / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["coverage"]["bars_5m"]["expectedBars"] = 47
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    checksums_path = Path(out) / "checksums.sha256"
    lines = []
    for line in checksums_path.read_text(encoding="utf-8").splitlines():
        digest, _, rel = line.partition("  ")
        if rel == "manifest.json":
            digest = sha256_file(manifest_path)
        lines.append(f"{digest}  {rel}")
    checksums_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    with pytest.raises(CoverageInvalid) as excinfo:
        validate_snapshot(out)
    assert excinfo.value.details == {"expected": 47, "actual": 48}
