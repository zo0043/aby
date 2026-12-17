"""AkShare / Eastmoney news adapter.

``available_at = published_at + 30 minutes`` by default (conservative delay;
configurable via ``--news-delay`` / ``ABY_NEWS_DELAY_MINUTES``). The body is
sanitized and truncated to 400 characters, every item is marked
``untrusted: true`` and ``sourceMark: real``. The source publishes text only,
so ``tone``/``salience`` are *derived* here from the fixed lexicon in
``aby_data.sentiment`` and marked ``proxy``; a headline the lexicon cannot
read keeps ``None`` rather than a invented neutral score.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any, Iterable

from ..errors import SchemaInvalid
from ..hashing import sha256_hex
from ..records import audit_fields, make_news, pick, record_digest, sanitize_text
from ..sentiment import LEXICON_VERSION, score_news
from ..timeutil import isoformat_sh, parse_instant
from .base import RawBatch, now_shanghai, require, table_records, wrap_source_error

NEWS_SOURCE = "akshare:eastmoney"
NEWS_ENDPOINT = "stock_news_em"
NEWS_TRANSFORM_VERSION = "news-1.1.0"
NEWS_DELAY_MINUTES = 30
NEWS_LOOKBACK_DAYS = 7
BODY_LIMIT = 400
_ENV_DELAY = "ABY_NEWS_DELAY_MINUTES"
_ENV_LOOKBACK = "ABY_NEWS_LOOKBACK_DAYS"


def news_delay_minutes(default: int = NEWS_DELAY_MINUTES) -> int:
    import os

    raw = os.environ.get(_ENV_DELAY)
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise SchemaInvalid(
            f"{_ENV_DELAY} must be an integer number of minutes", details={_ENV_DELAY: raw}
        ) from exc
    if value < 0 or value > 24 * 60:
        raise SchemaInvalid(f"{_ENV_DELAY} out of range", details={_ENV_DELAY: raw})
    return value


def news_lookback_days(default: int = NEWS_LOOKBACK_DAYS) -> int:
    """How far before the baseline close scraped headlines may be published."""

    import os

    raw = os.environ.get(_ENV_LOOKBACK)
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise SchemaInvalid(
            f"{_ENV_LOOKBACK} must be an integer number of days", details={_ENV_LOOKBACK: raw}
        ) from exc
    if value < 1 or value > 60:
        raise SchemaInvalid(f"{_ENV_LOOKBACK} out of range", details={_ENV_LOOKBACK: raw})
    return value


def news_window(
    baseline_as_of: str, readiness_as_of: str, *, lookback_days: int = NEWS_LOOKBACK_DAYS
) -> tuple[str, str]:
    """Publication window: ``lookback_days`` before the baseline close up to readiness.

    ``stock_news_em`` returns only the newest handful of headlines, so a window
    bounded by the baseline close would intersect it almost never; the end bound
    stays at the readiness instant so nothing published later can leak.
    """

    if lookback_days < 1 or lookback_days > 60:
        raise SchemaInvalid("lookback_days out of range", details={"lookbackDays": lookback_days})
    start = isoformat_sh(
        parse_instant(baseline_as_of) - timedelta(days=lookback_days)
    )
    return start, readiness_as_of


def rows_in_window(
    rows: Iterable[dict[str, Any]], start: str, end: str
) -> list[dict[str, Any]]:
    """Rows whose source publication time falls in ``[start, end]``.

    Rows without a parsable timestamp are dropped here; ``clean_news`` still
    fails the batch when a titled row carries no publication time at all.
    """

    kept: list[dict[str, Any]] = []
    for row in rows:
        raw_time = pick(row, "发布时间", "published_at", "publishedAt")
        try:
            stamp = isoformat_sh(parse_instant(raw_time))
        except (SchemaInvalid, TypeError, ValueError):
            continue
        if start <= stamp <= end:
            kept.append(row)
    return kept


def classify_news_category(title: str, body: str | None, source_name: str) -> str:
    """DS-6: conservative category prior consumed by the engine's cohort interpreter.

    Explicit upstream categories are not available from this endpoint, so only
    high-signal keywords are used. Unknown rows stay `news` rather than being
    forced into a narrative.
    """
    if any(token in source_name for token in ("股吧", "论坛", "微博", "用户注入")):
        return "rumor"
    text = f"{title} {body or ''}"
    if any(token in text for token in ("降准", "降息", "央行", "人民银行", "证监会", "监管", "产业政策", "国常会", "政策")):
        return "policy"
    if any(token in text for token in ("GDP", "CPI", "PMI", "美联储", "人民币", "宏观", "通胀", "就业")):
        return "macro"
    if any(token in text for token in ("两融", "融资", "北向", "资金流", "净流入", "净流出", "ETF流入", "ETF流出")):
        return "liquidity"
    if any(token in text for token in ("业绩", "营收", "净利润", "公司", "个股", "上市")):
        return "company"
    return "news"


def clean_news(
    rows: Iterable[dict[str, Any]],
    *,
    symbol: str,
    delay_minutes: int = NEWS_DELAY_MINUTES,
    body_limit: int = BODY_LIMIT,
    source_mark: str = "real",
    fetched_at: str | None = None,
) -> list[dict[str, Any]]:
    """Normalize/filter/dedupe news rows.

    Rows without a title are skipped (never fabricated). A missing published
    timestamp on an otherwise usable row fails the batch.
    """

    delay = timedelta(minutes=delay_minutes)
    cleaned: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in rows:
        title = sanitize_text(pick(raw, "新闻标题", "title"), limit=200, field="title")
        if title is None:
            continue
        published_raw = pick(raw, "发布时间", "published_at", "publishedAt", "time", "date")
        if published_raw is None:
            raise SchemaInvalid(
                "news row is missing published time",
                details={"symbol": symbol, "title": title[:40]},
            )
        published = parse_instant(published_raw, field="publishedAt")
        available = published + delay
        source_name = str(pick(raw, "文章来源", "source", "sourceName", "media") or "东方财富")
        url = pick(raw, "新闻链接", "url", "link")
        body = sanitize_text(pick(raw, "新闻内容", "body", "content", "summary"), limit=body_limit)
        dedupe = sha256_hex(f"{title}|{source_name}|{isoformat_sh(published)}")
        if dedupe in seen:
            continue
        seen.add(dedupe)
        news_id = "news-" + dedupe[:16]
        derived = score_news(title, body)
        audit = audit_fields(
            dataset="news",
            source=NEWS_SOURCE,
            endpoint=NEWS_ENDPOINT,
            transform_version=NEWS_TRANSFORM_VERSION,
            fetched_at=fetched_at,
            upstream_id=str(pick(raw, "新闻ID", "id") or dedupe[:12]),
            published_at=isoformat_sh(published),
            record_id="sha256:" + record_digest("news", symbol, dedupe),
        )
        audit["sentimentBasis"] = f"lexicon:{LEXICON_VERSION}"
        audit["toneHits"] = list(derived.hits) if derived else []
        cleaned.append(
            make_news(
                news_id=news_id,
                title=title,
                body=body,
                source_name=source_name,
                url=str(url) if url else None,
                symbols=[symbol],
                category=classify_news_category(title, body, source_name),
                published_at=isoformat_sh(published),
                available_at=isoformat_sh(available),
                source_mark=source_mark,
                dedupe_hash=dedupe,
                title_hash=sha256_hex(title),
                tone=derived.tone if derived else None,
                salience=derived.salience if derived else None,
                extras=audit,
            )
        )
    return sorted(cleaned, key=lambda item: (item["publishedAt"], item["newsId"]))


def filter_window(
    news: list[dict[str, Any]],
    *,
    start: str,
    end: str,
) -> list[dict[str, Any]]:
    """Keep items whose ``publishedAt`` lies in ``[start, end]`` (source time)."""

    return [
        item
        for item in news
        if start <= item["publishedAt"] <= end
    ]


def available_by(item: dict[str, Any], as_of: str) -> bool:
    return item["availableAt"] <= as_of


def fetch_news(symbol: str, start: str, end: str) -> RawBatch:
    """Live Eastmoney news fetch (network; not used in tests)."""

    ak = require("akshare", "pip install akshare")
    try:
        table = ak.stock_news_em(symbol=symbol)
    except Exception as exc:  # pragma: no cover - network path
        raise wrap_source_error(exc, source=NEWS_SOURCE, endpoint=NEWS_ENDPOINT) from exc
    rows = table_records(table)
    fetched_at = now_shanghai()
    filtered = rows_in_window(rows, start, end)
    return RawBatch(
        dataset="news",
        source=NEWS_SOURCE,
        endpoint=NEWS_ENDPOINT,
        records=filtered,
        fetched_at=fetched_at,
        extra={"sourceRows": len(rows), "windowStart": start, "windowEnd": end},
    )
