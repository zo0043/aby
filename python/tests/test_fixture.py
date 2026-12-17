from __future__ import annotations

import json
from pathlib import Path

import pytest

from aby_data.errors import SnapshotExists
from aby_data.fixture import build_fixture, generate_fixture
from aby_data.hashing import parse_jsonl
from aby_data.snapshot import write_snapshot


def test_fixture_is_reproducible(tmp_path: Path) -> None:
    first, manifest_one = generate_fixture(str(tmp_path / "a"), seed=42, include_sealed=True)
    second, manifest_two = generate_fixture(str(tmp_path / "b"), seed=42, include_sealed=True)
    assert manifest_one["snapshotId"] == manifest_two["snapshotId"]
    assert manifest_one["snapshotId"].startswith("sha256:")
    files_one = sorted(
        str(path.relative_to(first)) for path in Path(first).rglob("*") if path.is_file()
    )
    files_two = sorted(
        str(path.relative_to(second)) for path in Path(second).rglob("*") if path.is_file()
    )
    assert files_one == files_two
    for name in files_one:
        assert (Path(first) / name).read_bytes() == (Path(second) / name).read_bytes()
    third, manifest_three = generate_fixture(str(tmp_path / "c"), seed=43, include_sealed=True)
    assert manifest_three["snapshotId"] != manifest_one["snapshotId"]
    assert (Path(third) / "baseline/bars_5m.jsonl").read_bytes() != (
        Path(first) / "baseline/bars_5m.jsonl"
    ).read_bytes()


def test_fixture_has_48_bars_and_expected_files(tmp_path: Path) -> None:
    out, manifest = generate_fixture(str(tmp_path / "snap"))
    bars = parse_jsonl((Path(out) / "baseline/bars_5m.jsonl").read_text(encoding="utf-8"))
    assert len(bars) == 48
    assert [bar["index"] for bar in bars] == list(range(48))
    assert bars[0]["start"] == "2026-01-05T09:30:00+08:00"
    assert bars[0]["end"] == "2026-01-05T09:35:00+08:00"
    assert bars[23]["end"] == "2026-01-05T11:30:00+08:00"
    assert bars[24]["start"] == "2026-01-05T13:00:00+08:00"
    assert bars[-1]["end"] == "2026-01-05T15:00:00+08:00"
    for bar in bars:
        assert bar["sourceMark"] == "simulated"
        assert bar["availableAt"].endswith("+08:00")
    paths = {entry["path"] for entry in manifest["files"]}
    assert {
        "baseline/bars_5m.jsonl",
        "baseline/daily.jsonl",
        "baseline/calendar.jsonl",
        "stream/news.jsonl",
        "stream/social.jsonl",
        "stream/fundflow.jsonl",
        "baseline/holdings.jsonl",
        "baseline/style_lanes.jsonl",
        "baseline/pcf.json",
        "baseline/nav.json",
        "sealed/outcome_bars_5m.jsonl",
    } == paths
    assert manifest["counts"]["simulated"] > 0
    assert manifest["missing"] == [
        {"dataset": "pcf_weights", "field": "*", "count": 1, "policy": "proxy fallback"},
        {"dataset": "style_lanes", "field": "*", "count": 1, "policy": "null"},
    ]


def test_sealed_is_gated_by_flag(tmp_path: Path) -> None:
    out, manifest = generate_fixture(str(tmp_path / "no-sealed"))
    sealed_path = Path(out) / "sealed/outcome_bars_5m.jsonl"
    assert sealed_path.read_bytes() == b""
    assert manifest["sealed"] == {"paths": [], "scoringAllowed": False}

    out2, manifest2 = generate_fixture(str(tmp_path / "sealed"), include_sealed=True)
    rows = parse_jsonl((Path(out2) / "sealed/outcome_bars_5m.jsonl").read_text(encoding="utf-8"))
    assert len(rows) == 48
    assert manifest2["sealed"]["paths"] == ["sealed/outcome_bars_5m.jsonl"]
    assert manifest2["sealed"]["scoringAllowed"] is False


def test_short_session_fixture_uses_expected_bars(tmp_path: Path) -> None:
    out, manifest = generate_fixture(str(tmp_path / "short"), bars=24)
    rows = parse_jsonl((Path(out) / "baseline/bars_5m.jsonl").read_text(encoding="utf-8"))
    assert len(rows) == 24
    assert manifest["coverage"]["bars_5m"]["expectedBars"] == 24
    from aby_data.snapshot import validate_snapshot

    assert validate_snapshot(out)["snapshotId"] == manifest["snapshotId"]


def test_refuses_overwrite_unless_fixture_force(tmp_path: Path) -> None:
    target = tmp_path / "snap"
    generate_fixture(str(target))
    with pytest.raises(SnapshotExists) as excinfo:
        generate_fixture(str(target))
    assert excinfo.value.exit_code == 2
    # A fixture may be replaced with --force.
    out, manifest = generate_fixture(str(target), force=True, seed=7)
    assert manifest["fixture"]["seed"] == 7
    # A non-fixture directory is never replaced, even with force.
    fake = tmp_path / "not-fixture"
    fake.mkdir()
    (fake / "manifest.json").write_text(json.dumps({"fixture": {"synthetic": False}}), encoding="utf-8")
    with pytest.raises(SnapshotExists):
        generate_fixture(str(fake), force=True)


def test_writer_rejects_directly_supplied_sealed(tmp_path: Path) -> None:
    data = build_fixture(include_sealed=True)
    data.include_sealed = False
    with pytest.raises(Exception) as excinfo:
        write_snapshot(tmp_path / "x", data)
    assert getattr(excinfo.value, "code", "") == "SEALED_DENIED"
