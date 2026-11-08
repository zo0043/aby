"""Holdings proxy adapter: holder accounts, ETF shares, margin, position model.

Everything written by this module is ``sourceMark = proxy``. Position estimates
are deliberately conservative:

* institution share is only set when a quarterly disclosure hint is supplied;
* otherwise a *documented* retail-dispersion heuristic is used and flagged;
* the confidence band widens with ``lag_days`` and missing components;
* unknown components remain ``None`` (no zero fill).
"""

from __future__ import annotations

from typing import Any, Iterable

from ..errors import SourceError
from ..records import make_holding_proxy, num, pick
from ..timeutil import days_between, day_at, normalize_date
from .base import RawBatch, now_shanghai, require, table_records

HOLDINGS_SOURCE = "akshare:eastmoney"
METHOD_VERSION = "holdings-proxy-1"
REFERENCE_ACCOUNTS = 250_000.0

_HOLDER_ENDPOINTS = ("stock_zh_a_gdhs_detail_em", "fund_etf_holder_structure_sse")
_ETF_SHARE_ENDPOINT = "fund_etf_scale_sse"


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def estimate_positions(
    *,
    holder_accounts: int | None,
    institution_hint: float | None = None,
    lag_days: int = 0,
    missing_components: int = 0,
) -> dict[str, Any]:
    """Return retail/institution proxies plus a confidence band.

    Heuristic (documented, not data): retail participation rises with the
    number of holder accounts relative to a 250k reference; institution share
    is the complement of retail minus an assumed 15% strategic/other sleeve.
    The band is +/-8% widened by 0.4% per lag day and 3% per missing component,
    capped at +/-25%. When neither inputs are present everything is ``None``.
    """

    lag_days = max(0, int(lag_days))
    missing_components = max(0, int(missing_components))
    delta = _clamp(0.08 + 0.004 * lag_days + 0.03 * missing_components, 0.08, 0.25)

    if institution_hint is not None:
        hint = _clamp(float(institution_hint), 0.0, 1.0)
        institution = hint
        retail = _clamp(1.0 - hint, 0.0, 1.0)
        model = "institution_hint"
    elif holder_accounts is not None and holder_accounts > 0:
        dispersion = _clamp(float(holder_accounts) / REFERENCE_ACCOUNTS, 0.0, 1.0)
        retail = _clamp(0.30 + 0.45 * dispersion, 0.15, 0.80)
        institution = _clamp(1.0 - retail - 0.15, 0.05, 0.65)
        model = "holder_account_dispersion"
    else:
        return {
            "retailPositionEst": None,
            "institutionPositionEst": None,
            "confidenceLow": None,
            "confidenceHigh": None,
            "model": None,
            "delta": None,
        }

    return {
        "retailPositionEst": round(retail, 4),
        "institutionPositionEst": round(institution, 4),
        "confidenceLow": round(_clamp(retail - delta, 0.0, 1.0), 4),
        "confidenceHigh": round(_clamp(retail + delta, 0.0, 1.0), 4),
        "model": model,
        "delta": round(delta, 4),
    }


def build_holding_proxy(
    *,
    symbol: str,
    as_of: str,
    holder_accounts: int | None = None,
    holder_accounts_date: str | None = None,
    etf_shares: int | None = None,
    etf_shares_date: str | None = None,
    margin_balance: float | None = None,
    margin_date: str | None = None,
    institution_hint: float | None = None,
) -> dict[str, Any] | None:
    """Build one proxy record; ``None`` when every component is absent."""

    components = {
        "holderAccounts": (holder_accounts, holder_accounts_date),
        "etfShares": (etf_shares, etf_shares_date),
        "marginBalance": (margin_balance, margin_date),
    }
    present = {name: value for name, (value, _) in components.items() if value is not None}
    if not present:
        return None
    lags = [
        max(0, days_between(as_of, stamp))
        for value, stamp in components.values()
        if value is not None and stamp is not None
    ]
    lag_days = max(lags) if lags else 0
    missing_fields = [name for name, (value, _) in components.items() if value is None]
    positions = estimate_positions(
        holder_accounts=holder_accounts,
        institution_hint=institution_hint,
        lag_days=lag_days,
        missing_components=len(missing_fields),
    )
    return make_holding_proxy(
        as_of=as_of,
        symbol=symbol,
        holder_accounts=holder_accounts,
        retail_position_est=positions["retailPositionEst"],
        institution_position_est=positions["institutionPositionEst"],
        margin_balance=margin_balance,
        etf_shares=etf_shares,
        confidence_low=positions["confidenceLow"],
        confidence_high=positions["confidenceHigh"],
        lag_days=lag_days,
        method_version=METHOD_VERSION,
        missing_fields=missing_fields
        + ([] if positions["model"] else ["retailPositionEst", "institutionPositionEst"]),
        extras={
            "estimateModel": positions["model"],
            "estimateDelta": positions["delta"],
            "components": {
                name: {"value": value, "asOfDate": stamp}
                for name, (value, stamp) in components.items()
            },
        },
    )


def clean_holder_accounts(rows: Iterable[dict[str, Any]], *, symbol: str) -> dict[str, Any] | None:
    """Latest holder-account disclosure for ``symbol`` (quarterly, lagging)."""

    matches = []
    for row in rows:
        code = str(pick(row, "代码", "证券代码", "symbol", "code") or "").strip()
        if code and code != symbol:
            continue
        accounts = num(pick(row, "股东户数-本次", "股东户数", "holder_accounts", "holderAccounts"))
        if accounts is None:
            continue
        stamp = pick(row, "截止日期", "股东户数统计截止日", "date", "trade_date")
        matches.append(
            {
                "holderAccounts": int(round(accounts)),
                "date": normalize_date(stamp) if stamp else None,
            }
        )
    if not matches:
        return None
    return max(matches, key=lambda item: item["date"] or "")


def clean_etf_shares(rows: Iterable[dict[str, Any]], *, symbol: str) -> dict[str, Any] | None:
    matches = []
    for row in rows:
        code = str(pick(row, "基金代码", "代码", "symbol", "code") or "").strip()
        if code and code != symbol:
            continue
        shares = num(pick(row, "基金份额", "份额", "etf_shares", "etfShares", "总份额"))
        if shares is None:
            continue
        stamp = pick(row, "日期", "date", "trade_date")
        matches.append({"etfShares": int(round(shares)), "date": normalize_date(stamp) if stamp else None})
    if not matches:
        return None
    return max(matches, key=lambda item: item["date"] or "")


def clean_margin_balance(rows: Iterable[dict[str, Any]], *, symbol: str) -> dict[str, Any] | None:
    for row in rows:
        code = str(pick(row, "标的证券代码", "证券代码", "code", "symbol") or "").strip()
        if code and code != symbol:
            continue
        balance = num(pick(row, "融资余额", "margin_balance", "marginBalance"))
        if balance is None:
            continue
        stamp = pick(row, "信用交易日期", "日期", "date")
        return {"marginBalance": balance, "date": normalize_date(stamp) if stamp else None}
    return None


def fetch_holdings_proxy(symbol: str, trade_date: str) -> RawBatch:
    """Live fetch attempt.

    Free sources lag for ETF holder counts; whichever component is unavailable
    is simply omitted (and later recorded as missing). The batch carries
    ``extra`` with per-component status so refresh can report gaps.
    """

    ak = require("akshare", "pip install akshare")
    fetched_at = now_shanghai()
    rows: list[dict[str, Any]] = []
    extra: dict[str, Any] = {"components": {}}
    for endpoint in _HOLDER_ENDPOINTS:
        function = getattr(ak, endpoint, None)
        if function is None:
            extra["components"]["holderAccounts"] = "unavailable"
            continue
        try:
            table = function(symbol=symbol)
        except Exception:  # pragma: no cover - upstream drift/network
            extra["components"]["holderAccounts"] = "error"
            continue
        rows.extend(table_records(table))
        extra["components"]["holderAccounts"] = "ok"
        break
    share_function = getattr(ak, _ETF_SHARE_ENDPOINT, None)
    if share_function is not None:
        try:
            table = share_function(symbol="所有")
            rows.extend(table_records(table))
            extra["components"]["etfShares"] = "ok"
        except Exception:  # pragma: no cover
            extra["components"]["etfShares"] = "error"
    else:
        extra["components"]["etfShares"] = "unavailable"
    if not rows:
        raise SourceError(
            "no holding-proxy component could be fetched",
            details={"source": HOLDINGS_SOURCE, "tradeDate": trade_date, **extra},
        )
    return RawBatch(
        dataset="holdings",
        source=HOLDINGS_SOURCE,
        endpoint="holdings_proxy",
        records=rows,
        fetched_at=fetched_at,
        extra=extra,
    )


def proxy_as_of(trade_date: str) -> str:
    return day_at(trade_date, 18, 0)
