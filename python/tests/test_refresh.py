from __future__ import annotations

import json
from pathlib import Path

import pytest

from aby_data import refresh as refresh_mod
from aby_data.errors import SourceUnavailable
from aby_data.hashing import parse_jsonl
from aby_data.pcf_history import record_pcf
from aby_data.snapshot import validate_snapshot


def _fail(*args, **kwargs):
    raise SourceUnavailable(
        "optional dependency 'baostock' is not installed",
        details={"module": "baostock", "install": "pip install baostock"},
    )


def _break_all_sources(monkeypatch: pytest.MonkeyPatch) -> None:
    for module, names in (
        (refresh_mod.baostock, ("fetch_calendar", "fetch_daily", "fetch_bars_5m")),
        (refresh_mod.akshare_news, ("fetch_news",)),
        (refresh_mod.akshare_social, ("fetch_guba",)),
        (
            refresh_mod.akshare_moneyflow,
            ("fetch_fundflow", "fetch_margin", "fetch_dragon_tiger"),
        ),
        (refresh_mod.holdings, ("fetch_holdings_proxy",)),
        (refresh_mod.pcf, ("fetch_pcf", "fetch_monthly_weights", "fetch_nav")),
    ):
        for name in names:
            monkeypatch.setattr(module, name, _fail)


def test_refresh_propagates_source_errors_without_fallback(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _break_all_sources(monkeypatch)
    out = tmp_path / "snap"
    with pytest.raises(SourceUnavailable) as excinfo:
        refresh_mod.run_refresh(symbol="510300", replay_date="2026-01-06", out_dir=str(out))
    assert excinfo.value.exit_code == 3
    assert not out.exists()


def test_refresh_partial_records_gaps_and_never_zero_fills(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _break_all_sources(monkeypatch)
    out, manifest = refresh_mod.run_refresh(
        symbol="510300",
        replay_date="2026-01-06",
        out_dir=str(tmp_path / "snap"),
        partial=True,
    )
    datasets = {entry["dataset"] for entry in manifest["missing"]}
    assert {
        "bars_5m",
        "bars_daily",
        "news",
        "sentiment",
        "moneyflow",
        "holdings_proxy",
        "etf_nav",
    } <= datasets
    assert manifest["counts"]["simulated"] == 0
    assert manifest["readiness"]["market"]["state"] == "missing"
    assert parse_jsonl((Path(out) / "baseline/bars_5m.jsonl").read_text(encoding="utf-8")) == []
    summary = validate_snapshot(out)
    assert summary["ok"] is True
    assert summary["overall"] == "blocked"


def test_refresh_prefers_visible_historical_pcf(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _break_all_sources(monkeypatch)
    history = tmp_path / "history"
    record_pcf(
        history,
        {
            "asOf": "2026-01-05T08:30:00+08:00",
            "etfSymbol": "510300",
            "indexCode": "000300",
            "nav": 4.0,
            "creationUnit": 900_000,
            "constituents": [
                {"symbol": "600519", "weight": 0.05, "shares": 1200, "cashComponent": None}
            ],
            "sourceMark": "real",
            "lagDays": 0,
            "fallback": False,
            "tradeDate": "2026-01-05",
            "publishedAt": "2026-01-05T08:30:00+08:00",
            "provenance": {"source": "sse:pcf", "endpoint": "etf_pcf", "transformVersion": "test"},
        },
    )
    out, manifest = refresh_mod.run_refresh(
        symbol="510300",
        replay_date="2026-01-06",
        out_dir=str(tmp_path / "snap"),
        partial=True,
        pcf_history_dir=str(history),
    )
    pcf = json.loads((Path(out) / "baseline/pcf.json").read_text(encoding="utf-8"))
    assert pcf["tradeDate"] == "2026-01-05"
    assert pcf["sourceMark"] == "real"
    assert pcf["asOf"] <= manifest["baselineAsOf"]
    assert "pcf_weights" not in {entry["dataset"] for entry in manifest["missing"]}


def test_sentiment_missing_results_in_missing_state_not_zero() -> None:
    """When social/sentiment data is unavailable, readiness must be 'missing', not 0.

    This verifies the fix for P0-D: AkShare stock_guba_em may not exist in all
    versions, and news may have no items in the target window. We must never
    fabricate sentiment values.
    """
    from aby_data.readiness import build_readiness, overall

    # Simulate empty social/news data (as would happen when APIs fail)
    readiness = build_readiness(
        as_of="2026-11-05T09:15:00+08:00",
        bars=[],
        daily=[],
        news=[],
        social=[],  # No sentiment data
        fundflow=[],
        holdings=[],
        pcf=None,
    )

    # Sentiment must be 'missing', not a fabricated value
    assert readiness["sentiment"]["state"] == "missing"
    assert readiness["sentiment"]["detail"] == "no social posts/digest"
    # News must also be 'missing'
    assert readiness["news"]["state"] == "missing"
    assert readiness["news"]["detail"] == "no news"
    # No bars at all means the engine has no market to run on: blocked.
    assert overall(readiness) == "blocked"


def test_overall_blocks_only_on_market_and_weights_not_on_optional_channels() -> None:
    """A live snapshot with real bars but no news/sentiment is degraded, not blocked.

    News, sentiment, moneyflow and the holdings proxy are behavioural channels:
    when AkShare stops serving them the agents see less, but the replay still
    runs. Only missing market data or missing weights can stop it.
    """
    from aby_data.readiness import build_readiness, overall

    as_of = "2026-11-05T15:30:00+08:00"
    bars = []
    for index in range(48):
        minute = 9 * 60 + 35 + 5 * index
        bars.append(
            {
                "availableAt": f"2026-11-05T{minute // 60:02d}:{minute % 60:02d}:00+08:00",
                "sourceMark": "real",
            }
        )
    assert bars[-1]["availableAt"] <= as_of

    with_channels = build_readiness(
        as_of=as_of,
        bars=bars,
        daily=[{"availableAt": as_of, "sourceMark": "real"}],
        news=[
            {"availableAt": as_of, "sourceMark": "real", "title": f"n{i}"} for i in range(3)
        ],
        social=[{"asOf": as_of, "sourceMark": "real", "sampleSize": 40}],
        fundflow=[{"asOf": as_of, "sourceMark": "real"}],
        holdings=[{"asOf": as_of, "sourceMark": "proxy"}],
        pcf={"asOf": as_of, "fallback": False, "sourceMark": "real"},
    )
    assert overall(with_channels) == "ready"

    without_optional = build_readiness(
        as_of=as_of,
        bars=bars,
        daily=[{"availableAt": as_of, "sourceMark": "real"}],
        news=[],
        social=[],
        fundflow=[],
        holdings=[],
        pcf={"asOf": as_of, "fallback": True, "lagDays": 35, "sourceMark": "proxy"},
    )
    assert without_optional["market"]["state"] == "ready"
    assert {
        without_optional[key]["state"] for key in ("news", "sentiment", "moneyflow", "holdings_proxy")
    } == {"missing"}
    assert overall(without_optional) == "degraded"

    no_market = dict(
        with_channels, market={"state": "missing", "asOf": None, "detail": "no bars", "sourceMark": "real"}
    )
    assert overall(no_market) == "blocked"

    # Losing the basket costs the arbitrage channel, but the replay still runs.
    no_weights = dict(
        with_channels, weights={"state": "missing", "asOf": None, "detail": "no PCF", "sourceMark": "proxy"}
    )
    assert overall(no_weights) == "degraded"


# --------------------------------------------------------------------------- #
# Happy-path stubs: every adapter call returns canned rows from the local
# fixtures so cleaning, splitting and manifest assembly run for real.
# --------------------------------------------------------------------------- #


def _bars_on(day: str) -> list[dict]:
    rows = json.loads((Path(__file__).parent / "fixtures/baostock_bars_5m_raw.json").read_text(encoding="utf-8"))
    shift = 0.0 if day == "2026-01-05" else 0.032
    stamped = []
    for row in rows:
        item = dict(row)
        item["date"] = day
        item["time"] = day.replace("-", "") + str(item["time"])[8:14] + "000"
        for field in ("open", "high", "low", "close", "preclose"):
            if item.get(field):
                item[field] = f"{float(item[field]) + shift:.3f}"
        stamped.append(item)
    return stamped


def _daily_rows(days: list[str], closes: list[str]) -> list[dict]:
    return [
        {
            "date": day,
            "code": "sh.510300",
            "open": close,
            "high": close,
            "low": close,
            "close": close,
            "preclose": "4.000",
            "volume": "300000000",
            "amount": "1200000000.00",
            "adjustflag": "3",
            "turn": "1.8",
            "tradestatus": "1",
            "pctChg": "0.1",
        }
        for day, close in zip(days, closes)
    ]


def _stub_market_sources(monkeypatch: pytest.MonkeyPatch, *, replay: str = "2026-01-06") -> None:
    from aby_data.adapters.base import RawBatch

    def fake_calendar(start, end):
        rows = json.loads((Path(__file__).parent / "fixtures/baostock_calendar_raw.json").read_text(encoding="utf-8"))
        return RawBatch(dataset="calendar", source="baostock", endpoint="trade_dates", records=rows, fetched_at="2026-01-06T09:00:00+08:00")

    def fake_daily(symbol, start, end):
        days = [d for d in ("2026-01-05", replay) if start <= d <= end]
        closes = {
            "2026-01-05": "4.004",
            "2026-01-06": "4.036",
        }
        return RawBatch(
            dataset="bars_daily",
            source="baostock",
            endpoint="k_daily",
            records=_daily_rows(days, [closes[d] for d in days]),
            fetched_at="2026-01-06T09:00:00+08:00",
        )

    def fake_bars(symbol, start, end):
        return RawBatch(
            dataset="bars_5m",
            source="baostock",
            endpoint="k_5m",
            records=_bars_on(start),
            fetched_at="2026-01-06T09:00:00+08:00",
        )

    monkeypatch.setattr(refresh_mod.baostock, "fetch_calendar", fake_calendar)
    monkeypatch.setattr(refresh_mod.baostock, "fetch_daily", fake_daily)
    monkeypatch.setattr(refresh_mod.baostock, "fetch_bars_5m", fake_bars)


def _break_optional_only(monkeypatch: pytest.MonkeyPatch) -> None:
    from aby_data.errors import SourceUnavailable

    def _fail(*args, **kwargs):
        raise SourceUnavailable("optional channel down", details={"module": "akshare"})

    for module, names in (
        (refresh_mod.akshare_news, ("fetch_news",)),
        (refresh_mod.akshare_social, ("fetch_guba",)),
        (refresh_mod.akshare_moneyflow, ("fetch_fundflow", "fetch_margin", "fetch_dragon_tiger")),
        (refresh_mod.holdings, ("fetch_holdings_proxy",)),
        (refresh_mod.pcf, ("fetch_pcf", "fetch_monthly_weights", "fetch_nav")),
    ):
        for name in names:
            monkeypatch.setattr(module, name, _fail)


def test_real_refresh_writes_replay_day_sealed_bars_and_scores(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Outcome bars must land in sealed/, never in baseline/.

    Before this fix a live refresh wrote zero sealed rows, so every real
    snapshot returned score.blockedReason == 'missing_truth'.
    """
    _stub_market_sources(monkeypatch)
    _break_optional_only(monkeypatch)
    out, manifest = refresh_mod.run_refresh(
        symbol="510300",
        replay_date="2026-01-06",
        baseline_date="2026-01-05",
        out_dir=str(tmp_path / "snap"),
    )
    sealed = parse_jsonl((Path(out) / "sealed/outcome_bars_5m.jsonl").read_text(encoding="utf-8"))
    assert len(sealed) == 48
    assert {bar["tradeDate"] for bar in sealed} == {"2026-01-06"}
    assert sealed[-1]["close"] == 4.036

    baseline_bars = parse_jsonl((Path(out) / "baseline/bars_5m.jsonl").read_text(encoding="utf-8"))
    assert {bar["tradeDate"] for bar in baseline_bars} == {"2026-01-05"}

    daily = parse_jsonl((Path(out) / "baseline/daily.jsonl").read_text(encoding="utf-8"))
    assert [row["tradeDate"] for row in daily] == ["2026-01-05"], "replay-day close leaked into baseline"

    assert manifest["sealed"]["paths"] == ["sealed/outcome_bars_5m.jsonl"]
    assert manifest["sealed"]["scoringAllowed"] is True
    assert validate_snapshot(out)["overall"] != "blocked"


def test_optional_channel_failure_does_not_abort_strict_refresh(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Market bars are required; news/sentiment/moneyflow/holdings/pcf are not.

    A missing akshare endpoint used to abort the whole strict refresh, so a
    real snapshot could never be produced by a version that lacks stock_guba_em.
    """
    _stub_market_sources(monkeypatch)
    _break_optional_only(monkeypatch)
    out, manifest = refresh_mod.run_refresh(
        symbol="510300",
        replay_date="2026-01-06",
        baseline_date="2026-01-05",
        out_dir=str(tmp_path / "snap"),
    )
    datasets = {entry["dataset"] for entry in manifest["missing"]}
    assert {"news", "sentiment", "moneyflow", "holdings_proxy", "etf_nav"} <= datasets
    assert all(entry.get("reason") for entry in manifest["missing"] if entry["dataset"] != "pcf_weights")
    assert manifest["readiness"]["market"]["state"] == "ready"


def test_required_source_failure_still_aborts_strict_refresh(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from aby_data.errors import SourceUnavailable

    _stub_market_sources(monkeypatch)
    _break_optional_only(monkeypatch)

    def _fail(*args, **kwargs):
        raise SourceUnavailable("baostock is down", details={"module": "baostock"})

    monkeypatch.setattr(refresh_mod.baostock, "fetch_bars_5m", _fail)
    with pytest.raises(SourceUnavailable):
        refresh_mod.run_refresh(
            symbol="510300",
            replay_date="2026-01-06",
            baseline_date="2026-01-05",
            out_dir=str(tmp_path / "snap2"),
        )
