"""BaoStock adapter: 5-minute bars, daily bars, trading calendar.

BaoStock is imported lazily inside the fetch functions. All ``clean_*``
helpers are pure and receive already-decoded rows, which is how the offline
tests exercise 48-bar coverage, duplicate detection, gaps and timezone
normalization without a network call.

Unit conventions: volume is shares/units, amount is CNY, prices are kept to 3
decimals. BaoStock's 5-minute ``time`` column is the *end* of the bar
(``20260105093500000`` == 09:35), so ``start = end - slot length``.
"""

from __future__ import annotations

from typing import Any, Iterable

from ..errors import BarGap, DuplicateBars, SchemaInvalid, SourceError
from ..ratelimit import RateLimiter
from ..records import audit_fields, make_bar, make_daily, num, pick, record_digest
from ..timeutil import (
    BARS_PER_NORMAL_DAY,
    bar_slots,
    coverage_window,
    day_at,
    normalize_date,
    slot_for_end,
)
from .base import RawBatch, now_shanghai, require, wrap_source_error

BARS_SOURCE = "baostock"
_ENDPOINT_BARS = "query_history_k_data_plus"
_LIMITER = RateLimiter(max_calls=1, period=1.0)

# 5-minute bars: preclose and tradestatus are not valid for frequency='5'
# (BaoStock returns error 10004012). Only use fields confirmed to work.
_BAR_FIELDS = "date,time,code,open,high,low,close,volume,amount,adjustflag"
_DAILY_FIELDS = "date,code,open,high,low,close,preclose,volume,amount,adjustflag,turn,tradestatus,pctChg"


# --------------------------------------------------------------------------- #
# Pure cleaning
# --------------------------------------------------------------------------- #


def clean_bars_5m(
    rows: Iterable[dict[str, Any]],
    *,
    symbol: str,
    trade_date: str,
    prior_close: float | None = None,
    expected: int = BARS_PER_NORMAL_DAY,
    source_mark: str = "real",
    fetched_at: str | None = None,
    raw_path: str | None = None,
) -> list[dict[str, Any]]:
    """Normalize BaoStock 5m rows, dedupe, sort, and assert full coverage.

    Raises ``DUPLICATE_BARS`` when the same slot appears twice with different
    values and ``BAR_GAP`` when any expected slot is absent. Missing optional
    numbers (volume/amount) become ``None``; they are never zero-filled.
    """

    day = normalize_date(trade_date)
    slots = bar_slots(day, expected)
    by_slot: dict[int, dict[str, Any]] = {}
    for raw in rows:
        status = str(pick(raw, "tradestatus", "tradeStatus") or "1").strip()
        if status == "0":
            continue
        stamp = pick(raw, "time", "end", "bar_end", "date")
        if stamp is None:
            raise SchemaInvalid("5m bar row has no timestamp", details={"symbol": symbol})
        slot = slot_for_end(stamp, day, expected)
        if slot is None:
            raise SchemaInvalid(
                f"unexpected 5m bar end timestamp {stamp!r} for {day}",
                details={"symbol": symbol, "timestamp": str(stamp)},
            )
        index = int(slot["index"])
        close = num(pick(raw, "close"))
        open_ = num(pick(raw, "open"))
        high = num(pick(raw, "high"))
        low = num(pick(raw, "low"))
        if close is None or open_ is None or high is None or low is None:
            raise SchemaInvalid(
                "5m bar is missing required OHLC",
                details={"symbol": symbol, "timestamp": str(stamp)},
            )
        volume = num(pick(raw, "volume"))
        amount = num(pick(raw, "amount"))
        missing = []
        if volume is None:
            missing.append("volume")
        if amount is None:
            missing.append("amount")
        record = make_bar(
            symbol=symbol,
            trade_date=day,
            index=index,
            session=str(slot["session"]),
            start=str(slot["start"]),
            end=str(slot["end"]),
            open_=open_,
            high=high,
            low=low,
            close=close,
            volume=None if volume is None else int(round(volume)),
            amount=amount,
            prior_close=prior_close,
            source_mark=source_mark,
            available_at=str(slot["end"]),
            missing_fields=missing,
            extras=audit_fields(
                dataset="bars_5m",
                source=BARS_SOURCE,
                endpoint=_ENDPOINT_BARS,
                transform_version="clean-1.0.0",
                fetched_at=fetched_at,
                raw_path=raw_path,
                upstream_id=str(pick(raw, "code") or symbol),
                published_at=str(slot["end"]),
                record_id="sha256:" + record_digest("bars_5m", symbol, day, index),
            ),
        )
        previous = by_slot.get(index)
        if previous is not None:
            same = all(
                str(previous.get(key)) == str(record.get(key))
                for key in ("open", "high", "low", "close", "volume", "amount")
            )
            if same:
                continue
            raise DuplicateBars(
                "conflicting duplicate 5m bar for the same slot",
                details={"symbol": symbol, "tradeDate": day, "index": index},
            )
        by_slot[index] = record

    bars = [by_slot[key] for key in sorted(by_slot)]
    missing_indices = [slot["index"] for slot in slots if int(slot["index"]) not in by_slot]
    if missing_indices:
        raise BarGap(
            f"5m bars incomplete: {len(bars)}/{expected} present",
            details={
                "symbol": symbol,
                "tradeDate": day,
                "missingIndices": missing_indices,
                "missingBars": len(missing_indices),
            },
        )
    return bars


def bar_coverage(bars: list[dict[str, Any]], expected: int = BARS_PER_NORMAL_DAY) -> dict[str, Any]:
    return coverage_window(bars, expected)


def clean_daily(
    rows: Iterable[dict[str, Any]],
    *,
    symbol: str,
    available_at: str | None = None,
    source_mark: str = "real",
    fetched_at: str | None = None,
) -> list[dict[str, Any]]:
    """Normalize daily rows. ``turn``/``pctChg`` are percent -> fraction."""

    out: list[dict[str, Any]] = []
    for raw in rows:
        day = normalize_date(pick(raw, "date", "trade_date"))
        close = num(pick(raw, "close"))
        open_ = num(pick(raw, "open"))
        high = num(pick(raw, "high"))
        low = num(pick(raw, "low"))
        if close is None or open_ is None or high is None or low is None:
            raise SchemaInvalid("daily bar is missing required OHLC", details={"symbol": symbol, "date": day})
        volume = num(pick(raw, "volume"))
        amount = num(pick(raw, "amount"))
        turnover = num(pick(raw, "turn"))
        pct = num(pick(raw, "pctChg", "pct_change"))
        missing = [name for name, value in (("volume", volume), ("amount", amount), ("turnoverRate", turnover)) if value is None]
        out.append(
            make_daily(
                symbol=symbol,
                trade_date=day,
                pre_close=num(pick(raw, "preclose", "pre_close")),
                open_=open_,
                high=high,
                low=low,
                close=close,
                volume=None if volume is None else int(round(volume)),
                amount=amount,
                turnover_rate=None if turnover is None else turnover / 100.0,
                pct_change=None if pct is None else pct / 100.0,
                source_mark=source_mark,
                available_at=available_at or day_at(day, 15, 30),
                missing_fields=missing,
                extras=audit_fields(
                    dataset="bars_daily",
                    source=BARS_SOURCE,
                    endpoint=_ENDPOINT_BARS,
                    transform_version="clean-1.0.0",
                    fetched_at=fetched_at,
                    upstream_id=str(pick(raw, "code") or symbol),
                    published_at=day_at(day, 15, 30),
                    record_id="sha256:" + record_digest("bars_daily", symbol, day),
                ),
            )
        )
    return out


def clean_calendar(rows: Iterable[dict[str, Any]], *, exchange: str = "SSE") -> list[dict[str, Any]]:
    """Normalize ``query_trade_dates`` rows. Calendar is visible all year."""

    out: list[dict[str, Any]] = []
    for raw in rows:
        day = normalize_date(pick(raw, "calendar_date", "date", "trade_date"))
        flag = pick(raw, "is_trading_day", "isTradingDay")
        if flag is None:
            raise SchemaInvalid("calendar row is missing is_trading_day", details={"date": day})
        text = str(flag).strip()
        if text not in {"0", "1"}:
            raise SchemaInvalid("calendar is_trading_day must be 0 or 1", details={"date": day, "value": text})
        trading = text == "1"
        out.append(
            {
                "exchange": exchange,
                "tradeDate": day,
                "isTradingDay": trading,
                "session": "regular" if trading else "closed",
                "openTime": "09:30" if trading else None,
                "closeTime": "15:00" if trading else None,
                "halfDay": False,
                "source": BARS_SOURCE,
                "sourceMark": "real",
                "availableAt": f"{day[:4]}-01-01T00:00:00+08:00",
            }
        )
    return sorted(out, key=lambda row: row["tradeDate"])


def previous_trading_day(calendar: list[dict[str, Any]], before: str) -> str | None:
    """Last trading day strictly before ``before`` (ISO dates compare safely)."""

    day = normalize_date(before)
    candidates = [row["tradeDate"] for row in calendar if row.get("isTradingDay") and row["tradeDate"] < day]
    return max(candidates) if candidates else None


def trading_days_between(calendar: list[dict[str, Any]], start: str, end: str) -> int:
    return sum(
        1
        for row in calendar
        if row.get("isTradingDay") and normalize_date(start) <= row["tradeDate"] <= normalize_date(end)
    )


# --------------------------------------------------------------------------- #
# Live fetch (network; never called by the test suite)
# --------------------------------------------------------------------------- #


def _collect(cursor: Any, fields: Iterable[str]) -> list[dict[str, Any]]:
    names = list(cursor.fields or fields)
    rows: list[dict[str, Any]] = []
    while cursor.next():
        rows.append(dict(zip(names, cursor.get_row_data())))
    return rows


def _query(fields: str, code: str, start: str, end: str, frequency: str) -> list[dict[str, Any]]:
    bs = require("baostock", "pip install baostock")
    _LIMITER.acquire()
    login = None
    try:
        login = bs.login()
        if getattr(login, "error_code", "0") != "0":
            raise SourceError(
                "baostock login failed",
                details={"source": BARS_SOURCE, "error": getattr(login, "error_msg", "")},
            )
        result = bs.query_history_k_data_plus(
            code,
            fields,
            start_date=normalize_date(start),
            end_date=normalize_date(end),
            frequency=frequency,
            adjustflag="3",
        )
        if getattr(result, "error_code", "0") != "0":
            raise SourceError(
                "baostock query failed",
                details={
                    "source": BARS_SOURCE,
                    "endpoint": _ENDPOINT_BARS,
                    "error": getattr(result, "error_msg", ""),
                },
            )
        return _collect(result, fields.split(","))
    except SourceError:
        raise
    except Exception as exc:  # pragma: no cover - network path
        raise wrap_source_error(exc, source=BARS_SOURCE, endpoint=_ENDPOINT_BARS) from exc
    finally:
        if login is not None:
            try:
                bs.logout()
            except Exception:  # pragma: no cover - logout best effort
                pass


def fetch_bars_5m(symbol: str, start: str, end: str, *, code_prefix: str = "sh") -> RawBatch:
    code = symbol if "." in symbol else f"{code_prefix}.{symbol}"
    rows = _query(_BAR_FIELDS, code, start, end, "5")
    return RawBatch(
        dataset="bars_5m",
        source=BARS_SOURCE,
        endpoint=_ENDPOINT_BARS,
        records=rows,
        fetched_at=now_shanghai(),
    )


def fetch_daily(symbol: str, start: str, end: str, *, code_prefix: str = "sh") -> RawBatch:
    code = symbol if "." in symbol else f"{code_prefix}.{symbol}"
    rows = _query(_DAILY_FIELDS, code, start, end, "d")
    return RawBatch(
        dataset="bars_daily",
        source=BARS_SOURCE,
        endpoint=_ENDPOINT_BARS,
        records=rows,
        fetched_at=now_shanghai(),
    )


def fetch_calendar(year_or_start: int | str, end: str | None = None) -> RawBatch:
    if end is None and isinstance(year_or_start, int):
        start = f"{year_or_start}-01-01"
        end = f"{year_or_start}-12-31"
    else:
        start = normalize_date(year_or_start)
        end = normalize_date(end or start)
    bs = require("baostock", "pip install baostock")
    _LIMITER.acquire()
    login = None
    try:
        login = bs.login()
        if getattr(login, "error_code", "0") != "0":
            raise SourceError("baostock login failed", details={"source": BARS_SOURCE})
        result = bs.query_trade_dates(start_date=start, end_date=end)
        if getattr(result, "error_code", "0") != "0":
            raise SourceError(
                "baostock calendar query failed",
                details={"source": BARS_SOURCE, "endpoint": "query_trade_dates"},
            )
        rows: list[dict[str, Any]] = []
        while result.next():
            rows.append(dict(zip(result.fields, result.get_row_data())))
    except SourceError:
        raise
    except Exception as exc:  # pragma: no cover - network path
        raise wrap_source_error(exc, source=BARS_SOURCE, endpoint="query_trade_dates") from exc
    finally:
        if login is not None:
            try:
                bs.logout()
            except Exception:  # pragma: no cover
                pass
    return RawBatch(
        dataset="calendar",
        source=BARS_SOURCE,
        endpoint="query_trade_dates",
        records=rows,
        fetched_at=now_shanghai(),
    )


def next_trading_days(calendar: list[dict[str, Any]], after: str, count: int = 5) -> list[str]:
    day = normalize_date(after)
    days = [row["tradeDate"] for row in calendar if row.get("isTradingDay") and row["tradeDate"] > day]
    return days[:count]
