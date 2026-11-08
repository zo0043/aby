from __future__ import annotations

import pytest

from aby_data.adapters.pcf import (
    merge_pcf,
    monthly_weight_fallback,
    parse_pcf,
    pcf_available_for_baseline,
)
from aby_data.errors import SchemaInvalid
from tests.conftest import load_fixture, load_text


def test_parse_current_day_pcf() -> None:
    pcf = parse_pcf(load_text("pcf_510300.xml"), trade_date="2026-01-06")
    assert pcf["etfSymbol"] == "510300"
    assert pcf["tradeDate"] == "2026-01-06"
    assert pcf["creationUnit"] == 900_000
    assert pcf["nav"] == pytest.approx(4.017)
    assert pcf["sourceMark"] == "real"
    assert pcf["fallback"] is False
    assert pcf["lagDays"] == 0
    assert pcf["asOf"] == "2026-01-06T08:30:00+08:00"
    assert [item["symbol"] for item in pcf["constituents"]] == ["600519", "300750"]
    assert pcf["constituents"][0]["weight"] == pytest.approx(0.052)
    assert pcf["constituents"][0]["shares"] == 1200


def test_pcf_for_another_day_is_refused() -> None:
    with pytest.raises(SchemaInvalid) as excinfo:
        parse_pcf(load_text("pcf_510300.xml"), trade_date="2026-01-05")
    assert excinfo.value.details == {"requested": "2026-01-05", "document": "2026-01-06"}


def test_monthly_fallback_is_proxy_with_lag_and_no_zero_fill() -> None:
    fallback = monthly_weight_fallback(
        load_fixture("csi_weights_raw.json"),
        etf_symbol="510300",
        trade_date="2026-01-06",
        publish_date="2025-12-01",
    )
    assert fallback is not None
    assert fallback["sourceMark"] == "proxy"
    assert fallback["fallback"] is True
    assert fallback["lagDays"] == 36
    assert fallback["asOf"] == "2025-12-01T09:00:00+08:00"
    weights = [item["weight"] for item in fallback["constituents"]]
    assert weights == pytest.approx([0.0352, 0.0241, 0.0195])
    # Monthly weights do not define a basket: shares/cash stay unknown.
    assert all(item["shares"] is None for item in fallback["constituents"])
    assert all(item["cashComponent"] is None for item in fallback["constituents"])


def test_fallback_requires_rows_and_sane_publish_date() -> None:
    assert (
        monthly_weight_fallback(
            [],
            trade_date="2026-01-06",
            publish_date="2025-12-01",
        )
        is None
    )
    with pytest.raises(SchemaInvalid):
        monthly_weight_fallback(
            load_fixture("csi_weights_raw.json"),
            trade_date="2026-01-06",
            publish_date="2026-01-07",
        )


def test_merge_prefers_visible_pcf_then_fallback() -> None:
    current = parse_pcf(load_text("pcf_510300.xml"), trade_date="2026-01-06")
    fallback = monthly_weight_fallback(
        load_fixture("csi_weights_raw.json"),
        trade_date="2026-01-06",
        publish_date="2025-12-01",
    )
    assert merge_pcf(current, fallback, readiness_as_of="2026-01-06T09:15:00+08:00") is current
    assert merge_pcf(current, fallback, readiness_as_of="2026-01-05T15:00:00+08:00") is fallback
    assert merge_pcf(None, None, readiness_as_of="2026-01-06T09:15:00+08:00") is None
    # Baseline weights must be published no later than T-1 15:00.
    assert pcf_available_for_baseline(current, "2026-01-05T15:00:00+08:00") is False
    assert pcf_available_for_baseline(fallback, "2026-01-05T15:00:00+08:00") is True
