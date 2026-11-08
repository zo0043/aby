from __future__ import annotations

import json
from pathlib import Path

from aby_data.fixture import build_fixture, generate_fixture
from aby_data.hashing import parse_jsonl, sha256_file
from aby_data.snapshot import (
    FILE_SPECS,
    compute_checksum,
    compute_snapshot_id,
    load_manifest,
    validate_snapshot,
)


def test_manifest_matches_typescript_shape(tmp_path: Path) -> None:
    out, manifest = generate_fixture(str(tmp_path / "snap"))
    raw = json.loads((Path(out) / "manifest.json").read_text(encoding="utf-8"))
    # Required by packages/data/src/snapshot.ts validateManifest (camelCase).
    for key in (
        "snapshotId",
        "replayDate",
        "baselineTradeDate",
        "baselineAsOf",
        "readinessAsOf",
        "sources",
        "coverage",
        "files",
        "counts",
        "missing",
        "versions",
        "compat",
        "readiness",
    ):
        assert raw.get(key) is not None, key
    # The design's snake_case sketch must not leak into the JSON.
    for key in ("snapshot_id", "replay_date", "baseline_as_of", "schema_version"):
        assert key not in raw
    assert set(raw["readiness"]) == {
        "market",
        "weights",
        "moneyflow",
        "holdings_proxy",
        "news",
        "sentiment",
    }
    assert raw["market"] == {"symbols": ["510300"], "indexCode": "000300", "timezone": "Asia/Shanghai"}
    assert raw["sealed"]["scoringAllowed"] is False
    assert raw["fixture"] == {
        "synthetic": True,
        "seed": 42,
        "generator": "aby_data.fixture@0.1.0",
        "bars": 48,
    }
    assert raw["checksum"].startswith("sha256:")


def test_snapshot_id_is_deterministic_and_ignores_created_at(tmp_path: Path) -> None:
    data = build_fixture()
    files_one = [
        {"path": spec[0], "sha256": "0" * 64} for spec in FILE_SPECS
    ]
    first = compute_snapshot_id(
        schema_version="1.0.0",
        dataset_version="1.0.0",
        replay_date=data.replay_date,
        baseline_as_of=data.baseline_as_of,
        files=list(reversed(files_one)),
    )
    second = compute_snapshot_id(
        schema_version="1.0.0",
        dataset_version="1.0.0",
        replay_date=data.replay_date,
        baseline_as_of=data.baseline_as_of,
        files=files_one,
    )
    assert first == second
    # created_at is not part of the identity: changing it changes nothing.
    out_a, manifest_a = generate_fixture(str(tmp_path / "a"))
    out_b, manifest_b = generate_fixture(str(tmp_path / "b"))
    assert manifest_a["snapshotId"] == manifest_b["snapshotId"]
    changed = dict(manifest_a)
    changed["createdAt"] = "2030-01-01T00:00:00+08:00"
    assert compute_snapshot_id(
        schema_version=changed["schemaVersion"],
        dataset_version=changed["datasetVersion"],
        replay_date=changed["replayDate"],
        baseline_as_of=changed["baselineAsOf"],
        files=changed["files"],
    ) == manifest_a["snapshotId"]


def test_manifest_counts_and_checksum_fields(tmp_path: Path) -> None:
    out, manifest = generate_fixture(str(tmp_path / "snap"), include_sealed=True)
    assert manifest["checksum"] == compute_checksum(manifest["snapshotId"], manifest["files"])
    bars = parse_jsonl((Path(out) / "baseline/bars_5m.jsonl").read_text(encoding="utf-8"))
    assert manifest["counts"]["byDataset"]["bars_5m"] == {
        "real": 0,
        "proxy": 0,
        "simulated": len(bars),
    }
    assert manifest["counts"]["proxy"] == 1  # holding proxy
    assert manifest["counts"]["simulated"] == (48 + 1 + 10 + 4 + 3 + 2 + 48)
    for entry in manifest["files"]:
        assert entry["sha256"] == sha256_file(Path(out) / entry["path"])
        assert len(entry["sha256"]) == 64
    summary = validate_snapshot(out)
    assert summary["ok"] is True
    assert summary["snapshotId"] == manifest["snapshotId"]


def test_manifest_command_reports_sealed_paths_only(tmp_path: Path) -> None:
    out, manifest = generate_fixture(str(tmp_path / "snap"), include_sealed=True)
    loaded = load_manifest(out)
    assert loaded["sealed"]["paths"] == ["sealed/outcome_bars_5m.jsonl"]
    assert all("records" not in entry for entry in loaded["files"])
