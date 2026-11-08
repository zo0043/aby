"""Shanghai-exchange PCF adapter with monthly CSI weight fallback.

Two paths:

* ``parse_pcf`` -- pure parser for the current-day 510300 PCF (XML); refuses a
  file whose embedded trade date differs from the requested replay day, so
  today's PCF can never be replayed as history.
* ``monthly_weight_fallback`` -- CSI monthly constituent weights, explicitly
  ``proxy`` with ``fallback = true`` and ``lagDays`` measured from the publish
  date.

PCF data is ``real``; the monthly fallback is ``proxy``. When neither exists
the caller receives ``None`` and the readiness gate reports ``missing`` --
weights are never synthesized.
"""

from __future__ import annotations

import os
import xml.etree.ElementTree as ET
from typing import Any, Iterable

from ..errors import SchemaInvalid, SourceError, SourceUnavailable
from ..records import num, pick
from ..timeutil import day_at, days_between, normalize_date
from .base import RawBatch, now_shanghai, require, table_records, wrap_source_error

PCF_SOURCE = "sse:pcf"
PCF_ENDPOINT = "etf_pcf"
CSI_SOURCE = "csindex:weights"
CSI_ENDPOINT = "index_stock_cons_weight_csindex"
PCF_URL_ENV = "ABY_PCF_URL"
PCF_FILE_ENV = "ABY_PCF_FILE"


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower().replace("_", "")


def _text_by_names(root: ET.Element, names: Iterable[str]) -> str | None:
    wanted = {name.lower().replace("_", "") for name in names}
    for element in root.iter():
        if _local(element.tag) in wanted:
            text = (element.text or "").strip()
            if text:
                return text
    return None


def _pcf_components(root: ET.Element) -> list[ET.Element]:
    components = [element for element in root.iter() if _local(element.tag) in {"component", "constituent"}]
    return components


def parse_pcf(
    text: str | bytes,
    *,
    trade_date: str,
    etf_symbol: str = "510300",
    published_at: str | None = None,
) -> dict[str, Any]:
    """Parse an SSE PCF document into a TS-compatible ``PcfSnapshot``."""

    if isinstance(text, bytes):
        try:
            text = text.decode("utf-8")
        except UnicodeDecodeError:
            text = text.decode("gb18030", errors="replace")
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise SchemaInvalid("PCF document is not valid XML", details={"error": str(exc)}) from exc

    embedded_date = _text_by_names(root, ("tradedate", "date"))
    if embedded_date:
        embedded = normalize_date(embedded_date)
        target = normalize_date(trade_date)
        if embedded != target:
            raise SchemaInvalid(
                "PCF document is for a different trade date; refusing to replay it",
                details={"requested": target, "document": embedded},
            )

    fund_symbol = _text_by_names(root, ("fundsymbol", "etfsymbol", "fundcode"))
    if fund_symbol and fund_symbol.strip() != etf_symbol:
        raise SchemaInvalid(
            "PCF document is for a different ETF",
            details={"requested": etf_symbol, "document": fund_symbol.strip()},
        )

    creation_unit = num(_text_by_names(root, ("creationunit", "minimumredemptionunit", "unit")))
    if creation_unit is None or creation_unit <= 0:
        raise SchemaInvalid("PCF document has no valid creation unit")

    nav = num(_text_by_names(root, ("nav", "netassetvalue", "fundnav")))
    cash_component = num(_text_by_names(root, ("cashcomponent", "cashdifference")))

    constituents: list[dict[str, Any]] = []
    for component in _pcf_components(root):
        symbol = _text_by_names(component, ("instrumentid", "securityid", "code", "symbol"))
        if not symbol:
            continue
        shares = num(_text_by_names(component, ("quantity", "shares", "share")))
        weight = num(_text_by_names(component, ("weight", "ratio")))
        component_cash = num(_text_by_names(component, ("cashcomponent", "cash")))
        constituents.append(
            {
                "symbol": symbol.strip(),
                "weight": weight,
                "shares": None if shares is None else int(round(shares)),
                "cashComponent": component_cash,
            }
        )
    if not constituents:
        raise SchemaInvalid("PCF document contains no basket constituents")
    weights = [item["weight"] for item in constituents if item["weight"] is not None]
    if weights and max(weights) > 1.5:
        # SSE sometimes publishes weights in percent.
        for item in constituents:
            if item["weight"] is not None:
                item["weight"] = round(item["weight"] / 100.0, 6)

    stamp = published_at or day_at(trade_date, 8, 30)
    return {
        "asOf": stamp,
        "etfSymbol": etf_symbol,
        "indexCode": "000300",
        "nav": nav,
        "creationUnit": int(round(creation_unit)),
        "constituents": constituents,
        "sourceMark": "real",
        "lagDays": 0,
        "fallback": False,
        "pcfVersion": _text_by_names(root, ("pcfversion", "version")),
        "cashComponent": cash_component,
        "tradeDate": normalize_date(trade_date),
        "publishedAt": stamp,
        "provenance": {
            "source": PCF_SOURCE,
            "endpoint": PCF_ENDPOINT,
            "transformVersion": "pcf-1.0.0",
        },
    }


def _normalize_weights(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    parsed: list[dict[str, Any]] = []
    for row in rows:
        symbol = pick(row, "成分券代码", "品种代码", "证券代码", "symbol", "code", "constituent")
        weight = num(pick(row, "权重", "weight", "weight(%)"))
        if symbol is None or weight is None:
            continue
        parsed.append({"symbol": str(symbol).strip(), "weight": float(weight)})
    if not parsed:
        return []
    total = sum(item["weight"] for item in parsed)
    scale = 100.0 if total > 1.5 else 1.0
    for item in parsed:
        item["weight"] = round(item["weight"] / scale, 6)
    return parsed


def monthly_weight_fallback(
    rows: list[dict[str, Any]],
    *,
    etf_symbol: str = "510300",
    trade_date: str,
    publish_date: str,
    index_code: str = "000300",
    creation_unit: int | None = 900_000,
    nav: float | None = None,
) -> dict[str, Any] | None:
    """Build a proxy PCF from monthly CSI weights; ``None`` when no weights."""

    constituents = _normalize_weights(rows)
    if not constituents:
        return None
    lag_days = days_between(trade_date, publish_date)
    if lag_days < 0:
        raise SchemaInvalid(
            "weight publish date is after the trade date",
            details={"publishDate": publish_date, "tradeDate": trade_date},
        )
    stamp = day_at(publish_date, 9, 0)
    return {
        "asOf": stamp,
        "etfSymbol": etf_symbol,
        "indexCode": index_code,
        "nav": nav,
        "creationUnit": creation_unit,
        "constituents": [
            {
                "symbol": item["symbol"],
                "weight": item["weight"],
                # A monthly weight does not define a creation basket: leave
                # shares/cash unknown instead of writing zero.
                "shares": None,
                "cashComponent": None,
            }
            for item in constituents
        ],
        "sourceMark": "proxy",
        "lagDays": lag_days,
        "fallback": True,
        "publishDate": normalize_date(publish_date),
        "publishedAt": stamp,
        "provenance": {
            "source": CSI_SOURCE,
            "endpoint": CSI_ENDPOINT,
            "transformVersion": "weights-1.0.0",
        },
    }


def merge_pcf(
    current: dict[str, Any] | None,
    fallback: dict[str, Any] | None,
    *,
    readiness_as_of: str,
) -> dict[str, Any] | None:
    """Prefer a PCF that is visible by ``readiness_as_of``; else the fallback."""

    if current and str(current.get("asOf", "")) <= readiness_as_of:
        return current
    if fallback and str(fallback.get("asOf", "")) <= readiness_as_of:
        return fallback
    return None


def pcf_available_for_baseline(pcf: dict[str, Any] | None, baseline_as_of: str) -> bool:
    """Baseline weights must be published no later than T-1 15:00."""

    return bool(pcf and str(pcf.get("asOf", "")) <= baseline_as_of)


def fetch_pcf(
    trade_date: str,
    *,
    etf_symbol: str = "510300",
    timeout: float = 20.0,
) -> RawBatch:
    """Fetch the current-day PCF (network) or a local file from ``ABY_PCF_FILE``."""

    day = normalize_date(trade_date)
    local = os.environ.get(PCF_FILE_ENV)
    fetched_at = now_shanghai()
    if local:
        try:
            with open(local, "rb") as handle:
                raw = handle.read()
        except OSError as exc:
            raise SourceError(
                "ABY_PCF_FILE could not be read", details={"path": local, "error": str(exc)}
            ) from exc
        return RawBatch(
            dataset="pcf",
            source=PCF_SOURCE,
            endpoint=PCF_ENDPOINT,
            records=[{"tradeDate": day, "content": raw.decode("utf-8", errors="replace")}],
            raw_path=local,
            fetched_at=fetched_at,
        )

    requests = require("requests", "pip install requests")
    url = os.environ.get(PCF_URL_ENV) or (
        "https://query.sse.com.cn/commonSoaQuery.do?sqlId=ETF_PCF_NEW"
        f"&fundCode={etf_symbol}&tradeDate={day.replace('-', '')}"
    )
    headers = {
        "Referer": "https://www.sse.com.cn/",
        "User-Agent": "aby-data/0.1 (local research)",
    }
    try:
        response = requests.get(url, headers=headers, timeout=timeout)
    except Exception as exc:  # pragma: no cover - network path
        raise wrap_source_error(exc, source=PCF_SOURCE, endpoint=PCF_ENDPOINT) from exc
    if response.status_code != 200:
        raise SourceError(
            "PCF endpoint returned a non-200 status",
            details={"status": response.status_code, "url": url},
        )
    response.encoding = response.encoding or "utf-8"
    return RawBatch(
        dataset="pcf",
        source=PCF_SOURCE,
        endpoint=PCF_ENDPOINT,
        records=[{"tradeDate": day, "content": response.text}],
        fetched_at=fetched_at,
    )


def fetch_monthly_weights(index_code: str = "000300") -> RawBatch:
    ak = require("akshare", "pip install akshare")
    try:
        table = ak.index_stock_cons_weight_csindex(symbol=index_code)
    except Exception as exc:  # pragma: no cover - network path
        raise wrap_source_error(exc, source=CSI_SOURCE, endpoint=CSI_ENDPOINT) from exc
    return RawBatch(
        dataset="weights",
        source=CSI_SOURCE,
        endpoint=CSI_ENDPOINT,
        records=table_records(table),
        fetched_at=now_shanghai(),
    )


def clean_nav(rows: Iterable[dict[str, Any]], *, symbol: str, trade_date: str) -> dict[str, Any] | None:
    target = normalize_date(trade_date)
    for row in rows:
        day = pick(row, "净值日期", "日期", "date")
        if day is None:
            continue
        if normalize_date(day) != target:
            continue
        unit = num(pick(row, "单位净值", "nav", "单位净值(元)"))
        accumulated = num(pick(row, "累计净值", "累计净值(元)"))
        if unit is None:
            continue
        return {
            "asOf": day_at(target, 20, 0),
            "etfSymbol": symbol,
            "nav": round(unit, 3),
            "iopv": None,
            "premiumDiscount": None,
            "sourceMark": "real",
            "accumulatedNav": None if accumulated is None else round(accumulated, 3),
        }
    return None


def fetch_nav(symbol: str, trade_date: str) -> RawBatch:
    ak = require("akshare", "pip install akshare")
    day = normalize_date(trade_date).replace("-", "")
    try:
        table = ak.fund_etf_fund_info_em(fund=symbol, start_date=day, end_date=day)
    except Exception as exc:  # pragma: no cover - network path
        raise wrap_source_error(exc, source="akshare:eastmoney", endpoint="fund_etf_fund_info_em") from exc
    return RawBatch(
        dataset="etf_nav",
        source="akshare:eastmoney",
        endpoint="fund_etf_fund_info_em",
        records=table_records(table),
        fetched_at=now_shanghai(),
    )


def require_pcf_visibility(pcf: dict[str, Any], baseline_as_of: str) -> None:
    if not pcf_available_for_baseline(pcf, baseline_as_of):
        raise SourceUnavailable(
            "PCF/weights are not visible by the baseline as-of",
            details={"asOf": pcf.get("asOf"), "baselineAsOf": baseline_as_of},
        )
