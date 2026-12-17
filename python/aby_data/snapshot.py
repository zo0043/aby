"""Immutable snapshot writer and validator.

Layout and manifest keys intentionally mirror ``packages/data/src/snapshot.ts``
(camelCase JSON), *not* the snake_case sketch in data-design section 2, because
``loadSnapshot`` is the consumer.

Overwrite policy
----------------
A new snapshot is assembled in a hidden sibling directory, validated, and then
atomically renamed into place. An existing output directory is **never**
reused: ``write_snapshot`` raises ``SNAPSHOT_EXISTS``. Only the ``fixture``
command may pass ``--force`` and it will replace a directory only when the
existing manifest declares ``fixture.synthetic == true``; everything else is
refused. ``refresh`` has no force flag at all.
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

from . import readiness as readiness_mod
from .errors import (
    ChecksumMismatch,
    CoverageInvalid,
    DataMissing,
    ManifestInvalid,
    SchemaInvalid,
    SealedDenied,
    SnapshotExists,
    SnapshotNotFound,
)
from .hashing import canonical_json, count_lines, json_bytes, jsonl_bytes, sha256_file, sha256_hex
from .timeutil import normalize_date

MANIFEST_VERSION = 1
SCHEMA_VERSION = "1.0.0"
DATASET_VERSION = "1.0.0"

#: Fixed file order, identical to packages/data/src/snapshot.ts plus the
#: exchange calendar, which the TS loader ignores but the design requires.
FILE_SPECS: tuple[tuple[str, str, str, str], ...] = (
    ("baseline/bars_5m.jsonl", "jsonl", "bar_5m@1.0.0", "baseline"),
    ("baseline/daily.jsonl", "jsonl", "daily_bar@1.0.0", "baseline"),
    ("baseline/calendar.jsonl", "jsonl", "calendar@1.0.0", "baseline"),
    ("stream/news.jsonl", "jsonl", "news@1.0.0", "stream"),
    ("stream/social.jsonl", "jsonl", "social_digest@1.0.0", "stream"),
    ("stream/fundflow.jsonl", "jsonl", "fund_flow@1.0.0", "stream"),
    ("baseline/holdings.jsonl", "jsonl", "holding_proxy@1.0.0", "baseline"),
    ("baseline/style_lanes.jsonl", "jsonl", "style_lane@1.0.0", "baseline"),
    ("baseline/pcf.json", "json", "pcf@1.0.0", "baseline"),
    ("baseline/nav.json", "json", "etf_nav@1.0.0", "baseline"),
    ("sealed/outcome_bars_5m.jsonl", "jsonl", "bar_5m@1.0.0", "sealed"),
)

COUNTED_PATHS = {
    "baseline/bars_5m.jsonl",
    "baseline/daily.jsonl",
    "baseline/calendar.jsonl",
    "stream/news.jsonl",
    "stream/social.jsonl",
    "stream/fundflow.jsonl",
    "baseline/holdings.jsonl",
    "baseline/style_lanes.jsonl",
    "sealed/outcome_bars_5m.jsonl",
}

REQUIRED_MANIFEST_FIELDS = (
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
)

READINESS_KEYS = set(readiness_mod.CATEGORY_KEYS)
VALID_STATES = {"ready", "degraded", "stale", "missing"}


@dataclass
class SnapshotData:
    """Everything needed to materialize one immutable snapshot directory."""

    symbol: str
    replay_date: str
    baseline_trade_date: str
    baseline_as_of: str
    readiness_as_of: str
    created_at: str
    bars: list[dict[str, Any]] = field(default_factory=list)
    daily: list[dict[str, Any]] = field(default_factory=list)
    calendar: list[dict[str, Any]] = field(default_factory=list)
    news: list[dict[str, Any]] = field(default_factory=list)
    social: list[dict[str, Any]] = field(default_factory=list)
    fundflow: list[dict[str, Any]] = field(default_factory=list)
    holdings: list[dict[str, Any]] = field(default_factory=list)
    style_lanes: list[dict[str, Any]] = field(default_factory=list)
    pcf: dict[str, Any] | None = None
    nav: dict[str, Any] | None = None
    sealed_bars: list[dict[str, Any]] = field(default_factory=list)
    include_sealed: bool = False
    synthetic: bool = True
    seed: int | None = None
    sources: list[dict[str, Any]] = field(default_factory=list)
    versions: dict[str, str] = field(
        default_factory=lambda: {
            "engine": "0.1.0",
            "features": "feat-1.0.0",
            "parameters": "psy-2026.02",
            "agents": "roster-30",
        }
    )
    compat: dict[str, str] = field(
        default_factory=lambda: {"engineMin": "0.1.0", "featuresMin": "feat-1.0.0"}
    )
    parameters: dict[str, str] = field(
        default_factory=lambda: {"path": "config/psychology.json", "sha256": ""}
    )
    missing: list[dict[str, Any]] = field(default_factory=list)
    index_code: str | None = None
    expected_bars: int = 48
    generator: dict[str, Any] = field(
        default_factory=lambda: {"name": "aby_data", "version": "0.1.0", "python": "3"}
    )
    coverage_lag_days: int = 0

    def __post_init__(self) -> None:
        self.replay_date = normalize_date(self.replay_date)
        self.baseline_trade_date = normalize_date(self.baseline_trade_date)


# --------------------------------------------------------------------------- #
# Deterministic identity
# --------------------------------------------------------------------------- #


def compute_snapshot_id(
    *,
    schema_version: str,
    dataset_version: str,
    replay_date: str,
    baseline_as_of: str,
    files: Iterable[dict[str, Any]],
) -> str:
    """SHA-256 over schema+dataset+date+baseline_as_of+sorted file hashes.

    Deliberately excludes ``createdAt`` (and the seed) so that the same
    content always yields the same id, which is what makes fixtures
    reproducible.
    """

    payload = {
        "schemaVersion": schema_version,
        "datasetVersion": dataset_version,
        "replayDate": replay_date,
        "baselineAsOf": baseline_as_of,
        "files": [
            {"path": entry["path"], "sha256": entry["sha256"]}
            for entry in sorted(files, key=lambda entry: entry["path"])
        ],
    }
    return "sha256:" + sha256_hex(canonical_json(payload))


def compute_checksum(snapshot_id: str, files: list[dict[str, Any]]) -> str:
    return "sha256:" + sha256_hex(canonical_json({"snapshotId": snapshot_id, "files": files}))


# --------------------------------------------------------------------------- #
# Manifest assembly
# --------------------------------------------------------------------------- #


def _json_row_count(path: str, value: Any) -> int:
    if path.endswith("pcf.json"):
        return len(value.get("constituents") or []) if isinstance(value, dict) else 0
    if path.endswith("nav.json"):
        return 1 if isinstance(value, dict) else 0
    return 1 if value is not None else 0


def _content_for(data: SnapshotData) -> dict[str, bytes]:
    sealed = data.sealed_bars if data.include_sealed else []
    if data.sealed_bars and not data.include_sealed:
        raise SealedDenied(
            "sealed bars supplied without include_sealed",
            details={"hint": "pass --include-sealed to write outcome files"},
        )
    return {
        "baseline/bars_5m.jsonl": jsonl_bytes(data.bars),
        "baseline/daily.jsonl": jsonl_bytes(data.daily),
        "baseline/calendar.jsonl": jsonl_bytes(data.calendar),
        "stream/news.jsonl": jsonl_bytes(data.news),
        "stream/social.jsonl": jsonl_bytes(data.social),
        "stream/fundflow.jsonl": jsonl_bytes(data.fundflow),
        "baseline/holdings.jsonl": jsonl_bytes(data.holdings),
        "baseline/style_lanes.jsonl": jsonl_bytes(data.style_lanes),
        "baseline/pcf.json": json_bytes(data.pcf, pretty=True),
        "baseline/nav.json": json_bytes(data.nav, pretty=True),
        "sealed/outcome_bars_5m.jsonl": jsonl_bytes(sealed),
    }


def _file_entries(data: SnapshotData) -> tuple[list[dict[str, Any]], dict[str, bytes]]:
    contents = _content_for(data)
    wrapped = data.pcf if isinstance(data.pcf, dict) else None
    nav = data.nav if isinstance(data.nav, dict) else None
    entries: list[dict[str, Any]] = []
    for path, fmt, schema, visibility in FILE_SPECS:
        blob = contents[path]
        if fmt == "jsonl":
            rows = count_lines(blob)
        else:
            value = wrapped if path.endswith("pcf.json") else nav
            rows = _json_row_count(path, value)
        entries.append(
            {
                "path": path,
                "format": fmt,
                "rows": rows,
                "bytes": len(blob),
                "sha256": sha256_hex(blob),
                "schema": schema,
                "visibility": visibility,
            }
        )
    return entries, contents


def _count_records(data: SnapshotData) -> dict[str, Any]:
    datasets = {
        "bars_5m": data.bars,
        "bars_daily": data.daily,
        "calendar": data.calendar,
        "news": data.news,
        "social": data.social,
        "fundflow": data.fundflow,
        "holdings": data.holdings,
        "style_lanes": data.style_lanes,
        "sealed": data.sealed_bars if data.include_sealed else [],
    }
    totals = {"real": 0, "proxy": 0, "simulated": 0}
    by_dataset: dict[str, dict[str, int]] = {}
    for name, records in datasets.items():
        bucket = {"real": 0, "proxy": 0, "simulated": 0}
        for record in records:
            mark = record.get("sourceMark", "simulated")
            if mark not in bucket:
                raise SchemaInvalid(
                    f"record in {name} has invalid sourceMark {mark!r}",
                    details={"dataset": name},
                )
            bucket[mark] += 1
            totals[mark] += 1
        by_dataset[name] = bucket
    return {**totals, "byDataset": by_dataset}


def _aggregate_missing(data: SnapshotData, allow_partial: bool) -> list[dict[str, Any]]:
    explicit = [dict(entry) for entry in data.missing]
    keys = {(entry.get("dataset"), entry.get("field")) for entry in explicit}

    def add(dataset: str, policy: str = "null") -> None:
        key = (dataset, "*")
        if key not in keys:
            explicit.append({"dataset": dataset, "field": "*", "count": 1, "policy": policy})
            keys.add(key)

    hard = {
        "bars_5m": data.bars,
        "bars_daily": data.daily,
        "calendar": data.calendar,
    }
    optional = {
        "news": data.news,
        "sentiment": data.social,
        "moneyflow": data.fundflow,
        "holdings_proxy": data.holdings,
        "style_lanes": data.style_lanes,
        "etf_nav": data.nav,
    }
    missing_hard = [name for name, value in hard.items() if not value]
    if missing_hard:
        if not allow_partial:
            raise DataMissing(
                "snapshot is missing market data the engine cannot run without",
                details={"missingDatasets": missing_hard},
            )
        for name in missing_hard:
            add(name)
    # Optional channels are recorded as gaps whether or not --partial was passed:
    # an absent sentiment digest is a fact about the source, not a half-written snapshot.
    for name, value in optional.items():
        if not value:
            add(name)

    record_missing: dict[str, int] = {}
    for name, records in (
        ("bars_5m", data.bars),
        ("bars_daily", data.daily),
        ("news", data.news),
        ("moneyflow", data.fundflow),
        ("holdings_proxy", data.holdings),
    ):
        count = sum(1 for record in records if record.get("missingFields"))
        if count:
            record_missing[name] = count
    for name, count in record_missing.items():
        key = (name, "*")
        if key not in keys:
            explicit.append({"dataset": name, "field": "*", "count": count, "policy": "null"})
            keys.add(key)
    return sorted(explicit, key=lambda entry: (str(entry.get("dataset")), str(entry.get("field"))))


def _build_manifest(data: SnapshotData, entries: list[dict[str, Any]], *, allow_partial: bool) -> dict[str, Any]:
    readiness = readiness_mod.build_readiness(
        as_of=data.readiness_as_of,
        bars=data.bars,
        daily=data.daily,
        news=data.news,
        social=data.social,
        fundflow=data.fundflow,
        holdings=data.holdings,
        pcf=data.pcf,
        expected_bars=data.expected_bars,
        default_mark="simulated" if data.synthetic else "real",
    )
    bar_mark = data.bars[-1].get("sourceMark", "simulated") if data.bars else "simulated"
    coverage: dict[str, Any] = {
        "bars_5m": {
            "from": data.baseline_trade_date,
            "to": data.replay_date,
            "fetchedAt": data.created_at,
            "lagDays": data.coverage_lag_days,
            "source": bar_mark,
            "expectedBars": data.expected_bars,
        }
    }
    sealed_paths = ["sealed/outcome_bars_5m.jsonl"] if data.include_sealed else []
    sealed_rows = data.sealed_bars if data.include_sealed else []
    # Sealed rows that were generated rather than observed are not truth: a
    # fixture day can be replayed but must never be counted in the accuracy score.
    scoring_allowed = bool(sealed_rows) and all(
        str(row.get("sourceMark")) == "real" for row in sealed_rows
    )
    manifest: dict[str, Any] = {
        "manifestVersion": MANIFEST_VERSION,
        "schemaVersion": SCHEMA_VERSION,
        "datasetVersion": DATASET_VERSION,
        "snapshotId": "",
        "createdAt": data.created_at,
        "generator": data.generator,
        "market": {
            "symbols": [data.symbol],
            "indexCode": data.index_code,
            "timezone": "Asia/Shanghai",
        },
        "replayDate": data.replay_date,
        "baselineTradeDate": data.baseline_trade_date,
        "baselineAsOf": data.baseline_as_of,
        "readinessAsOf": data.readiness_as_of,
        "sources": data.sources,
        "coverage": coverage,
        "files": entries,
        "counts": _count_records(data),
        "missing": _aggregate_missing(data, allow_partial),
        "versions": data.versions,
        "parameters": data.parameters,
        "compat": data.compat,
        "readiness": readiness,
        "processThresholds": {
            "limitUpCountMax": 10,
            "volatilityRatioMin": 0.5,
            "volatilityRatioMax": 2,
        },
        "flatBand": 0.002,
        "sealed": {"paths": sealed_paths, "scoringAllowed": scoring_allowed},
    }
    if data.synthetic:
        fixture: dict[str, Any] = {
            "synthetic": True,
            "seed": data.seed,
            "generator": "aby_data.fixture@0.1.0",
            "bars": data.expected_bars,
        }
        manifest["fixture"] = fixture
    manifest["snapshotId"] = compute_snapshot_id(
        schema_version=SCHEMA_VERSION,
        dataset_version=DATASET_VERSION,
        replay_date=data.replay_date,
        baseline_as_of=data.baseline_as_of,
        files=entries,
    )
    manifest["checksum"] = compute_checksum(manifest["snapshotId"], entries)
    return manifest


# --------------------------------------------------------------------------- #
# Writing
# --------------------------------------------------------------------------- #


def _check_bar_coverage(data: SnapshotData) -> None:
    if not data.bars:
        return
    count = len(data.bars)
    if count not in (data.expected_bars, 0):
        raise CoverageInvalid(
            f"expected {data.expected_bars} 5m bars, got {count}",
            details={"expected": data.expected_bars, "actual": count},
        )
    indices = sorted(int(bar.get("index", -1)) for bar in data.bars)
    if indices != list(range(count)):
        raise CoverageInvalid(
            "5m bar indices are not contiguous from 0",
            details={"expected": list(range(count)), "actual": indices},
        )
    ends = [bar.get("end") for bar in data.bars]
    if len(set(ends)) != len(ends):
        from .errors import DuplicateBars

        raise DuplicateBars("duplicate bar end timestamps", details={"count": len(ends) - len(set(ends))})


def _write_files(target: Path, contents: dict[str, bytes], manifest: dict[str, Any]) -> None:
    for path, blob in contents.items():
        destination = target / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(blob)
    (target / "manifest.json").write_bytes(json_bytes(manifest, pretty=True))
    lines = []
    for path in sorted(list(contents) + ["manifest.json"]):
        lines.append(f"{sha256_file(target / path)}  {path}")
    (target / "checksums.sha256").write_text("\n".join(lines) + "\n", encoding="utf-8")


def _existing_is_fixture(directory: Path) -> bool:
    try:
        manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    fixture = manifest.get("fixture")
    return bool(isinstance(fixture, dict) and fixture.get("synthetic") is True)


def write_snapshot(
    out_dir: str | Path,
    data: SnapshotData,
    *,
    allow_partial: bool = False,
    force: bool = False,
    fixture: bool = False,
) -> tuple[Path, dict[str, Any]]:
    """Write and validate one snapshot directory; return ``(dir, manifest)``."""

    if data.replay_date <= data.baseline_trade_date:
        raise SchemaInvalid(
            "replayDate must be after baselineTradeDate",
            details={
                "replayDate": data.replay_date,
                "baselineTradeDate": data.baseline_trade_date,
            },
        )
    _check_bar_coverage(data)

    entries, contents = _file_entries(data)
    manifest = _build_manifest(data, entries, allow_partial=allow_partial)

    out = Path(out_dir).expanduser().resolve()
    exists = out.exists()
    if exists and not force:
        raise SnapshotExists(
            f"snapshot directory already exists: {out}",
            details={"path": str(out), "hint": "snapshots are immutable; choose a new --out"},
        )
    if exists and force and not fixture:
        raise SnapshotExists(
            "refusing to overwrite: --force is only allowed for fixture snapshots",
            details={"path": str(out)},
        )
    if exists and force and fixture and not _existing_is_fixture(out):
        raise SnapshotExists(
            "refusing to overwrite a non-fixture snapshot with --force",
            details={"path": str(out)},
        )

    out.parent.mkdir(parents=True, exist_ok=True)
    temp = Path(tempfile.mkdtemp(prefix=f".{out.name}.tmp-", dir=str(out.parent)))
    backup: Path | None = None
    try:
        _write_files(temp, contents, manifest)
        validate_snapshot(temp, expected_bars=data.expected_bars)
        if exists:
            backup = Path(tempfile.mkdtemp(prefix=f".{out.name}.old-", dir=str(out.parent)))
            backup.rmdir()
            os.replace(out, backup)
        os.replace(temp, out)
        if backup is not None:
            shutil.rmtree(backup, ignore_errors=True)
    except Exception:
        shutil.rmtree(temp, ignore_errors=True)
        if backup is not None and backup.exists() and not out.exists():
            os.replace(backup, out)
        raise
    return out, manifest


# --------------------------------------------------------------------------- #
# Validation
# --------------------------------------------------------------------------- #

_CHECKSUM_LINE = 64
_TIME_KEYS = ("availableAt", "asOf", "start", "end", "publishedAt")


def _load_checksums(path: Path) -> dict[str, str]:
    text = path.read_text(encoding="utf-8")
    entries: dict[str, str] = {}
    for line in text.splitlines():
        if not line.strip():
            continue
        digest, _, rel = line.partition("  ")
        if len(digest) != _CHECKSUM_LINE or not rel:
            raise ManifestInvalid(
                "malformed checksums.sha256 line",
                details={"line": line[:120]},
            )
        if rel in entries:
            raise ManifestInvalid("duplicate path in checksums.sha256", details={"path": rel})
        entries[rel] = digest
    if not entries:
        raise ManifestInvalid("checksums.sha256 is empty")
    return entries


def _safe_join(root: Path, rel: str) -> Path:
    candidate = (root / rel).resolve()
    if root != candidate and root not in candidate.parents:
        raise ManifestInvalid("snapshot file escapes the snapshot directory", details={"path": rel})
    return candidate


def _record_rows(path: str, blob: bytes) -> int:
    if path.endswith(".jsonl"):
        return count_lines(blob)
    value = json.loads(blob.decode("utf-8")) if blob.strip() else None
    return _json_row_count(path, value)


def _count_from_files(root: Path, manifest: dict[str, Any]) -> dict[str, Any]:
    totals = {"real": 0, "proxy": 0, "simulated": 0}
    by_dataset: dict[str, dict[str, int]] = {}
    dataset_for_path = {
        "baseline/bars_5m.jsonl": "bars_5m",
        "baseline/daily.jsonl": "bars_daily",
        "baseline/calendar.jsonl": "calendar",
        "stream/news.jsonl": "news",
        "stream/social.jsonl": "social",
        "stream/fundflow.jsonl": "fundflow",
        "baseline/holdings.jsonl": "holdings",
        "baseline/style_lanes.jsonl": "style_lanes",
        "sealed/outcome_bars_5m.jsonl": "sealed",
    }
    for entry in manifest["files"]:
        path = entry["path"]
        if path not in COUNTED_PATHS:
            continue
        records = [
            json.loads(line)
            for line in (root / path).read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        name = dataset_for_path[path]
        bucket = {"real": 0, "proxy": 0, "simulated": 0}
        for record in records:
            mark = record.get("sourceMark", "simulated")
            if mark not in bucket:
                raise ManifestInvalid(
                    "record has invalid sourceMark",
                    details={"path": path, "sourceMark": mark},
                )
            bucket[mark] += 1
            totals[mark] += 1
        by_dataset[name] = bucket
    return {**totals, "byDataset": by_dataset}


def validate_snapshot(
    snapshot_dir: str | Path,
    *,
    expected_bars: int | None = None,
) -> dict[str, Any]:
    """Verify checksums, schemas, counts, coverage and sealed gating.

    Returns a JSON-serializable summary. Raises a typed :class:`AbyError`.
    """

    root = Path(snapshot_dir).expanduser().resolve()
    if not root.is_dir():
        raise SnapshotNotFound(
            f"snapshot directory not found: {root}", details={"path": str(root)}
        )
    manifest_path = root / "manifest.json"
    if not manifest_path.is_file():
        raise ManifestInvalid(
            f"manifest.json not found in {root}", details={"path": str(manifest_path)}
        )
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise ManifestInvalid("manifest.json is not valid JSON", details={"error": str(exc)}) from exc
    if not isinstance(manifest, dict):
        raise ManifestInvalid("manifest.json must be an object")

    for key in REQUIRED_MANIFEST_FIELDS:
        if manifest.get(key) is None:
            raise ManifestInvalid(f"manifest is missing required field: {key}", details={"field": key})
    if str(manifest["replayDate"]) <= str(manifest["baselineTradeDate"]):
        raise ManifestInvalid(
            "replayDate must be after baselineTradeDate",
            details={
                "replayDate": manifest["replayDate"],
                "baselineTradeDate": manifest["baselineTradeDate"],
            },
        )
    files = manifest.get("files")
    if not isinstance(files, list) or not files:
        raise ManifestInvalid("manifest.files must be a non-empty array")
    for entry in files:
        if not isinstance(entry, dict):
            raise ManifestInvalid("manifest.files entries must be objects")
        for key in ("path", "format", "rows", "bytes", "sha256", "schema", "visibility"):
            if key not in entry:
                raise ManifestInvalid("file entry is missing a field", details={"field": key, "entry": entry.get("path")})
        digest = str(entry["sha256"])
        if len(digest) != 64 or any(char not in "0123456789abcdef" for char in digest):
            raise ManifestInvalid(
                "file entry sha256 must be 64 lowercase hex chars",
                details={"path": entry.get("path")},
            )
        if entry["format"] not in {"jsonl", "json", "parquet"}:
            raise ManifestInvalid(
                "invalid file format", details={"path": entry.get("path"), "format": entry["format"]}
            )
        if entry["visibility"] not in {"baseline", "stream", "sealed"}:
            raise ManifestInvalid(
                "invalid file visibility",
                details={"path": entry.get("path"), "visibility": entry["visibility"]},
            )

    checksums_path = root / "checksums.sha256"
    if not checksums_path.is_file():
        raise ChecksumMismatch("checksums.sha256 is missing", details={"path": str(checksums_path)})
    checksums = _load_checksums(checksums_path)

    listed = {entry["path"] for entry in files}
    expected_checksum_paths = listed | {"manifest.json"}
    missing_checksums = sorted(expected_checksum_paths - set(checksums))
    if missing_checksums:
        raise ChecksumMismatch(
            "checksums.sha256 does not cover every file",
            details={"missing": missing_checksums},
        )

    for rel, expected in checksums.items():
        target = _safe_join(root, rel)
        if not target.is_file():
            raise ChecksumMismatch("checksummed file is missing", details={"path": rel})
        actual = sha256_file(target)
        if actual != expected:
            raise ChecksumMismatch(
                "file hash does not match checksums.sha256",
                details={"path": rel, "expected": expected, "actual": actual},
            )

    for data_dir in ("baseline", "stream", "sealed"):
        directory = root / data_dir
        if not directory.exists():
            continue
        for path in sorted(directory.rglob("*")):
            if path.is_file():
                rel = path.relative_to(root).as_posix()
                if rel not in checksums:
                    raise ChecksumMismatch(
                        "unlisted data file present in snapshot", details={"path": rel}
                    )

    for entry in files:
        rel = entry["path"]
        target = _safe_join(root, rel)
        if not target.is_file():
            raise ManifestInvalid("manifest lists a missing file", details={"path": rel})
        blob = target.read_bytes()
        if int(entry["bytes"]) != len(blob):
            raise ManifestInvalid(
                "manifest byte count does not match file",
                details={"path": rel, "expected": entry["bytes"], "actual": len(blob)},
            )
        rows = _record_rows(rel, blob)
        if int(entry["rows"]) != rows:
            raise ManifestInvalid(
                "manifest row count does not match file",
                details={"path": rel, "expected": entry["rows"], "actual": rows},
            )

    recomputed_id = compute_snapshot_id(
        schema_version=str(manifest.get("schemaVersion")),
        dataset_version=str(manifest.get("datasetVersion")),
        replay_date=str(manifest["replayDate"]),
        baseline_as_of=str(manifest["baselineAsOf"]),
        files=files,
    )
    if recomputed_id != manifest.get("snapshotId"):
        raise ManifestInvalid(
            "snapshotId does not match snapshot contents",
            details={"expected": manifest.get("snapshotId"), "actual": recomputed_id},
        )
    if manifest.get("checksum"):
        recomputed_checksum = compute_checksum(manifest["snapshotId"], files)
        if recomputed_checksum != manifest["checksum"]:
            raise ManifestInvalid(
                "manifest checksum field does not match",
                details={"expected": manifest.get("checksum"), "actual": recomputed_checksum},
            )

    counts = manifest.get("counts") or {}
    for key in ("real", "proxy", "simulated"):
        if key not in counts:
            raise ManifestInvalid("manifest.counts is missing a mark", details={"mark": key})
    recomputed_counts = _count_from_files(root, manifest)
    if {k: counts.get(k) for k in ("real", "proxy", "simulated")} != {
        k: recomputed_counts[k] for k in ("real", "proxy", "simulated")
    }:
        raise ManifestInvalid(
            "manifest counts do not match file contents",
            details={"expected": recomputed_counts, "actual": counts},
        )
    if counts.get("byDataset") not in (None, {}) and counts.get("byDataset") != recomputed_counts["byDataset"]:
        raise ManifestInvalid(
            "manifest per-dataset counts do not match file contents",
            details={"expected": recomputed_counts["byDataset"], "actual": counts.get("byDataset")},
        )

    missing = manifest.get("missing")
    if not isinstance(missing, list) or any(
        not isinstance(item, dict) or "dataset" not in item or "policy" not in item for item in missing
    ):
        raise ManifestInvalid("manifest.missing must be an array of {dataset, policy} entries")

    readiness = manifest.get("readiness")
    if not isinstance(readiness, dict) or set(readiness) != READINESS_KEYS:
        actual = sorted(readiness) if isinstance(readiness, dict) else type(readiness).__name__
        raise ManifestInvalid(
            "manifest.readiness must contain exactly the six readiness categories",
            details={"expected": sorted(READINESS_KEYS), "actual": actual},
        )
    for key, category in readiness.items():
        state = category.get("state") if isinstance(category, dict) else None
        if state not in VALID_STATES:
            raise ManifestInvalid(
                "invalid readiness category",
                details={"category": key, "state": state},
            )

    coverage = manifest.get("coverage") or {}
    bars_entry = next(entry for entry in files if entry["path"] == "baseline/bars_5m.jsonl")
    bars_rows = int(bars_entry["rows"])
    expected = expected_bars
    if expected is None:
        cov = coverage.get("bars_5m") if isinstance(coverage, dict) else None
        # Only synthetic fixtures may declare a shortened session; a real
        # snapshot is always held to the full 48-bar normal day.
        if manifest.get("fixture") and isinstance(cov, dict) and cov.get("expectedBars"):
            expected = int(cov["expectedBars"])
        else:
            expected = 48
    if bars_rows not in (0, expected):
        raise CoverageInvalid(
            f"expected {expected} 5m bars, found {bars_rows}",
            details={"expected": expected, "actual": bars_rows},
        )
    if bars_rows:
        bars = [
            json.loads(line)
            for line in (root / "baseline/bars_5m.jsonl").read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        indices = sorted(int(bar.get("index", -1)) for bar in bars)
        if indices != list(range(bars_rows)):
            raise CoverageInvalid(
                "5m bar indices are not contiguous from 0",
                details={"expected": list(range(bars_rows)), "actual": indices},
            )
        ends = [bar.get("end") for bar in bars]
        if len(set(ends)) != len(ends):
            raise CoverageInvalid("duplicate bar end timestamps", details={"unique": len(set(ends)), "rows": bars_rows})

    sealed_entry = next(entry for entry in files if entry["path"] == "sealed/outcome_bars_5m.jsonl")
    sealed = manifest.get("sealed") or {}
    sealed_paths = sealed.get("paths") or []
    sealed_rows = int(sealed_entry["rows"])
    if sealed_rows > 0 and "sealed/outcome_bars_5m.jsonl" not in sealed_paths:
        raise SealedDenied(
            "sealed file has rows but manifest.sealed.paths is empty",
            details={"rows": sealed_rows},
        )
    if sealed_rows == 0 and sealed_paths:
        raise SealedDenied(
            "manifest.sealed.paths is non-empty but the sealed file has no rows",
            details={"paths": sealed_paths},
        )

    for entry in files:
        if entry["format"] != "jsonl":
            continue
        text = (root / entry["path"]).read_text(encoding="utf-8")
        for line in text.splitlines():
            if not line.strip():
                continue
            record = json.loads(line)
            for key in _TIME_KEYS:
                value = record.get(key)
                if value is not None and isinstance(value, str) and not value.endswith("+08:00"):
                    raise ManifestInvalid(
                        "record timestamp is not Asia/Shanghai ISO-8601",
                        details={"path": entry["path"], "field": key, "value": value},
                    )

    for rel in ("baseline/pcf.json", "baseline/nav.json"):
        target = root / rel
        if not target.is_file():
            continue
        value = json.loads(target.read_text(encoding="utf-8"))
        if isinstance(value, dict):
            stamp = value.get("asOf")
            if stamp is not None and (
                not isinstance(stamp, str) or not stamp.endswith("+08:00")
            ):
                raise ManifestInvalid(
                    "record timestamp is not Asia/Shanghai ISO-8601",
                    details={"path": rel, "field": "asOf", "value": stamp},
                )

    return {
        "ok": True,
        "snapshotId": manifest["snapshotId"],
        "path": str(root),
        "replayDate": manifest["replayDate"],
        "baselineTradeDate": manifest["baselineTradeDate"],
        "files": len(files),
        "rows": sum(int(entry["rows"]) for entry in files),
        "counts": {k: counts[k] for k in ("real", "proxy", "simulated")},
        "readiness": readiness,
        "overall": readiness_mod.overall(readiness),
        "missing": missing,
        "sealed": {
            "paths": sealed_paths,
            "scoringAllowed": bool(sealed.get("scoringAllowed", False)),
        },
    }


def load_manifest(snapshot_dir: str | Path, *, verify: bool = True) -> dict[str, Any]:
    """Return the manifest; by default verifies the whole snapshot first."""

    root = Path(snapshot_dir).expanduser().resolve()
    if verify:
        validate_snapshot(root)
    manifest_path = root / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise SnapshotNotFound(f"manifest not found: {manifest_path}", details={"path": str(root)}) from exc
    except ValueError as exc:
        raise ManifestInvalid("manifest.json is not valid JSON", details={"error": str(exc)}) from exc
    if not isinstance(manifest, dict):
        raise ManifestInvalid("manifest.json must be an object")
    return manifest
