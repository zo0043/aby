from __future__ import annotations

import pytest

from aby_data.adapters.akshare_moneyflow import (
    clean_dragon_tiger,
    clean_fundflow_row,
    clean_margin,
    merge_fundflow,
    money,
    net_dragon_tiger,
)
from aby_data.adapters.holdings import (
    build_holding_proxy,
    clean_etf_shares,
    clean_holder_accounts,
    estimate_positions,
)
from tests.conftest import load_fixture


def test_money_parser_handles_suffixes_and_blanks() -> None:
    assert money("2.8亿") == pytest.approx(280_000_000)
    assert money("4,500万") == pytest.approx(45_000_000)
    assert money("--") is None
    assert money("") is None
    assert money(None) is None


def test_fundflow_missing_components_are_null() -> None:
    row = load_fixture("moneyflow_raw.json")[0]
    record = clean_fundflow_row(row, symbol="510300", trade_date="2026-01-05")
    assert record["mainNetInflow"] == pytest.approx(280_000_000)
    assert record["small"] is None
    assert record["northboundNet"] is None
    assert record["marginBalance"] is None
    assert record["dragonTigerNet"] is None
    assert record["asOf"] == "2026-01-05T18:00:00+08:00"
    assert record["sourceMark"] == "real"


def test_margin_and_dragon_tiger_nulls() -> None:
    margin = clean_margin(load_fixture("margin_raw.json"), symbol="510300", trade_date="2026-01-05")
    assert margin is not None
    assert margin["marginBalance"] == pytest.approx(1_400_000_000)
    assert margin["shortBalance"] == pytest.approx(1_000_000)

    dragon = clean_dragon_tiger(load_fixture("lhb_raw.json"), symbol="510300", trade_date="2026-01-05")
    assert len(dragon) == 2  # other symbols are filtered out
    assert dragon[0]["netBuy"] == pytest.approx(30_000_000)
    assert dragon[1]["netBuy"] is None
    # One unknown row makes the aggregate unknown; it is not treated as zero.
    assert net_dragon_tiger(dragon) is None
    assert net_dragon_tiger(dragon[:1]) == pytest.approx(30_000_000)


def test_merge_fundflow_keeps_nulls_and_uses_components() -> None:
    row = load_fixture("moneyflow_raw.json")[0]
    flow = clean_fundflow_row(row, symbol="510300", trade_date="2026-01-05")
    margin = clean_margin(load_fixture("margin_raw.json"), symbol="510300", trade_date="2026-01-05")
    dragon = clean_dragon_tiger(load_fixture("lhb_raw.json"), symbol="510300", trade_date="2026-01-05")
    merged = merge_fundflow(
        flow,
        margin=margin,
        dragon_tiger=dragon[:1],
        as_of="2026-01-05T18:00:00+08:00",
    )
    assert merged is not None
    assert merged["marginBalance"] == pytest.approx(1_400_000_000)
    assert merged["dragonTigerNet"] == pytest.approx(30_000_000)
    assert merged["small"] is None
    assert merge_fundflow(None, margin=None, dragon_tiger=None) is None


def test_holding_proxy_marks_proxy_lag_and_confidence() -> None:
    holder = clean_holder_accounts(load_fixture("holder_accounts_raw.json"), symbol="510300")
    shares = clean_etf_shares(load_fixture("etf_shares_raw.json"), symbol="510300")
    assert holder is not None and shares is not None
    record = build_holding_proxy(
        symbol="510300",
        as_of="2026-01-05T18:00:00+08:00",
        holder_accounts=holder["holderAccounts"],
        holder_accounts_date=holder["date"],
        etf_shares=shares["etfShares"],
        etf_shares_date=shares["date"],
    )
    assert record is not None
    assert record["sourceMark"] == "proxy"
    assert record["lagDays"] == 97  # quarterly account disclosure
    assert record["retailPositionEst"] is not None
    assert record["institutionPositionEst"] is not None
    assert record["confidenceLow"] < record["retailPositionEst"] < record["confidenceHigh"]
    assert record["marginBalance"] is None
    assert "marginBalance" in record["missingFields"]
    assert record["methodVersion"] == "holdings-proxy-1"
    assert record["fieldMarks"]["retailPositionEst"] == "proxy"


def test_missing_components_widen_confidence_and_never_zero() -> None:
    tight = estimate_positions(holder_accounts=182_000, lag_days=0, missing_components=0)
    wide = estimate_positions(holder_accounts=182_000, lag_days=30, missing_components=2)
    assert wide["confidenceHigh"] - wide["confidenceLow"] > tight["confidenceHigh"] - tight["confidenceLow"]
    empty = estimate_positions(holder_accounts=None)
    assert empty["retailPositionEst"] is None
    assert empty["institutionPositionEst"] is None
    assert empty["confidenceLow"] is None

    assert build_holding_proxy(symbol="510300", as_of="2026-01-05T18:00:00+08:00") is None
