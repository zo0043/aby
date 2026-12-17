"""AkShare money-flow adapter: fund flow, margin financing, dragon-tiger list.

Money is CNY. Every missing component is ``None`` -- never 0 -- so the TS
layer can distinguish "0 net inflow" from "unknown". Source-published values
are ``real``; anything computed from bars would be ``proxy`` (not done here).
"""

from __future__ import annotations

from typing import Any, Iterable

from ..errors import SchemaInvalid
from ..records import make_fund_flow, num, pick
from ..timeutil import day_at, normalize_date
from .base import RawBatch, now_shanghai, require, table_records, wrap_source_error

FLOW_SOURCE = "akshare:eastmoney"
FLOW_ENDPOINT = "stock_individual_fund_flow"
MARGIN_ENDPOINT = "stock_margin_detail_sse"
LHB_ENDPOINT = "stock_lhb_detail_em"


def money(value: object) -> float | None:
    """Parse CNY values such as ``"1.23亿"`` / ``"4,500万"`` / ``"12.5"``."""

    if value is None or isinstance(value, (int, float)):
        return num(value)
    text = str(value).strip().replace(",", "").replace("元", "")
    if not text or text in {"-", "--"}:
        return None
    multiplier = 1.0
    if text.endswith("亿"):
        multiplier = 1e8
        text = text[:-1]
    elif text.endswith("万"):
        multiplier = 1e4
        text = text[:-1]
    number = num(text)
    return None if number is None else number * multiplier


def _trade_date(row: dict[str, Any], fallback: str | None) -> str:
    raw = pick(row, "日期", "date", "trade_date", "tradeDate") or fallback
    if raw is None:
        raise SchemaInvalid("fund-flow row has no trade date")
    return normalize_date(raw)


def clean_fundflow_row(
    row: dict[str, Any],
    *,
    symbol: str,
    trade_date: str | None = None,
    as_of: str | None = None,
    source_mark: str = "real",
) -> dict[str, Any]:
    day = _trade_date(row, trade_date)
    stamp = as_of or day_at(day, 18, 0)
    return make_fund_flow(
        as_of=stamp,
        main_net_inflow=money(pick(row, "主力净流入-净额", "main_net_inflow", "mainNetInflow")),
        super_large=money(pick(row, "超大单净流入-净额", "super_large", "superLarge")),
        large=money(pick(row, "大单净流入-净额", "large")),
        medium=money(pick(row, "中单净流入-净额", "medium")),
        small=money(pick(row, "小单净流入-净额", "small")),
        northbound_net=money(pick(row, "北向资金净流入", "northbound_net", "northboundNet")),
        margin_balance=None,
        dragon_tiger_net=None,
        source_mark=source_mark,
        method="eastmoney_fund_flow",
        extras={"symbol": symbol, "tradeDate": day},
    )


def clean_margin(rows: Iterable[dict[str, Any]], *, symbol: str, trade_date: str) -> dict[str, Any] | None:
    """Extract margin balance for ``symbol``; ``None`` when no row matches."""

    rows = list(rows)
    match = None
    for row in rows:
        code = str(pick(row, "标的证券代码", "证券代码", "code", "symbol") or "").strip()
        if code == symbol:
            match = row
            break
    if match is None:
        return None
    return {
        "tradeDate": normalize_date(pick(match, "信用交易日期", "日期", "date") or trade_date),
        "marginBalance": money(pick(match, "融资余额", "margin_balance", "marginBalance")),
        "shortBalance": money(pick(match, "融券余额", "short_balance", "shortBalance")),
        "marginBuy": money(pick(match, "融资买入额", "margin_buy")),
        "shortSellVolume": num(pick(match, "融券卖出量", "short_sell_volume")),
    }


def clean_dragon_tiger(
    rows: Iterable[dict[str, Any]], *, symbol: str, trade_date: str
) -> list[dict[str, Any]]:
    """Normalize LHB rows for one symbol. Missing numbers stay ``None``."""

    out = []
    for row in rows:
        code = str(pick(row, "代码", "证券代码", "symbol", "code") or "").strip()
        if code and code != symbol:
            continue
        out.append(
            {
                "tradeDate": normalize_date(pick(row, "上榜日", "日期", "date") or trade_date),
                "symbol": symbol,
                "buy": money(pick(row, "买入额", "buy")),
                "sell": money(pick(row, "卖出额", "sell")),
                "netBuy": money(pick(row, "净买额", "净额", "net_buy", "netBuy")),
                "reason": pick(row, "上榜原因", "解读", "reason"),
            }
        )
    return out


def net_dragon_tiger(records: list[dict[str, Any]]) -> float | None:
    """Sum net buys only when every row has a value; otherwise ``None``."""

    if not records:
        return None
    if any(record.get("netBuy") is None for record in records):
        return None
    return float(sum(float(record["netBuy"]) for record in records))


def merge_fundflow(
    flow: dict[str, Any] | None,
    *,
    margin: dict[str, Any] | None = None,
    dragon_tiger: list[dict[str, Any]] | None = None,
    as_of: str | None = None,
) -> dict[str, Any] | None:
    """Fold flow + margin + LHB into one record without zero filling."""

    if flow is None and margin is None and not dragon_tiger:
        return None
    base = dict(flow or {})
    if margin is not None:
        base["marginBalance"] = margin.get("marginBalance")
    if dragon_tiger:
        base["dragonTigerNet"] = net_dragon_tiger(dragon_tiger)
    if as_of:
        from ..timeutil import isoformat_sh, parse_instant

        base["asOf"] = isoformat_sh(parse_instant(as_of))
    for key in (
        "mainNetInflow",
        "superLarge",
        "large",
        "medium",
        "small",
        "northboundNet",
        "marginBalance",
        "dragonTigerNet",
    ):
        base.setdefault(key, None)
    base.setdefault("sourceMark", "real")
    return base


def fetch_fundflow(symbol: str, trade_date: str) -> RawBatch:
    ak = require("akshare", "pip install akshare")
    try:
        # akshare >= 1.20.45 renamed stock_individual_fund_flow(stock=...) to
        # stock_fund_flow_individual_hist_em(symbol=...); the new endpoint also
        # returns ~120 trading days of history instead of a short tail, which the
        # caller filters by trade_date. Column names (主力净流入-净额 etc.) are
        # unchanged, so clean_fundflow_row's mapping keeps working.
        try:
            table = ak.stock_fund_flow_individual_hist_em(symbol=symbol, market="sh")
        except AttributeError:
            # akshare < 1.20.45 fallback
            table = ak.stock_individual_fund_flow(stock=symbol, market="sh")
    except Exception as exc:  # pragma: no cover - network path
        raise wrap_source_error(exc, source=FLOW_SOURCE, endpoint=FLOW_ENDPOINT) from exc
    return RawBatch(
        dataset="fundflow",
        source=FLOW_SOURCE,
        endpoint=FLOW_ENDPOINT,
        records=table_records(table),
        fetched_at=now_shanghai(),
    )


def fetch_margin(trade_date: str) -> RawBatch:
    ak = require("akshare", "pip install akshare")
    try:
        table = ak.stock_margin_detail_sse(date=normalize_date(trade_date).replace("-", ""))
    except Exception as exc:  # pragma: no cover - network path
        raise wrap_source_error(exc, source=FLOW_SOURCE, endpoint=MARGIN_ENDPOINT) from exc
    return RawBatch(
        dataset="margin",
        source=FLOW_SOURCE,
        endpoint=MARGIN_ENDPOINT,
        records=table_records(table),
        fetched_at=now_shanghai(),
    )


def fetch_dragon_tiger(trade_date: str) -> RawBatch:
    ak = require("akshare", "pip install akshare")
    day = normalize_date(trade_date)
    try:
        table = ak.stock_lhb_detail_em(start_date=day, end_date=day)
    except Exception as exc:  # pragma: no cover - network path
        raise wrap_source_error(exc, source=FLOW_SOURCE, endpoint=LHB_ENDPOINT) from exc
    return RawBatch(
        dataset="dragon_tiger",
        source=FLOW_SOURCE,
        endpoint=LHB_ENDPOINT,
        records=table_records(table),
        fetched_at=now_shanghai(),
    )
