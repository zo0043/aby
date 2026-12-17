"""``refresh`` orchestration: fetch -> clean -> immutable snapshot.

Every dataset is fetched from a free public source; there is no stale-file
fallback. Failures abort unless ``--partial`` is given, in which case the gap
is written to ``manifest.missing`` and readiness shows it as missing/degraded.

Layering: this module holds network orchestration only. All cleaning happens in
the adapters' pure functions and the writer is source-agnostic.
"""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any, Callable

from . import pcf_history
from .adapters import akshare_moneyflow, akshare_news, akshare_social, baostock, holdings, pcf, style_indices
from .adapters.base import RawBatch, now_shanghai
from .errors import AbyError, DataMissing
from .snapshot import SnapshotData, write_snapshot
from .timeutil import day_at, normalize_date, previous_weekday

BARS_EXPECTED = 48


def _sources(batches: list[RawBatch], fetched_at: str) -> list[dict[str, Any]]:
    merged: dict[tuple[str, str], dict[str, Any]] = {}
    for batch in batches:
        key = (batch.source, batch.dataset)
        entry = merged.setdefault(
            key,
            {"id": batch.source, "datasets": [], "fetchedAt": batch.fetched_at or fetched_at},
        )
        if batch.dataset not in entry["datasets"]:
            entry["datasets"].append(batch.dataset)
        entry["fetchedAt"] = max(entry["fetchedAt"], batch.fetched_at or fetched_at)
    return sorted(merged.values(), key=lambda entry: entry["id"])


def run_refresh(
    *,
    symbol: str,
    replay_date: str,
    out_dir: str,
    partial: bool = False,
    baseline_date: str | None = None,
    max_pages: int = 5,
    news_delay: int | None = None,
    news_lookback_days: int | None = None,
    baseline_as_of: str | None = None,
    readiness_as_of: str | None = None,
    pcf_history_dir: str | None = None,
) -> tuple[str, dict[str, Any]]:
    replay = normalize_date(replay_date)
    readiness_ts = readiness_as_of or day_at(replay, 9, 15)
    created = now_shanghai()
    batches: list[RawBatch] = []
    gaps: list[dict[str, Any]] = []
    hard_gaps: list[str] = []
    missing_entries: list[dict[str, Any]] = []

    def guard(name: str, operation: Callable[[], Any], empty: Any, *, required: bool = True) -> Any:
        """Run an adapter call, recording any failure as a precise gap.

        Optional channels (news, sentiment, money flow, holdings, PCF, NAV and
        the outcome bars of the replay day) never abort a refresh: a snapshot
        that lacks them is still usable, and ``manifest.missing`` says which
        channel failed and why. Required channels abort unless ``partial``.
        """

        try:
            return operation()
        except AbyError as exc:
            if not any(entry["dataset"] == name and entry.get("reason") == exc.code for entry in missing_entries):
                missing_entries.append(
                    {"dataset": name, "field": "*", "count": 1, "policy": "null", "reason": exc.code}
                )
            if name not in gaps:
                gaps.append({"dataset": name, "required": required})
            if required and not partial:
                raise
            if required:
                hard_gaps.append(name)
            return empty

    # Calendar first: it determines the baseline trading day.
    year = replay[:4]
    calendar_batch = guard(
        "calendar",
        lambda: baostock.fetch_calendar(f"{int(year) - 1}-12-01", replay),
        None,
    )
    if calendar_batch is not None:
        batches.append(calendar_batch)
    calendar = baostock.clean_calendar(calendar_batch.records) if calendar_batch else []
    baseline = (
        normalize_date(baseline_date)
        if baseline_date
        else baostock.previous_trading_day(calendar, replay) or previous_weekday(replay)
    )
    baseline_as_of_ts = baseline_as_of or day_at(baseline, 15, 0)
    news_window_start, news_window_end = akshare_news.news_window(
        baseline_as_of_ts,
        readiness_ts,
        lookback_days=news_lookback_days
        if news_lookback_days is not None
        else akshare_news.news_lookback_days(),
    )

    daily_batch = guard("bars_daily", lambda: baostock.fetch_daily(symbol, baseline, replay), None)
    if daily_batch is not None:
        batches.append(daily_batch)
    daily = guard(
        "bars_daily",
        lambda: baostock.clean_daily(
            daily_batch.records if daily_batch else [],
            symbol=symbol,
            fetched_at=daily_batch.fetched_at if daily_batch else None,
        ),
        [],
    )
    prior_close = None
    for row in daily:
        if row["tradeDate"] == baseline and row.get("preClose") is not None:
            prior_close = row["preClose"]
    if prior_close is None and daily:
        prior_close = daily[-1]["close"]
    # The replay day's own close is outcome data: it may only reach sealed/, never
    # the baseline channel the engine is allowed to read.
    baseline_daily = [row for row in daily if row["tradeDate"] <= baseline]
    replay_prior_close = next(
        (row["close"] for row in daily if row["tradeDate"] == baseline), None
    )

    bars_batch = guard("bars_5m", lambda: baostock.fetch_bars_5m(symbol, baseline, baseline), None)
    if bars_batch is not None:
        batches.append(bars_batch)
    bars = guard(
        "bars_5m",
        lambda: baostock.clean_bars_5m(
            bars_batch.records if bars_batch else [],
            symbol=symbol,
            trade_date=baseline,
            prior_close=prior_close,
            expected=BARS_EXPECTED,
            fetched_at=bars_batch.fetched_at if bars_batch else None,
        ),
        [],
    )

    outcome_batch = guard(
        "outcome_bars_5m",
        lambda: baostock.fetch_bars_5m(symbol, replay, replay),
        None,
        required=False,
    )
    sealed_bars = guard(
        "outcome_bars_5m",
        lambda: baostock.clean_bars_5m(
            outcome_batch.records if outcome_batch else [],
            symbol=symbol,
            trade_date=replay,
            prior_close=replay_prior_close,
            expected=BARS_EXPECTED,
            fetched_at=outcome_batch.fetched_at if outcome_batch else None,
        ),
        [],
        required=False,
    )

    news_batch = guard(
        "news",
        lambda: akshare_news.fetch_news(symbol, news_window_start, news_window_end),
        None,
        required=False,
    )
    if news_batch is not None:
        batches.append(news_batch)
    news = guard(
        "news",
        lambda: akshare_news.clean_news(
            news_batch.records if news_batch else [],
            symbol=symbol,
            delay_minutes=news_delay
            if news_delay is not None
            else akshare_news.news_delay_minutes(),
            fetched_at=news_batch.fetched_at if news_batch else None,
        ),
        [],
        required=False,
    )

    guba_batch = guard(
        "sentiment", lambda: akshare_social.fetch_guba(symbol, baseline, max_pages=max_pages), None, required=False
    )
    if guba_batch is not None:
        batches.append(guba_batch)
    posts = guard(
        "sentiment",
        lambda: akshare_social.clean_posts(
            guba_batch.records if guba_batch else [],
            symbol=symbol,
            fetched_at=guba_batch.fetched_at if guba_batch else readiness_ts,
        ),
        [],
        required=False,
    )
    usable_posts = [
        post
        for post in posts
        if (post.get("publishedAt") or "") <= readiness_ts
    ]
    digest = guard(
        "sentiment",
        lambda: akshare_social.aggregate_social(usable_posts, symbol=symbol, as_of=readiness_ts),
        None,
        required=False,
    )
    social = [digest] if digest else []

    style_start = (date.fromisoformat(baseline) - timedelta(days=90)).isoformat()
    style_batch = guard(
        "style_lanes",
        lambda: style_indices.fetch_style_lanes(style_start, baseline),
        None,
        required=False,
    )
    if style_batch is not None:
        batches.append(style_batch)
    style_lanes = style_batch.records if style_batch is not None else []

    flow_batch = guard("moneyflow", lambda: akshare_moneyflow.fetch_fundflow(symbol, baseline), None, required=False)
    margin_batch = guard("moneyflow", lambda: akshare_moneyflow.fetch_margin(baseline), None, required=False)
    lhb_batch = guard("moneyflow", lambda: akshare_moneyflow.fetch_dragon_tiger(baseline), None, required=False)
    for batch in (flow_batch, margin_batch, lhb_batch):
        if batch is not None:
            batches.append(batch)
    flow = None
    if flow_batch is not None:
        rows = [
            row
            for row in flow_batch.records
            if normalize_date(row.get("日期") or row.get("date") or baseline) == baseline
        ]
        if rows:
            flow = akshare_moneyflow.clean_fundflow_row(rows[-1], symbol=symbol, trade_date=baseline)
    margin = (
        akshare_moneyflow.clean_margin(margin_batch.records, symbol=symbol, trade_date=baseline)
        if margin_batch is not None
        else None
    )
    dragon = (
        akshare_moneyflow.clean_dragon_tiger(lhb_batch.records, symbol=symbol, trade_date=baseline)
        if lhb_batch is not None
        else []
    )
    merged_flow = guard(
        "moneyflow",
        lambda: akshare_moneyflow.merge_fundflow(
            flow, margin=margin, dragon_tiger=dragon, as_of=day_at(baseline, 18, 0)
        ),
        None,
        required=False,
    )
    fundflow = [merged_flow] if merged_flow else []

    holdings_batch = guard(
        "holdings_proxy", lambda: holdings.fetch_holdings_proxy(symbol, baseline), None, required=False
    )
    if holdings_batch is not None:
        batches.append(holdings_batch)
    holder = (
        holdings.clean_holder_accounts(holdings_batch.records, symbol=symbol)
        if holdings_batch is not None
        else None
    )
    shares = (
        holdings.clean_etf_shares(holdings_batch.records, symbol=symbol)
        if holdings_batch is not None
        else None
    )
    margin_balance = (
        holdings.clean_margin_balance(margin_batch.records, symbol=symbol)
        if margin_batch is not None
        else None
    )
    holding = guard(
        "holdings_proxy",
        lambda: holdings.build_holding_proxy(
            symbol=symbol,
            as_of=day_at(baseline, 18, 0),
            holder_accounts=holder["holderAccounts"] if holder else None,
            holder_accounts_date=holder["date"] if holder else None,
            etf_shares=shares["etfShares"] if shares else None,
            etf_shares_date=shares["date"] if shares else None,
            margin_balance=margin_balance["marginBalance"] if margin_balance else None,
            margin_date=margin_balance["date"] if margin_balance else None,
        ),
        None,
        required=False,
    )
    holdings_rows = [holding] if holding else []

    # PCF is current-day; only a document visible by the baseline as-of is
    # allowed into the snapshot. Replays therefore read T-1 from the local
    # accumulation store before touching the network; today's PCF is recorded
    # for future replays but can never be chosen for a past baseline.
    historical_pcf = (
        pcf_history.load_pcf_history(
            pcf_history_dir, as_of=baseline_as_of_ts, etf_symbol=symbol
        )
        if pcf_history_dir
        else None
    )
    current_pcf: dict[str, Any] | None = None
    fallback_pcf: dict[str, Any] | None = None
    try:
        pcf_batch = pcf.fetch_pcf(replay, etf_symbol=symbol)
        batches.append(pcf_batch)
        current_pcf = pcf.parse_pcf(
            pcf_batch.records[0]["content"],
            trade_date=replay,
            etf_symbol=symbol,
        )
        if pcf_history_dir:
            pcf_history.record_pcf(pcf_history_dir, current_pcf, etf_symbol=symbol)
    except AbyError:
        if not partial:
            # PCF is optional for the ETF prototype: record it as missing and
            # keep going, exactly like the shipped fixture.
            current_pcf = None
    if historical_pcf is None:
        try:
            weights_batch = pcf.fetch_monthly_weights("000300")
            batches.append(weights_batch)
            publish = _previous_month_start(replay)
            fallback_pcf = pcf.monthly_weight_fallback(
                weights_batch.records,
                etf_symbol=symbol,
                trade_date=replay,
                publish_date=publish,
            )
        except AbyError:
            fallback_pcf = None

    # Never let an older accumulated PCF beat a newer monthly fallback: choose
    # the newest document that is visible by the baseline as-of.
    candidates = [
        candidate
        for candidate in (historical_pcf, current_pcf, fallback_pcf)
        if candidate is not None and str(candidate.get("asOf", "")) <= baseline_as_of_ts
    ]
    candidates.sort(
        key=lambda candidate: (str(candidate.get("asOf", "")), not candidate.get("fallback", False)),
        reverse=True,
    )
    chosen_pcf = candidates[0] if candidates else None
    if chosen_pcf is None:
        missing_entries.append(
            {"dataset": "pcf_weights", "field": "*", "count": 1, "policy": "null"}
        )
    elif chosen_pcf.get("fallback"):
        missing_entries.append(
            {"dataset": "pcf_weights", "field": "*", "count": 1, "policy": "proxy fallback"}
        )

    nav_batch = guard("etf_nav", lambda: pcf.fetch_nav(symbol, baseline), None, required=False)
    if nav_batch is not None:
        batches.append(nav_batch)
    nav = (
        pcf.clean_nav(nav_batch.records, symbol=symbol, trade_date=baseline)
        if nav_batch is not None
        else None
    )

    if hard_gaps and not partial:
        raise DataMissing("refresh incomplete", details={"missingDatasets": hard_gaps})

    data = SnapshotData(
        symbol=symbol,
        replay_date=replay,
        baseline_trade_date=baseline,
        baseline_as_of=baseline_as_of_ts,
        readiness_as_of=readiness_ts,
        created_at=created,
        bars=bars,
        daily=baseline_daily,
        calendar=calendar,
        news=news,
        social=social,
        fundflow=fundflow,
        holdings=holdings_rows,
        style_lanes=style_lanes,
        pcf=chosen_pcf,
        nav=nav,
        sealed_bars=sealed_bars,
        include_sealed=bool(sealed_bars),
        synthetic=False,
        seed=None,
        sources=_sources(batches, created),
        missing=missing_entries,
        index_code="000300",
        expected_bars=BARS_EXPECTED,
        coverage_lag_days=0,
        generator={"name": "aby_data", "version": "0.1.0", "python": "3"},
    )
    path, manifest = write_snapshot(out_dir, data, allow_partial=partial, fixture=False)
    return str(path), manifest


def _previous_month_start(replay: str) -> str:
    year, month, _ = (int(part) for part in replay.split("-"))
    if month == 1:
        return f"{year - 1}-12-01"
    return f"{year}-{month - 1:02d}-01"
