"""Six-category readiness computed from a snapshot payload, no clock reads.

States follow packages/contracts: ``ready | degraded | missing`` (``stale`` is
accepted by the TS type but this sidecar uses ``degraded`` for partial/lagging
coverage, mirroring the shipped fixture). Classification never invents data:
a category with no visible records is ``missing``, not zero.

``overall`` blocks only when the market channel is missing; a live snapshot that
has bars but lost an optional AkShare endpoint is ``degraded`` and still replays.
"""

from __future__ import annotations

from typing import Any, Iterable

STATE_READY = "ready"
STATE_DEGRADED = "degraded"
STATE_MISSING = "missing"

CATEGORY_KEYS = ("market", "weights", "moneyflow", "holdings_proxy", "news", "sentiment")

# The one category the engine cannot run without: no bars means no market. The
# rest are behavioural channels — missing weights drop the NAV basket, missing
# news/sentiment/moneyflow/holdings narrow what the agents can see — they all
# degrade the replay instead of stopping it. This mirrors the host gate, which
# only refuses to start when readiness.market is missing.
BLOCKING_KEYS = ("market",)


def _visible(records: Iterable[dict[str, Any]], key: str, as_of: str) -> list[dict[str, Any]]:
    out = []
    for record in records:
        stamp = record.get(key)
        if stamp and str(stamp) <= as_of:
            out.append(record)
    return out


def _latest(records: list[dict[str, Any]], key: str) -> dict[str, Any] | None:
    if not records:
        return None
    return max(records, key=lambda item: str(item.get(key) or ""))


def _category(
    state: str,
    as_of: str | None,
    detail: str,
    mark: str,
) -> dict[str, Any]:
    return {"state": state, "asOf": as_of, "detail": detail, "sourceMark": mark}


def build_readiness(
    *,
    as_of: str,
    bars: list[dict[str, Any]],
    daily: list[dict[str, Any]],
    news: list[dict[str, Any]],
    social: list[dict[str, Any]],
    fundflow: list[dict[str, Any]],
    holdings: list[dict[str, Any]],
    pcf: dict[str, Any] | None,
    expected_bars: int = 48,
    default_mark: str = "simulated",
) -> dict[str, Any]:
    """Return the manifest ``readiness`` object for ``as_of``."""

    bars_visible = _visible(bars, "availableAt", as_of)
    daily_visible = _visible(daily, "availableAt", as_of)
    news_visible = _visible(news, "availableAt", as_of)
    social_visible = _visible(social, "asOf", as_of)
    flow_visible = _visible(fundflow, "asOf", as_of)
    holdings_visible = _visible(holdings, "asOf", as_of)

    # market: 48 bars is the normal-day baseline.
    if len(bars_visible) >= expected_bars:
        last_bar = _latest(bars_visible, "availableAt")
        market = _category(
            STATE_READY,
            last_bar.get("availableAt") if last_bar else None,
            f"{len(bars_visible)} x 5m bars",
            str(last_bar.get("sourceMark", default_mark)) if last_bar else default_mark,
        )
    elif bars_visible:
        last_bar = _latest(bars_visible, "availableAt")
        market = _category(
            STATE_DEGRADED,
            last_bar.get("availableAt") if last_bar else None,
            f"{len(bars_visible)}/{expected_bars} x 5m bars",
            str(last_bar.get("sourceMark", default_mark)) if last_bar else default_mark,
        )
    elif daily_visible:
        market = _category(STATE_DEGRADED, None, "5m bars missing; daily only", default_mark)
    else:
        market = _category(STATE_MISSING, None, "no bars", default_mark)

    # weights: PCF visible before readiness_as_of is ready; monthly fallback is
    # degraded and keeps its lag_days. No fallback -> missing.
    if pcf and str(pcf.get("asOf", "")) <= as_of:
        if pcf.get("fallback"):
            weights = _category(
                STATE_DEGRADED,
                pcf.get("asOf"),
                f"monthly weight fallback, lagDays={pcf.get('lagDays')}",
                str(pcf.get("sourceMark", "proxy")),
            )
        else:
            weights = _category(STATE_READY, pcf.get("asOf"), "PCF", str(pcf.get("sourceMark", "real")))
    else:
        weights = _category(STATE_MISSING, None, "no PCF or fallback weights", "proxy")

    # moneyflow: any visible record is ready; absence is missing (never zero).
    flow = _latest(flow_visible, "asOf")
    moneyflow = (
        _category(STATE_READY, flow.get("asOf"), "fund flow + margin", str(flow.get("sourceMark", "real")))
        if flow
        else _category(STATE_MISSING, None, "no fund flow", "real")
    )

    holding = _latest(holdings_visible, "asOf")
    if holding:
        partial = bool(holding.get("missingFields"))
        holdings_cat = _category(
            STATE_DEGRADED if partial else STATE_READY,
            holding.get("asOf"),
            "holding proxy" + (" (partial)" if partial else ""),
            "proxy",
        )
    else:
        holdings_cat = _category(STATE_MISSING, None, "no holding proxy", "proxy")

    latest_news = _latest(news_visible, "availableAt")
    if len(news_visible) >= 3:
        news_cat = _category(
            STATE_READY,
            latest_news.get("availableAt") if latest_news else None,
            f"{len(news_visible)} news items",
            str(latest_news.get("sourceMark", "real")) if latest_news else default_mark,
        )
    elif news_visible:
        news_cat = _category(
            STATE_DEGRADED,
            latest_news.get("availableAt") if latest_news else None,
            f"{len(news_visible)} news items (<3)",
            str(latest_news.get("sourceMark", "real")) if latest_news else default_mark,
        )
    else:
        news_cat = _category(STATE_MISSING, None, "no news", "real")

    digest = _latest(social_visible, "asOf")
    sample = int(digest.get("sampleSize") or 0) if digest else 0
    if digest and sample >= 20:
        sentiment = _category(
            STATE_READY, digest.get("asOf"), f"{sample} posts", str(digest.get("sourceMark", "proxy"))
        )
    elif digest:
        sentiment = _category(
            STATE_DEGRADED, digest.get("asOf"), f"{sample} posts (<20)", str(digest.get("sourceMark", "proxy"))
        )
    else:
        sentiment = _category(STATE_MISSING, None, "no social posts/digest", "proxy")

    return {
        "market": market,
        "weights": weights,
        "moneyflow": moneyflow,
        "holdings_proxy": holdings_cat,
        "news": news_cat,
        "sentiment": sentiment,
    }


def overall(readiness: dict[str, Any]) -> str:
    states = {key: readiness[key]["state"] for key in CATEGORY_KEYS if key in readiness}
    if any(states.get(key) == STATE_MISSING for key in BLOCKING_KEYS):
        return "blocked"
    if any(state in (STATE_MISSING, STATE_DEGRADED) for state in states.values()):
        return "degraded"
    return "ready"
