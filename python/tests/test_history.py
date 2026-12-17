from __future__ import annotations

import hashlib
import json
from datetime import date, timedelta
from pathlib import Path

import pytest

from aby_data import cli
from aby_data.adapters import baostock
from aby_data.adapters.base import RawBatch
from aby_data.errors import SourceError

# Offline, synthetic stand-ins for responses (not a historical market sample).
TRADE_DAYS = {"2026-01-09", "2026-01-12", "2026-01-13"}
FETCHED = "2026-01-14T09:00:00+08:00"


def _days(start: str, end: str) -> list[str]:
    first = date.fromisoformat(start)
    return [
        (first + timedelta(days=offset)).isoformat()
        for offset in range((date.fromisoformat(end) - first).days + 1)
    ]


def _daily(date: str) -> dict[str, str]:
    return {
        "date": date, "code": "sh.510300", "open": "4.1200", "high": "4.2500",
        "low": "4.0800", "close": "4.2300", "preclose": "", "volume": "1000",
        "amount": "4200", "adjustflag": "3", "turn": "", "tradestatus": "1",
        "pctChg": "",
    }


@pytest.fixture
def upstream(monkeypatch):
    calls = []

    def calendar(start, end):
        calls.append(("calendar", start, end))
        rows = [
            {"calendar_date": day, "is_trading_day": str(int(day in TRADE_DAYS))}
            for day in reversed(_days(start, end))
        ]
        return RawBatch("calendar", "baostock", "query_trade_dates", rows, fetched_at=FETCHED)

    def daily(symbol, start, end):
        assert symbol == "510300"
        calls.append(("daily", start, end))
        print("BaoStock SDK chatter")  # Live SDK logs to stdout; CLI stays JSON.
        rows = [_daily(day) for day in reversed(_days(start, end)) if day in TRADE_DAYS]
        return RawBatch("bars_daily", "baostock", "query_history_k_data_plus", rows, fetched_at=FETCHED)

    monkeypatch.setattr(baostock, "fetch_calendar", calendar)
    monkeypatch.setattr(baostock, "fetch_daily", daily)
    return calls


def _cli(out: Path, *, start="2026-01-09", end="2026-01-13", chunk_days=3) -> int:
    return cli.main([
        "history", "--start", start, "--end", end, "--out", str(out),
        "--chunk-days", str(chunk_days),
    ])


def _load_rows(path: Path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def test_history_bundle_exposes_query_coverage_checksums_and_distinct_clocks(upstream, tmp_path, capsys):
    out = tmp_path / "history"
    assert _cli(out) == 0
    stdout, stderr = capsys.readouterr()
    assert not stderr
    result = json.loads(stdout)
    assert result["ok"] and result["command"] == "history"
    assert result["out"] == str(out)
    manifest = json.loads((out / "manifest.json").read_bytes())
    assert result["batchId"] == manifest["batchId"]
    assert {
        k: manifest[k] for k in ("schemaVersion", "datasetVersion", "source", "sourceMark",
                                 "symbol", "frequency", "adjustment", "calendarId", "errors")
    } == {
        "schemaVersion": 1, "datasetVersion": "bars-daily-1", "source": "baostock",
        "sourceMark": "real", "symbol": "510300", "frequency": "daily",
        "adjustment": "unadjusted", "calendarId": "SSE", "errors": [],
    }
    assert manifest["query"] == {"start": "2026-01-09", "end": "2026-01-13"}
    assert manifest["returned"] == {"start": "2026-01-09", "end": "2026-01-13"}
    assert manifest["chunks"] == [
        {"query": {"start": "2026-01-09", "end": "2026-01-11"},
         "returned": {"start": "2026-01-09", "end": "2026-01-09"},
         "rowCount": 1, "fetchedAt": FETCHED, "calendarFetchedAt": FETCHED},
        {"query": {"start": "2026-01-12", "end": "2026-01-13"},
         "returned": {"start": "2026-01-12", "end": "2026-01-13"},
         "rowCount": 2, "fetchedAt": FETCHED, "calendarFetchedAt": FETCHED},
    ]
    assert upstream == [
        ("calendar", "2026-01-09", "2026-01-11"), ("daily", "2026-01-09", "2026-01-11"),
        ("calendar", "2026-01-12", "2026-01-13"), ("daily", "2026-01-12", "2026-01-13"),
    ]
    assert {entry["path"]: entry["rows"] for entry in manifest["files"]} == {
        "daily.jsonl": 3, "calendar.jsonl": 5,
    }
    for entry in manifest["files"]:
        assert entry["sha256"] == hashlib.sha256((out / entry["path"]).read_bytes()).hexdigest()
    days = _load_rows(out / "daily.jsonl")
    assert [row["tradeDate"] for row in days] == ["2026-01-09", "2026-01-12", "2026-01-13"]
    assert {key: days[0][key] for key in (
        "close", "preClose", "marketAt", "availableAt", "availabilityKind", "fetchedAt", "isTradable",
    )} == {
        "close": 4.23, "preClose": None, "marketAt": "2026-01-09T15:00:00+08:00",
        "availableAt": "2026-01-09T15:30:00+08:00", "availabilityKind": "proxy",
        "fetchedAt": FETCHED, "isTradable": True,
    }
    assert days[0]["raw"] == _daily("2026-01-09")
    calendar = _load_rows(out / "calendar.jsonl")
    assert [(row["tradeDate"], row["isTradingDay"]) for row in calendar] == [
        ("2026-01-09", True), ("2026-01-10", False), ("2026-01-11", False),
        ("2026-01-12", True), ("2026-01-13", True),
    ]


def test_history_reuses_verified_request_without_fetch_or_rewriting(upstream, tmp_path, capsys):
    out = tmp_path / "history"
    assert _cli(out) == 0
    before = {path.name: (path.read_bytes(), path.stat().st_mtime_ns) for path in out.iterdir()}
    upstream.clear()
    capsys.readouterr()

    assert _cli(out) == 0
    assert json.loads(capsys.readouterr().out)["reused"] is True
    assert upstream == []
    assert before == {path.name: (path.read_bytes(), path.stat().st_mtime_ns) for path in out.iterdir()}


def test_new_destination_is_byte_reproducible_for_same_upstream_bytes_and_clocks(upstream, tmp_path):
    one, two = tmp_path / "one", tmp_path / "two"
    assert _cli(one) == _cli(two) == 0
    assert {f.name: f.read_bytes() for f in one.iterdir()} == {
        f.name: f.read_bytes() for f in two.iterdir()
    }


@pytest.mark.parametrize("truncation", ["daily", "calendar", "upstream"])
def test_incomplete_second_chunk_leaves_no_publishable_bundle(
    upstream, monkeypatch, tmp_path, capsys, truncation,
):
    key = "fetch_calendar" if truncation == "calendar" else "fetch_daily"
    original = getattr(baostock, key)

    def incomplete(*args):
        if args[-2] != "2026-01-12":
            return original(*args)
        if truncation == "upstream":
            raise SourceError("baostock query failed", details={"error": "10001001 用户未登录"})
        batch = original(*args)
        batch.records.pop(0)  # 01-13 in the deliberately reversed provider response
        return batch

    monkeypatch.setattr(baostock, key, incomplete)
    out = tmp_path / "history"
    status = _cli(out)
    stdout, stderr = capsys.readouterr()
    assert not stdout
    failure = json.loads(stderr)
    assert failure["details"]["chunk"] == {"start": "2026-01-12", "end": "2026-01-13"}
    if truncation == "upstream":
        assert status == 3
        assert failure["details"]["error"] == "10001001 用户未登录"
    else:
        assert status == 2
        assert failure["details"]["missingDates"] == ["2026-01-13"]
    assert not out.exists()
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    ("change", "code"),
    [("data", "CHECKSUM_MISMATCH"), ("manifest", "MANIFEST_INVALID"),
     ("query", "ARGUMENT_INVALID")],
)
def test_existing_output_is_never_refetched_or_overwritten_on_conflict(
    upstream, tmp_path, capsys, change, code,
):
    out = tmp_path / "history"
    assert _cli(out) == 0
    capsys.readouterr()
    upstream.clear()

    args = {}
    if change == "data":
        (out / "daily.jsonl").write_bytes(b"{}\n")
    elif change == "manifest":
        path = out / "manifest.json"
        manifest = json.loads(path.read_bytes())
        manifest["returned"]["end"] = "2026-01-12"
        path.write_text(json.dumps(manifest), encoding="utf-8")
    else:
        args["end"] = "2026-01-12"
    before = {f.name: f.read_bytes() for f in out.iterdir()}

    assert _cli(out, **args) == 2
    stdout, stderr = capsys.readouterr()
    assert not stdout
    assert json.loads(stderr)["code"] == code
    assert not upstream
    assert before == {f.name: f.read_bytes() for f in out.iterdir()}


@pytest.mark.parametrize("bad", ["wrong-symbol", "adjusted", "duplicate", "bad-prices"])
def test_wrong_instrument_or_invalid_bar_never_enters_history(
    upstream, monkeypatch, tmp_path, capsys, bad,
):
    fetch = baostock.fetch_daily

    def corrupt(*args):
        batch = fetch(*args)
        if bad == "duplicate":
            batch.records.append(batch.records[0].copy())
        else:
            key, value = {
                "wrong-symbol": ("code", "sh.600519"),
                "adjusted": ("adjustflag", "2"),
                "bad-prices": ("close", "-1"),
            }[bad]
            batch.records[0][key] = value
        return batch

    monkeypatch.setattr(baostock, "fetch_daily", corrupt)
    out = tmp_path / "history"
    assert _cli(out) in (2, 4)
    stdout, stderr = capsys.readouterr()
    assert not stdout
    assert json.loads(stderr)["details"]["chunk"] == {"start": "2026-01-09", "end": "2026-01-11"}
    assert not out.exists()


@pytest.mark.parametrize(("raw_status", "tradable"), [("0", False), ("", None)])
def test_provider_status_is_preserved_without_claiming_tradability(
    upstream, monkeypatch, tmp_path, raw_status, tradable,
):
    fetch = baostock.fetch_daily

    def status(*args):
        batch = fetch(*args)
        for row in batch.records:
            row["tradestatus"] = raw_status
        return batch

    monkeypatch.setattr(baostock, "fetch_daily", status)
    out = tmp_path / "history"
    assert _cli(out) == 0
    for row in _load_rows(out / "daily.jsonl"):
        assert row["isTradable"] is tradable
        assert row["raw"]["tradestatus"] == raw_status


@pytest.mark.parametrize("relative", ["data/snapshots", "data/reports", ".aby-cache", ".aby-runs"])
def test_history_rejects_protected_output_before_fetch(upstream, monkeypatch, tmp_path, capsys, relative):
    # A fake repository root checks the real path policy without touching protected files.
    (tmp_path / "AGENTS.md").touch()
    monkeypatch.chdir(tmp_path)
    out = tmp_path / relative / "history"
    assert _cli(out) == 2
    error = json.loads(capsys.readouterr().err)
    assert error["code"] == "ARGUMENT_INVALID"
    assert error["details"]["protected"] == str(tmp_path / relative)
    assert upstream == []
    assert not out.parent.exists()


def test_closed_chunk_is_allowed_without_fabricating_daily_rows(upstream, tmp_path):
    out = tmp_path / "history"
    assert _cli(out, start="2026-01-10", chunk_days=2) == 0
    manifest = json.loads((out / "manifest.json").read_bytes())
    assert manifest["returned"] == {"start": "2026-01-12", "end": "2026-01-13"}
    assert manifest["chunks"][0]["rowCount"] == 0
    assert manifest["chunks"][0]["returned"] is None
    assert len(_load_rows(out / "daily.jsonl")) == 2
