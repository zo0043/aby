"""Isolated 510300 unadjusted daily history bundles, not replay snapshots.

A usable bundle has manifest.json and fixed daily/calendar JSONL paths. Both
request boundaries are inclusive. The two SHA-256 values cover exact UTF-8
artifact bytes; batchId covers the canonical manifest excluding batchId itself.
Daily price availability is a historical proxy, not observed publication or
proof of point-in-time capture. The vendor's decoded raw rows are retained.
"""

from __future__ import annotations

import json
from contextlib import redirect_stdout
from datetime import date, datetime, timedelta
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, Callable, Iterable

from .adapters import baostock
from .adapters.base import RawBatch
from .errors import (
    AbyError, ChecksumMismatch, CoverageInvalid, DataMissing, DuplicateBars,
    ManifestInvalid, SchemaInvalid, UsageError,
)
from .hashing import canonical_json, count_lines, json_bytes, sha256_hex, sha256_text
from .timeutil import day_at, normalize_date

# Each request holds at most 366 rows, below BaoStock's 2,000-row cursor page.
# The shared adapter limits requests to one per second; issue requests serially.
MAX_CHUNK_DAYS = 366
_IDENTITY = {
    "schemaVersion": 1,
    "datasetVersion": "bars-daily-1",
    "symbol": "510300",
    "frequency": "daily",
    "source": "baostock",
    "sourceMark": "real",
    "adjustment": "unadjusted",
    "calendarId": "SSE",
}
_FILES = ("daily.jsonl", "calendar.jsonl")
_PROTECTED = ("data/snapshots", "data/reports", ".aby-cache", ".aby-runs")


def _output_path(out_dir: str | Path) -> Path:
    requested = Path(out_dir).absolute()
    target = requested.resolve()
    # The source checkout matters even when the CLI is launched elsewhere.
    root = Path(__file__).resolve().parents[2]
    cwd = Path.cwd()
    roots = {root, *(p for p in (cwd, *cwd.parents) if (p / "AGENTS.md").is_file())}
    for base in roots:
        for name in _PROTECTED:
            protected = base / name
            if requested.is_relative_to(protected) or target.is_relative_to(protected.resolve()):
                raise UsageError("history output must be separate from generated data",
                                 details={"path": str(target), "protected": str(protected)})
    if requested.is_symlink():
        raise UsageError("history output must not be a symlink", details={"path": str(requested)})
    return target


def _window(start: str, end: str) -> dict[str, str]:
    return {"start": start, "end": end}


def _returned(rows: list[dict[str, Any]]) -> dict[str, str] | None:
    return _window(rows[0]["tradeDate"], rows[-1]["tradeDate"]) if rows else None


def _fetched_at(batch: RawBatch) -> str:
    stamp = batch.fetched_at
    try:
        if stamp is not None and datetime.fromisoformat(stamp.replace("Z", "+00:00")).utcoffset() is not None:
            return stamp
    except ValueError:
        pass
    raise SchemaInvalid("history batch requires an offset-bearing fetchedAt", details={"fetchedAt": stamp})


def _fetch(fn: Callable[..., RawBatch], *args: str) -> RawBatch:
    # BaoStock login/logout can print even when successful. Keep the CLI's
    # stdout machine-readable, and retain upstream messages on fetch errors.
    output = StringIO()
    with redirect_stdout(output):
        try:
            return fn(*args)
        except AbyError as exc:
            diagnostic = output.getvalue().strip()
            if diagnostic:
                exc.details = {**(exc.details or {}), "sourceOutput": diagnostic}
            raise


def _check_dates(actual: set[str], expected: set[str], dataset: str) -> None:
    if actual != expected:
        raise CoverageInvalid("history response does not cover the requested dates", details={
            "dataset": dataset,
            "missingDates": sorted(expected - actual),
            "unexpectedDates": sorted(actual - expected),
        })


def _calendar_rows(batch: RawBatch, expected: set[str], fetched_at: str) -> list[dict[str, Any]]:
    by_day = {}
    for raw in batch.records:
        row, = baostock.clean_calendar([raw])
        day = row["tradeDate"]
        if day in by_day:
            raise CoverageInvalid("duplicate date in history calendar", details={"tradeDate": day})
        # Calendar flags are fetched now. Do not assert historical publication.
        row.pop("availableAt")
        by_day[day] = {**row, "fetchedAt": fetched_at, "raw": raw}
    _check_dates(set(by_day), expected, "calendar")
    return [by_day[day] for day in sorted(by_day)]


def _daily_rows(batch: RawBatch, expected: set[str], fetched_at: str) -> list[dict[str, Any]]:
    by_day = {}
    acquired = datetime.fromisoformat(fetched_at.replace("Z", "+00:00"))
    for raw in batch.records:
        day = normalize_date(raw.get("date"))
        status = raw.get("tradestatus") or ""
        if raw.get("code") != "sh.510300" or raw.get("adjustflag") != "3" or status not in ("", "0", "1"):
            raise SchemaInvalid("unexpected symbol, adjustment, or trade status in daily history",
                                details={"tradeDate": day, "code": raw.get("code"),
                                         "adjustflag": raw.get("adjustflag"), "tradestatus": status})
        if day in by_day:
            raise DuplicateBars("duplicate date in daily history", details={"tradeDate": day})
        market_at = day_at(day, 15)
        if acquired < datetime.fromisoformat(market_at):
            raise CoverageInvalid("daily bar was fetched before its session closed", details={"tradeDate": day})
        row, = baostock.clean_daily([raw], symbol=_IDENTITY["symbol"], fetched_at=fetched_at)
        if not 0 < row["low"] <= min(row["open"], row["close"]) <= max(row["open"], row["close"]) <= row["high"]:
            raise SchemaInvalid("invalid OHLC in history bar", details={"tradeDate": day})
        by_day[day] = {
            **row, "marketAt": market_at, "availabilityKind": "proxy", "fetchedAt": fetched_at,
            "isTradable": status == "1" if status else None, "raw": raw,
        }
    _check_dates(set(by_day), expected, "bars_daily")
    return [by_day[day] for day in sorted(by_day)]


def _load_bundle(target: Path) -> dict[str, Any]:
    manifest_file = target / "manifest.json"
    try:
        if manifest_file.is_symlink() or not manifest_file.is_file():
            raise ValueError("manifest must be a regular file")
        manifest = json.loads(manifest_file.read_bytes())
        if not isinstance(manifest, dict):
            raise ValueError("manifest must be an object")
        batch_id = manifest.pop("batchId")
        if batch_id != "sha256:" + sha256_text(manifest):
            raise ValueError("batchId does not match manifest metadata")
        manifest["batchId"] = batch_id
        if any(manifest.get(k) != v for k, v in _IDENTITY.items()) or manifest.get("errors") != []:
            raise ValueError("unsupported or incomplete history bundle")
        files = manifest["files"]
        if [entry["path"] for entry in files] != list(_FILES):
            raise ValueError("unexpected artifact paths")
    except (OSError, TypeError, KeyError, ValueError) as exc:
        raise ManifestInvalid("not a valid history manifest",
                              details={"path": str(manifest_file), "reason": str(exc)}) from exc

    for entry in files:
        path = target / entry["path"]
        if path.is_symlink() or not path.is_file():
            raise ManifestInvalid("history artifact must be a regular file", details={"path": str(path)})
        data = path.read_bytes()
        if sha256_hex(data) != entry.get("sha256") or count_lines(data) != entry.get("rows"):
            raise ChecksumMismatch("history artifact differs from manifest", details={"path": str(path)})
    return manifest


def _jsonl(rows: Iterable[dict[str, Any]]) -> bytes:
    return "".join(canonical_json(row) + "\n" for row in rows).encode("utf-8")


def import_history(
    start: str, end: str, out_dir: str | Path, *, chunk_days: int = MAX_CHUNK_DAYS,
) -> tuple[Path, dict[str, Any], bool]:
    """Fetch bounded chunks and publish one complete bundle; return path, manifest, reuse."""
    first, last = date.fromisoformat(start), date.fromisoformat(end)
    if first > last:
        raise UsageError("history start must not be after end", details={"query": _window(start, end)})
    if not 1 <= chunk_days <= MAX_CHUNK_DAYS:
        raise UsageError(f"--chunk-days must be in [1, {MAX_CHUNK_DAYS}]",
                         details={"chunkDays": chunk_days})
    query = _window(start, end)
    target = _output_path(out_dir)
    if target.exists():
        manifest = _load_bundle(target)
        if manifest.get("query") != query:
            raise UsageError("existing history bundle was built for a different query",
                             details={"path": str(target), "query": query, "existingQuery": manifest.get("query")})
        return target, manifest, True

    daily, calendar, chunks = [], [], []
    limit = (last - first).days + 1
    for offset in range(0, limit, chunk_days):
        days = [(first + timedelta(days=i)).isoformat() for i in range(offset, min(offset + chunk_days, limit))]
        chunk = _window(days[0], days[-1])
        try:
            calendar_batch = _fetch(baostock.fetch_calendar, days[0], days[-1])
            calendar_at = _fetched_at(calendar_batch)
            sessions = _calendar_rows(calendar_batch, set(days), calendar_at)
            batch = _fetch(baostock.fetch_daily, _IDENTITY["symbol"], days[0], days[-1])
            fetched_at = _fetched_at(batch)
            rows = _daily_rows(batch, {r["tradeDate"] for r in sessions if r["isTradingDay"]}, fetched_at)
        except AbyError as exc:
            exc.details = {**(exc.details or {}), "query": query, "chunk": chunk}
            raise
        calendar.extend(sessions)
        daily.extend(rows)
        chunks.append({"query": chunk, "returned": _returned(rows), "rowCount": len(rows),
                       "fetchedAt": fetched_at, "calendarFetchedAt": calendar_at})
    if not daily:
        raise DataMissing("history window has no trading rows", details={"query": query})

    target.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".aby-history-", dir=target.parent) as staging:
        staged = Path(staging)
        files = []
        for filename, rows in zip(_FILES, (daily, calendar)):
            data = _jsonl(rows)
            (staged / filename).write_bytes(data)
            files.append({"path": filename, "sha256": sha256_hex(data), "rows": len(rows)})
        manifest = {**_IDENTITY, "query": query, "returned": _returned(daily),
                    "chunks": chunks, "files": files, "errors": []}
        manifest["batchId"] = "sha256:" + sha256_text(manifest)
        (staged / "manifest.json").write_bytes(json_bytes(manifest) + b"\n")
        _load_bundle(staged)
        if target.exists() or target.is_symlink():
            raise UsageError("history destination appeared during import", details={"path": str(target)})
        staged.rename(target)
    return target, manifest, False
