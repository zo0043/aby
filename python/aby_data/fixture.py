"""Offline, deterministic 510300 fixture generator.

This is a Python port of ``packages/data/src/fixture.ts``: same RNG, same
session layout, same news timestamps, same manifest shape. It never reads the
clock and never touches the network, so two runs with the same seed produce
byte-identical files and therefore the same ``snapshot_id``.

The values are synthetic (``sourceMark = simulated``); the PCF/weights block
and holding proxy are explicitly proxy/simulated and must not be scored.
"""

from __future__ import annotations

import math
from datetime import date, timedelta

from .snapshot import SnapshotData, write_snapshot
from .timeutil import bar_slots, day_at, normalize_date

DEFAULT_REPLAY = "2026-01-06"
DEFAULT_BASELINE = "2026-01-05"
DEFAULT_SEED = 42
DEFAULT_START_PRICE = 4.0
FIXTURE_CREATED = "T16:00:00+08:00"


def _u32(value: int) -> int:
    return value & 0xFFFFFFFF


def _i32(value: int) -> int:
    value = _u32(value)
    return value - 0x100000000 if value >= 0x80000000 else value


def _imul(a: int, b: int) -> int:
    """JavaScript ``Math.imul``: 32-bit signed multiply."""

    return _i32(_u32(a) * _u32(b))


class FixtureRng:
    """Bit-exact port of the mulberry32-style generator in fixture.ts."""

    def __init__(self, seed: int) -> None:
        self.state = _u32(seed) or 1

    def next(self) -> float:
        self.state = _u32(self.state + 0x6D2B79F5)
        t = self.state
        t = _imul(t ^ (_u32(t) >> 15), t | 1)
        t = _i32(_u32(t) ^ _u32(_i32(t + _imul(_u32(t) ^ (_u32(t) >> 7), t | 61))))
        return _u32(_u32(t) ^ (_u32(t) >> 14)) / 4294967296.0

    def range(self, low: float, high: float) -> float:
        return low + self.next() * (high - low)


def _round(value: float) -> int:
    """JavaScript ``Math.round`` (half up) for the values used here."""

    return math.floor(value + 0.5)


def _price(value: float) -> float:
    return _round(value * 1000) / 1000.0


def _bars(
    day: str,
    start_price: float,
    seed: int,
    drift: float,
    bars: int,
    *,
    mark: str = "simulated",
) -> list[dict]:
    rng = FixtureRng(seed)
    price = start_price
    out: list[dict] = []
    for slot in bar_slots(day, bars):
        open_ = price
        ret = drift / 48.0 + rng.range(-0.0018, 0.0018)
        close = max(0.1, _price(open_ * (1.0 + ret)))
        high = _price(max(open_, close) * (1.0 + rng.range(0.0001, 0.0012)))
        low = _price(min(open_, close) * (1.0 - rng.range(0.0001, 0.0012)))
        volume = _round(rng.range(1_800_000, 7_500_000) / 100.0) * 100
        mid = (open_ + close) / 2.0
        out.append(
            {
                "barId": f"bar-{day}-{slot['index']}",
                "symbol": "510300",
                "tradeDate": day,
                "index": slot["index"],
                "session": slot["session"],
                "start": slot["start"],
                "end": slot["end"],
                "open": open_,
                "high": max(high, open_, close),
                "low": min(low, open_, close),
                "close": close,
                "volume": volume,
                "amount": _round(volume * mid * 100.0),
                "vwap": _price(mid),
                "limitUp": _price(start_price * 1.1),
                "limitDown": _price(start_price * 0.9),
                "isAuction": False,
                "sourceMark": mark,
                "availableAt": slot["end"],
            }
        )
        price = close
    return out


def _daily(day: str, bars: list[dict], prior_close: float) -> dict:
    first, last = bars[0], bars[-1]
    return {
        "symbol": "510300",
        "tradeDate": day,
        "preClose": prior_close,
        "open": first["open"],
        "high": max(bar["high"] for bar in bars),
        "low": min(bar["low"] for bar in bars),
        "close": last["close"],
        "volume": sum(bar["volume"] for bar in bars),
        "amount": sum(bar["amount"] for bar in bars),
        "turnoverRate": 0.018,
        "pctChange": round(last["close"] / prior_close - 1.0, 6),
        "sourceMark": "simulated",
        "availableAt": last["availableAt"],
    }


def _news(baseline: str, replay: str) -> list[dict]:
    rows = [
        ("n1", "政策面释放稳增长信号，市场关注流动性", f"{baseline}T16:30:00+08:00", f"{baseline}T17:00:00+08:00", 0.68, 0.9, "财联社"),
        ("n2", "海外市场隔夜回落，科技板块承压", f"{replay}T08:20:00+08:00", f"{replay}T08:50:00+08:00", 0.32, 0.8, "公开 RSS"),
        ("n3", "北向资金早盘净流入，权重股获关注", f"{replay}T10:12:00+08:00", f"{replay}T10:42:00+08:00", 0.62, 0.75, "东方财富"),
        ("n4", "尾盘监管传闻扰动，量化交易受关注", f"{replay}T14:28:00+08:00", f"{replay}T14:58:00+08:00", 0.22, 0.85, "公开新闻"),
    ]
    out = []
    for news_id, title, published, available, tone, salience, source in rows:
        out.append(
            {
                "newsId": news_id,
                "title": title,
                "body": f"{title}。这是本地 fixture 生成的模拟新闻正文，用于开发与测试，不代表真实事件。",
                "sourceName": source,
                "symbols": ["510300"],
                "category": "fixture",
                "tone": tone,
                "salience": salience,
                "publishedAt": published,
                "availableAt": available,
                "sourceMark": "simulated",
                "untrusted": True,
            }
        )
    return out


def _social(baseline: str, replay: str) -> list[dict]:
    return [
        {
            "asOf": f"{baseline}T15:00:00+08:00",
            "heat": 0.48,
            "sentiment": 0.54,
            "bearishShare": 0.31,
            "bullishShare": 0.43,
            "sampleSize": 8200,
            "methodVersion": "fixture-1",
            "sourceMark": "simulated",
        },
        {
            "asOf": f"{replay}T09:20:00+08:00",
            "heat": 0.61,
            "sentiment": 0.57,
            "bearishShare": 0.27,
            "bullishShare": 0.48,
            "sampleSize": 12300,
            "methodVersion": "fixture-1",
            "sourceMark": "simulated",
        },
        {
            "asOf": f"{replay}T10:40:00+08:00",
            "heat": 0.72,
            "sentiment": 0.61,
            "bearishShare": 0.22,
            "bullishShare": 0.55,
            "sampleSize": 16000,
            "methodVersion": "fixture-1",
            "sourceMark": "simulated",
        },
    ]


def _fundflow(baseline: str, replay: str) -> list[dict]:
    return [
        {
            "asOf": f"{baseline}T18:00:00+08:00",
            "mainNetInflow": 280_000_000,
            "superLarge": 160_000_000,
            "large": 120_000_000,
            "medium": -40_000_000,
            "small": -70_000_000,
            "northboundNet": 90_000_000,
            "marginBalance": 1_400_000_000,
            "dragonTigerNet": 30_000_000,
            "sourceMark": "simulated",
        },
        {
            "asOf": f"{replay}T09:20:00+08:00",
            "mainNetInflow": 120_000_000,
            "superLarge": 80_000_000,
            "large": 40_000_000,
            "medium": -20_000_000,
            "small": -30_000_000,
            "northboundNet": 55_000_000,
            "marginBalance": 1_420_000_000,
            "dragonTigerNet": 10_000_000,
            "sourceMark": "simulated",
        },
    ]


def _holdings(baseline: str) -> list[dict]:
    return [
        {
            "asOf": f"{baseline}T18:00:00+08:00",
            "symbol": "510300",
            "holderAccounts": 182_000,
            "retailPositionEst": 0.46,
            "institutionPositionEst": 0.31,
            "marginBalance": 1_400_000_000,
            "etfShares": 2_800_000_000,
            "confidenceLow": 0.39,
            "confidenceHigh": 0.53,
            "lagDays": 1,
            "methodVersion": "fixture-proxy-1",
            "sourceMark": "proxy",
        }
    ]


def _pcf(replay_date: str, prior_close: float) -> dict:
    return {
        "asOf": f"{replay_date}T08:30:00+08:00",
        "etfSymbol": "510300",
        "indexCode": "000300",
        "nav": _price(prior_close),
        "creationUnit": 900_000,
        "constituents": [
            {"symbol": "600519", "weight": 0.052, "shares": 1200, "cashComponent": 0},
            {"symbol": "300750", "weight": 0.041, "shares": 3300, "cashComponent": 0},
            {"symbol": "601318", "weight": 0.035, "shares": 5100, "cashComponent": 0},
        ],
        "sourceMark": "proxy",
        "lagDays": 0,
        "fallback": True,
    }


def _nav(baseline_date: str, prior_close: float) -> dict:
    return {
        "asOf": f"{baseline_date}T20:00:00+08:00",
        "etfSymbol": "510300",
        "nav": _price(prior_close),
        "iopv": _price(prior_close),
        "premiumDiscount": 0,
        "sourceMark": "simulated",
    }


def _calendar(replay_date: str, days: int = 10) -> list[dict]:
    current = date.fromisoformat(replay_date)
    chosen: list[str] = []
    while len(chosen) < days:
        if current.weekday() < 5:
            chosen.append(current.isoformat())
        current -= timedelta(days=1)
    chosen.reverse()
    return [
        {
            "exchange": "SSE",
            "tradeDate": day,
            "isTradingDay": True,
            "session": "regular",
            "openTime": "09:30",
            "closeTime": "15:00",
            "halfDay": False,
            "source": "fixture",
            "sourceMark": "simulated",
        }
        for day in chosen
    ]


def build_fixture(
    *,
    symbol: str = "510300",
    replay_date: str = DEFAULT_REPLAY,
    baseline_date: str = DEFAULT_BASELINE,
    seed: int = DEFAULT_SEED,
    bars: int = 48,
    include_sealed: bool = False,
    start_price: float = DEFAULT_START_PRICE,
) -> SnapshotData:
    replay = normalize_date(replay_date)
    baseline = normalize_date(baseline_date)
    baseline_bars = _bars(baseline, start_price, seed, 0.002, bars)
    prior_close = baseline_bars[-1]["close"]
    sealed_bars = _bars(replay, prior_close, seed + 1, 0.008, bars) if include_sealed else []
    created = f"{replay}{FIXTURE_CREATED}"
    return SnapshotData(
        symbol=symbol,
        replay_date=replay,
        baseline_trade_date=baseline,
        baseline_as_of=day_at(baseline, 15, 0),
        readiness_as_of=day_at(replay, 9, 15),
        created_at=created,
        bars=baseline_bars,
        daily=[_daily(baseline, baseline_bars, start_price)],
        calendar=_calendar(replay),
        news=_news(baseline, replay),
        social=_social(baseline, replay),
        fundflow=_fundflow(baseline, replay),
        holdings=_holdings(baseline),
        pcf=_pcf(replay, prior_close),
        nav=_nav(baseline, prior_close),
        sealed_bars=sealed_bars,
        include_sealed=include_sealed,
        synthetic=True,
        seed=seed,
        sources=[
            {
                "id": "fixture",
                "datasets": ["bars_5m", "news", "social", "fundflow", "holdings", "pcf", "nav"],
                "fetchedAt": created,
            }
        ],
        missing=[{"dataset": "pcf_weights", "field": "*", "count": 1, "policy": "proxy fallback"}],
        index_code="000300",
        expected_bars=bars,
        generator={"name": "aby_data", "version": "0.1.0", "python": "fixture"},
    )


def generate_fixture(
    out_dir: str,
    *,
    symbol: str = "510300",
    replay_date: str = DEFAULT_REPLAY,
    baseline_date: str = DEFAULT_BASELINE,
    seed: int = DEFAULT_SEED,
    bars: int = 48,
    include_sealed: bool = False,
    force: bool = False,
) -> tuple[str, dict]:
    data = build_fixture(
        symbol=symbol,
        replay_date=replay_date,
        baseline_date=baseline_date,
        seed=seed,
        bars=bars,
        include_sealed=include_sealed,
    )
    path, manifest = write_snapshot(out_dir, data, force=force, fixture=True)
    return str(path), manifest
