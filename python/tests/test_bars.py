from __future__ import annotations

import copy

import pytest

from aby_data.adapters.baostock import (
    _BAR_FIELDS,
    _DAILY_FIELDS,
    bar_coverage,
    clean_bars_5m,
    clean_calendar,
    clean_daily,
    previous_trading_day,
)
from aby_data.errors import BarGap, DuplicateBars, SchemaInvalid
from tests.conftest import load_fixture


def test_5m_fields_exclude_preclose_and_tradestatus() -> None:
    """BaoStock 5m frequency does not support preclose/tradestatus fields.

    Verified 2026-11-05: querying sh.510300 frequency=5 with preclose or
    tradestatus returns error 10004012. Only use confirmed fields.
    """
    fields_5m = set(_BAR_FIELDS.split(","))
    assert "preclose" not in fields_5m, "5m bars must not include preclose"
    assert "tradestatus" not in fields_5m, "5m bars must not include tradestatus"
    # Required fields for 5m bars
    assert {"date", "time", "code", "open", "high", "low", "close", "volume", "amount", "adjustflag"}.issubset(fields_5m)


def test_daily_fields_include_tradestatus_and_preclose() -> None:
    """Daily frequency supports all fields including preclose/tradestatus."""
    fields_daily = set(_DAILY_FIELDS.split(","))
    assert "preclose" in fields_daily
    assert "tradestatus" in fields_daily


def test_clean_5m_without_tradestatus_defaults_to_trading() -> None:
    """5m rows without tradestatus field should be treated as trading (status='1')."""
    rows = _rows()
    # Remove tradestatus from all rows (simulating real 5m API response)
    for row in rows:
        row.pop("tradestatus", None)
    # Should still clean successfully
    bars = clean_bars_5m(rows, symbol="510300", trade_date="2026-01-05")
    assert len(bars) == 48


def _rows() -> list[dict]:
    return copy.deepcopy(load_fixture("baostock_bars_5m_raw.json"))


def test_clean_48_bars_normalizes_session_and_timestamps() -> None:
    bars = clean_bars_5m(_rows(), symbol="510300", trade_date="2026-01-05", prior_close=4.0)
    assert len(bars) == 48
    assert [bar["index"] for bar in bars] == list(range(48))
    assert bars[0]["end"] == "2026-01-05T09:35:00+08:00"
    assert bars[23]["end"] == "2026-01-05T11:30:00+08:00"
    assert bars[24]["start"] == "2026-01-05T13:00:00+08:00"
    assert bars[-1]["end"] == "2026-01-05T15:00:00+08:00"
    assert {bar["session"] for bar in bars[:24]} == {"morning"}
    assert {bar["session"] for bar in bars[24:]} == {"afternoon"}
    assert all(bar["availableAt"].endswith("+08:00") for bar in bars)
    assert bars[0]["limitUp"] == 4.4
    assert bars[0]["limitDown"] == 3.6
    assert bars[0]["vwap"] == round(bars[0]["amount"] / bars[0]["volume"], 3)
    coverage = bar_coverage(bars)
    assert coverage == {
        "expected": 48,
        "actual": 48,
        "missingBars": 0,
        "missingPct": 0.0,
        "start": "2026-01-05T09:30:00+08:00",
        "end": "2026-01-05T15:00:00+08:00",
    }


def test_identical_duplicate_is_deduped() -> None:
    rows = _rows()
    rows.append(copy.deepcopy(rows[10]))
    bars = clean_bars_5m(rows, symbol="510300", trade_date="2026-01-05")
    assert len(bars) == 48


def test_conflicting_duplicate_fails() -> None:
    rows = _rows()
    duplicate = copy.deepcopy(rows[10])
    duplicate["close"] = "9.999"
    rows.append(duplicate)
    with pytest.raises(DuplicateBars) as excinfo:
        clean_bars_5m(rows, symbol="510300", trade_date="2026-01-05")
    assert excinfo.value.details["index"] == 10


def test_missing_bar_fails_with_gap_details() -> None:
    rows = _rows()
    del rows[17]
    with pytest.raises(BarGap) as excinfo:
        clean_bars_5m(rows, symbol="510300", trade_date="2026-01-05")
    assert excinfo.value.details["missingIndices"] == [17]
    assert excinfo.value.details["missingBars"] == 1


def test_a_short_day_is_still_incomplete_for_normal_expected() -> None:
    rows = [row for row in _rows() if row["time"][8:12] < "1131"]
    with pytest.raises(BarGap) as excinfo:
        clean_bars_5m(rows, symbol="510300", trade_date="2026-01-05")
    assert len(excinfo.value.details["missingIndices"]) == 24


def test_unexpected_timestamp_is_rejected() -> None:
    rows = _rows()
    rows[0]["time"] = "20260105093700000"
    with pytest.raises(SchemaInvalid):
        clean_bars_5m(rows, symbol="510300", trade_date="2026-01-05")


def test_missing_volume_is_null_not_zero() -> None:
    rows = _rows()
    rows[0]["volume"] = ""
    rows[0]["amount"] = ""
    bars = clean_bars_5m(rows, symbol="510300", trade_date="2026-01-05")
    assert bars[0]["volume"] is None
    assert bars[0]["amount"] is None
    assert bars[0]["vwap"] is None
    assert "volume" in bars[0]["missingFields"]
    assert all(bar["volume"] != 0 for bar in bars)


def test_missing_close_fails_batch() -> None:
    rows = _rows()
    rows[3]["close"] = "--"
    with pytest.raises(SchemaInvalid):
        clean_bars_5m(rows, symbol="510300", trade_date="2026-01-05")


def test_daily_unit_conversion_and_calendar() -> None:
    daily = clean_daily(load_fixture("baostock_daily_raw.json"), symbol="510300")
    assert daily[0]["turnoverRate"] == pytest.approx(0.018)
    assert daily[0]["pctChange"] == pytest.approx(0.00425)
    assert daily[0]["availableAt"] == "2026-01-05T15:30:00+08:00"
    calendar = clean_calendar(load_fixture("baostock_calendar_raw.json"))
    assert [row["isTradingDay"] for row in calendar] == [True, False, True, True]
    assert previous_trading_day(calendar, "2026-01-06") == "2026-01-05"
    assert calendar[0]["tradeDate"] == "2026-01-02"
