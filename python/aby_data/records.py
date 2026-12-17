"""Record builders and conservative value parsing.

Rules enforced here (see data-design section 3):

* missing optional numbers become ``None`` -- never ``0``;
* prices are rounded to 3 decimals, money to 2, ratios to 6;
* every record carries ``sourceMark`` in ``real|proxy|simulated``;
* the JSONL business fields are camelCase because ``packages/data`` parses
  them directly in TypeScript.
"""

from __future__ import annotations

import html
import math
import re
from typing import Any, Iterable

from .errors import SchemaInvalid
from .hashing import sha256_hex
from .timeutil import isoformat_sh, normalize_date, parse_instant

SOURCE_MARKS = ("real", "proxy", "simulated")
PRICE_DIGITS = 3
MONEY_DIGITS = 2

_EMPTY_TOKENS = {"", "-", "--", "nan", "none", "null", "n/a", "na"}
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_ZERO_WIDTH = dict.fromkeys(map(ord, "\u200b\u200c\u200d\u2060\ufeff"))
_HTML_TAG = re.compile(r"<[^>]{0,200}>")
_WHITESPACE = re.compile(r"\s+")


def num(value: object) -> float | None:
    """Parse an optional number; ``None`` for blank/sentinel/invalid values."""

    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    else:
        text = str(value).strip().replace(",", "").replace("%", "")
        if text.lower() in _EMPTY_TOKENS:
            return None
        try:
            number = float(text)
        except ValueError:
            return None
    if math.isnan(number) or math.isinf(number):
        return None
    return number


def int_num(value: object) -> int | None:
    number = num(value)
    return None if number is None else int(round(number))


def required_str(value: object, *, field: str) -> str:
    text = "" if value is None else str(value).strip()
    if not text:
        raise SchemaInvalid(f"required field '{field}' is missing", details={"field": field})
    return text


def pick(row: dict[str, Any], *names: str) -> Any:
    """First present (non-None) column, supporting upstream aliases."""

    for name in names:
        if name in row and row[name] is not None:
            return row[name]
    return None


def round_to(value: float | None, digits: int) -> float | None:
    if value is None:
        return None
    return round(value + 0.0, digits)


def sanitize_text(value: object, *, limit: int | None = None, field: str = "text") -> str | None:
    """Strip HTML/control/zero-width chars and collapse whitespace.

    Returns ``None`` when the source value is absent: callers must not turn an
    absent body into an empty string or a zero score.
    """

    if value is None:
        return None
    text = html.unescape(str(value))
    text = _HTML_TAG.sub(" ", text)
    text = _CONTROL.sub("", text).translate(_ZERO_WIDTH)
    text = _WHITESPACE.sub(" ", text).strip()
    if not text:
        return None
    if limit is not None and len(text) > limit:
        text = text[: max(0, limit - 1)].rstrip() + "\u2026"
    return text


def record_digest(*parts: object) -> str:
    return sha256_hex("|".join("" if part is None else str(part) for part in parts))


def enum_mark(mark: str) -> str:
    if mark not in SOURCE_MARKS:
        raise SchemaInvalid(f"invalid sourceMark {mark!r}", details={"sourceMark": mark})
    return mark


def audit_fields(
    *,
    source: str,
    endpoint: str,
    transform_version: str,
    fetched_at: str | None,
    raw_path: str | None = None,
    upstream_id: str | None = None,
    dataset: str,
    published_at: str,
    ingested_at: str | None = None,
    record_id: str,
) -> dict[str, Any]:
    return {
        "recordId": record_id,
        "schemaVersion": "1.0.0",
        "dataset": dataset,
        "publishedAt": published_at,
        "ingestedAt": ingested_at or fetched_at or published_at,
        "provenance": {
            "source": source,
            "endpoint": endpoint,
            "rawPath": raw_path,
            "fetchedAt": fetched_at,
            "transformVersion": transform_version,
            "upstreamId": upstream_id,
        },
    }


def make_bar(
    *,
    symbol: str,
    trade_date: str,
    index: int,
    session: str,
    start: str,
    end: str,
    open_: float | None,
    high: float | None,
    low: float | None,
    close: float | None,
    volume: int | None,
    amount: float | None,
    prior_close: float | None,
    is_auction: bool = False,
    source_mark: str = "real",
    available_at: str | None = None,
    missing_fields: Iterable[str] = (),
    extras: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a TS-compatible ``Bar`` record. Required OHLC must be present."""

    if close is None or open_ is None or high is None or low is None:
        raise SchemaInvalid(
            "5m bar is missing required OHLC",
            details={"symbol": symbol, "end": end},
        )
    vwap = None
    if amount is not None and volume:
        vwap = round(amount / volume, PRICE_DIGITS)
    limit_up = round(prior_close * 1.1, PRICE_DIGITS) if prior_close else None
    limit_down = round(prior_close * 0.9, PRICE_DIGITS) if prior_close else None
    record: dict[str, Any] = {
        "barId": f"bar-{normalize_date(trade_date)}-{index}",
        "symbol": symbol,
        "tradeDate": normalize_date(trade_date),
        "index": index,
        "session": session,
        "start": isoformat_sh(parse_instant(start)),
        "end": isoformat_sh(parse_instant(end)),
        "open": round(open_, PRICE_DIGITS),
        "high": round(high, PRICE_DIGITS),
        "low": round(low, PRICE_DIGITS),
        "close": round(close, PRICE_DIGITS),
        "volume": volume,
        "amount": round_to(amount, MONEY_DIGITS),
        "vwap": vwap,
        "limitUp": limit_up,
        "limitDown": limit_down,
        "isAuction": bool(is_auction),
        "sourceMark": enum_mark(source_mark),
        "availableAt": available_at or isoformat_sh(parse_instant(end)),
    }
    missing = list(missing_fields)
    if missing:
        record["missingFields"] = missing
    if extras:
        record.update(extras)
    return record


def make_daily(
    *,
    symbol: str,
    trade_date: str,
    pre_close: float | None,
    open_: float | None,
    high: float | None,
    low: float | None,
    close: float | None,
    volume: int | None,
    amount: float | None,
    turnover_rate: float | None,
    pct_change: float | None,
    source_mark: str = "real",
    available_at: str | None = None,
    missing_fields: Iterable[str] = (),
    extras: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if close is None or open_ is None or high is None or low is None:
        raise SchemaInvalid(
            "daily bar is missing required OHLC",
            details={"symbol": symbol, "tradeDate": trade_date},
        )
    record: dict[str, Any] = {
        "symbol": symbol,
        "tradeDate": normalize_date(trade_date),
        "preClose": round_to(pre_close, PRICE_DIGITS),
        "open": round(open_, PRICE_DIGITS),
        "high": round(high, PRICE_DIGITS),
        "low": round(low, PRICE_DIGITS),
        "close": round(close, PRICE_DIGITS),
        "volume": volume,
        "amount": round_to(amount, MONEY_DIGITS),
        "turnoverRate": round_to(turnover_rate, 6),
        "pctChange": round_to(pct_change, 6),
        "sourceMark": enum_mark(source_mark),
        "availableAt": available_at,
    }
    missing = list(missing_fields)
    if missing:
        record["missingFields"] = missing
    if extras:
        record.update(extras)
    return record


def make_news(
    *,
    news_id: str,
    title: str,
    body: str | None,
    source_name: str,
    url: str | None,
    symbols: list[str],
    category: str,
    published_at: str,
    available_at: str,
    source_mark: str = "real",
    dedupe_hash: str,
    title_hash: str,
    tone: float | None = None,
    salience: float | None = None,
    extras: dict[str, Any] | None = None,
) -> dict[str, Any]:
    record: dict[str, Any] = {
        "newsId": news_id,
        "title": title,
        "body": body,
        "sourceName": source_name,
        "symbols": symbols,
        "category": category,
        "tone": tone,
        "salience": salience,
        "publishedAt": isoformat_sh(parse_instant(published_at)),
        "availableAt": isoformat_sh(parse_instant(available_at)),
        "sourceMark": enum_mark(source_mark),
        "untrusted": True,
        "dedupeHash": dedupe_hash,
        "titleHash": title_hash,
    }
    if url:
        record["url"] = url
    if tone is not None or salience is not None:
        # Derived sentiment is a proxy, never a source value.
        record["fieldMarks"] = {"tone": "proxy", "salience": "proxy"}
    if extras:
        record.update(extras)
    return record


def make_social_digest(
    *,
    as_of: str,
    heat: float | None,
    sentiment: float | None,
    bearish_share: float | None,
    bullish_share: float | None,
    sample_size: int,
    method_version: str,
    source_mark: str = "proxy",
    extras: dict[str, Any] | None = None,
) -> dict[str, Any]:
    record: dict[str, Any] = {
        "asOf": isoformat_sh(parse_instant(as_of)),
        "heat": heat,
        "sentiment": sentiment,
        "bearishShare": bearish_share,
        "bullishShare": bullish_share,
        "sampleSize": sample_size,
        "methodVersion": method_version,
        "sourceMark": enum_mark(source_mark),
    }
    if extras:
        record.update(extras)
    return record


def make_fund_flow(
    *,
    as_of: str,
    main_net_inflow: float | None,
    super_large: float | None,
    large: float | None,
    medium: float | None,
    small: float | None,
    northbound_net: float | None,
    margin_balance: float | None,
    dragon_tiger_net: float | None,
    source_mark: str = "real",
    method: str = "source",
    extras: dict[str, Any] | None = None,
) -> dict[str, Any]:
    record: dict[str, Any] = {
        "asOf": isoformat_sh(parse_instant(as_of)),
        "mainNetInflow": round_to(main_net_inflow, MONEY_DIGITS),
        "superLarge": round_to(super_large, MONEY_DIGITS),
        "large": round_to(large, MONEY_DIGITS),
        "medium": round_to(medium, MONEY_DIGITS),
        "small": round_to(small, MONEY_DIGITS),
        "northboundNet": round_to(northbound_net, MONEY_DIGITS),
        "marginBalance": round_to(margin_balance, MONEY_DIGITS),
        "dragonTigerNet": round_to(dragon_tiger_net, MONEY_DIGITS),
        "sourceMark": enum_mark(source_mark),
        "method": method,
    }
    if extras:
        record.update(extras)
    return record


def make_style_lane(
    *,
    lane_id: str,
    trade_date: str,
    index_code: str,
    index_name: str,
    close: float | None,
    return_pct: float | None,
    available_at: str,
    source_mark: str = "real",
    extras: dict[str, Any] | None = None,
) -> dict[str, Any]:
    record: dict[str, Any] = {
        "laneId": lane_id,
        "tradeDate": normalize_date(trade_date),
        "indexCode": index_code,
        "indexName": index_name,
        "close": round_to(close, 4),
        "returnPct": round_to(return_pct, 8),
        "availableAt": isoformat_sh(parse_instant(available_at)),
        "sourceMark": enum_mark(source_mark),
    }
    if extras:
        record.update(extras)
    return record


def make_holding_proxy(
    *,
    as_of: str,
    symbol: str,
    holder_accounts: int | None,
    retail_position_est: float | None,
    institution_position_est: float | None,
    margin_balance: float | None,
    etf_shares: int | None,
    confidence_low: float | None,
    confidence_high: float | None,
    lag_days: int,
    method_version: str,
    missing_fields: Iterable[str] = (),
    extras: dict[str, Any] | None = None,
) -> dict[str, Any]:
    record: dict[str, Any] = {
        "asOf": isoformat_sh(parse_instant(as_of)),
        "symbol": symbol,
        "holderAccounts": holder_accounts,
        "retailPositionEst": round_to(retail_position_est, 4),
        "institutionPositionEst": round_to(institution_position_est, 4),
        "marginBalance": round_to(margin_balance, MONEY_DIGITS),
        "etfShares": etf_shares,
        "confidenceLow": round_to(confidence_low, 4),
        "confidenceHigh": round_to(confidence_high, 4),
        "lagDays": int(lag_days),
        "methodVersion": method_version,
        "sourceMark": "proxy",
        "fieldMarks": {
            "retailPositionEst": "proxy",
            "institutionPositionEst": "proxy",
            "confidenceLow": "proxy",
            "confidenceHigh": "proxy",
        },
    }
    missing = list(missing_fields)
    if missing:
        record["missingFields"] = missing
    if extras:
        record.update(extras)
    return record
