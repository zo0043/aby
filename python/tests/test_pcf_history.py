from __future__ import annotations

import json
from pathlib import Path

import pytest

from aby_data.errors import SchemaInvalid
from aby_data.pcf_history import (
    import_snapshot_pcf,
    list_pcf_history,
    load_pcf_history,
    record_pcf,
)


def _pcf(
    day: str,
    *,
    as_of: str | None = None,
    etf: str = "510300",
    source_mark: str = "real",
    fallback: bool = False,
) -> dict:
    return {
        "asOf": as_of or f"{day}T08:30:00+08:00",
        "etfSymbol": etf,
        "indexCode": "000300",
        "nav": 4.0,
        "creationUnit": 900_000,
        "constituents": [
            {"symbol": "600519", "weight": 0.05, "shares": 1200, "cashComponent": None},
            {"symbol": "300750", "weight": 0.04, "shares": 900, "cashComponent": None},
        ],
        "sourceMark": source_mark,
        "lagDays": 0,
        "fallback": fallback,
        "tradeDate": day,
        "publishedAt": f"{day}T08:30:00+08:00",
        "provenance": {"source": "sse:pcf", "endpoint": "etf_pcf", "transformVersion": "test"},
    }


def test_record_is_idempotent_and_atomic(tmp_path: Path) -> None:
    root = tmp_path / "history"
    path, created = record_pcf(root, _pcf("2026-01-05"))
    assert created is True
    assert json.loads(path.read_text(encoding="utf-8"))["tradeDate"] == "2026-01-05"
    again, created_again = record_pcf(root, _pcf("2026-01-05"))
    assert again == path
    assert created_again is False
    assert [entry.name for entry in (root / "2026-01-05").iterdir()] == ["510300.json"]


def test_conflicting_document_for_same_day_is_refused(tmp_path: Path) -> None:
    root = tmp_path / "history"
    record_pcf(root, _pcf("2026-01-05"))
    with pytest.raises(SchemaInvalid):
        record_pcf(root, _pcf("2026-01-05", as_of="2026-01-05T12:00:00+08:00"))


def test_load_only_returns_documents_visible_at_or_before_as_of(tmp_path: Path) -> None:
    root = tmp_path / "history"
    record_pcf(root, _pcf("2026-01-05"))
    record_pcf(root, _pcf("2026-01-06"))
    assert load_pcf_history(root, as_of="2026-01-05T07:59:00+08:00") is None
    assert load_pcf_history(root, as_of="2026-01-05T08:30:00+08:00")["tradeDate"] == "2026-01-05"
    assert load_pcf_history(root, as_of="2026-01-06T07:00:00+08:00")["tradeDate"] == "2026-01-05"
    assert load_pcf_history(root, as_of="2026-01-06T08:30:00+08:00")["tradeDate"] == "2026-01-06"
    # T-1 PCF must be visible at the baseline 15:00 gate, T's must not.
    assert load_pcf_history(root, as_of="2026-01-05T15:00:00+08:00")["tradeDate"] == "2026-01-05"


def test_trade_date_filter_and_etf_isolation(tmp_path: Path) -> None:
    root = tmp_path / "history"
    record_pcf(root, _pcf("2026-01-05"))
    assert load_pcf_history(root, as_of="2026-01-06T09:00:00+08:00", trade_date="2026-01-06") is None
    assert load_pcf_history(
        root, as_of="2026-01-06T09:00:00+08:00", trade_date="2026-01-05"
    )["tradeDate"] == "2026-01-05"
    assert load_pcf_history(root, as_of="2026-01-06T09:00:00+08:00", etf_symbol="159919") is None
    with pytest.raises(SchemaInvalid):
        record_pcf(root, _pcf("2026-01-05"), etf_symbol="159919")


def test_proxy_monthly_weights_never_enter_the_history_store(tmp_path: Path) -> None:
    root = tmp_path / "history"
    with pytest.raises(SchemaInvalid):
        record_pcf(root, _pcf("2026-01-05", source_mark="proxy", fallback=True))
    assert list_pcf_history(root) == []


def test_list_is_sorted_and_reports_constituents(tmp_path: Path) -> None:
    root = tmp_path / "history"
    record_pcf(root, _pcf("2026-01-06"))
    record_pcf(root, _pcf("2026-01-05"))
    entries = list_pcf_history(root, etf_symbol="510300")
    assert [entry["tradeDate"] for entry in entries] == ["2026-01-05", "2026-01-06"]
    assert all(entry["constituents"] == 2 for entry in entries)


def test_import_snapshot_pcf_is_idempotent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    snapshot = tmp_path / "snap"
    (snapshot / "baseline").mkdir(parents=True)
    (snapshot / "baseline" / "pcf.json").write_text(
        json.dumps(_pcf("2026-01-05")), encoding="utf-8"
    )
    monkeypatch.setattr("aby_data.snapshot.load_manifest", lambda *args, **kwargs: {"ok": True})
    root = tmp_path / "history"
    first = import_snapshot_pcf(root, snapshot)
    assert first["created"] is True
    second = import_snapshot_pcf(root, snapshot)
    assert second["created"] is False
    assert load_pcf_history(root, as_of="2026-01-05T15:00:00+08:00")["tradeDate"] == "2026-01-05"


def test_import_refuses_proxy_snapshot(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    snapshot = tmp_path / "snap"
    (snapshot / "baseline").mkdir(parents=True)
    (snapshot / "baseline" / "pcf.json").write_text(
        json.dumps(_pcf("2026-01-05", source_mark="proxy", fallback=True)), encoding="utf-8"
    )
    monkeypatch.setattr("aby_data.snapshot.load_manifest", lambda *args, **kwargs: {"ok": True})
    with pytest.raises(SchemaInvalid):
        import_snapshot_pcf(tmp_path / "history", snapshot)


def test_cli_lists_history(cli, tmp_path: Path) -> None:
    root = tmp_path / "history"
    record_pcf(root, _pcf("2026-01-05"))
    result = cli("pcf-history", "list", "--root", str(root))
    assert result.returncode == 0
    payload = json.loads(result.stdout)
    assert payload["ok"] is True
    assert payload["count"] == 1
    assert payload["entries"][0]["tradeDate"] == "2026-01-05"
