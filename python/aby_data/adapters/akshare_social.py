"""Eastmoney 股吧 (Guba) adapter with rate limiting and a hard page cap.

The day-level cap is 20 pages (data-design section 6). Every post is cleaned,
deduped and scored with a small, deterministic Chinese lexicon. The score is a
*proxy* derived field (``methodVersion = guba-digest-1``); when no post carries
any signal the aggregator returns ``None`` -- it never emits a fabricated
neutral 0.5 sentiment.
"""

from __future__ import annotations

import math
from typing import Any, Callable, Iterable

from ..errors import SchemaInvalid, SourceError, UsageError
from ..hashing import sha256_hex
from ..ratelimit import RateLimiter
from ..records import make_social_digest, num, pick, record_digest, sanitize_text
from ..timeutil import isoformat_sh, parse_instant
from .base import RawBatch, now_shanghai, require, table_records, wrap_source_error

SOCIAL_SOURCE = "akshare:eastmoney_guba"
SOCIAL_ENDPOINT = "stock_guba_em"
MAX_PAGES_PER_DAY = 20
ROWS_PER_PAGE = 50
METHOD_VERSION = "guba-digest-1"

_POSITIVE = (
    "涨停", "上涨", "涨了", "牛市", "利好", "突破", "买入", "加仓", "反弹", "强势",
    "抄底", "新高", "看多", "机会", "盈利", "赚", "增持", "回升",
)
_NEGATIVE = (
    "跌停", "下跌", "跌了", "熊市", "利空", "跌破", "卖出", "减仓", "弱势", "套牢",
    "新低", "看空", "风险", "亏", "割肉", "崩", "减持", "跳水",
)


def score_sentiment(text: str | None) -> float | None:
    """Lexicon score in ``[-1, 1]``; ``None`` when the text has no signal.

    ``None`` (not 0.0) is what keeps the aggregator from reporting neutral
    sentiment for posts that simply contain no sentiment words.
    """

    if not text:
        return None
    positive = sum(text.count(word) for word in _POSITIVE)
    negative = sum(text.count(word) for word in _NEGATIVE)
    total = positive + negative
    if total == 0:
        return None
    return max(-1.0, min(1.0, (positive - negative) / total))


def clean_posts(
    rows: Iterable[dict[str, Any]],
    *,
    symbol: str,
    fetched_at: str,
    platform: str = "eastmoney",
) -> list[dict[str, Any]]:
    """Normalize posts: dedupe, sanitize, optional lexicon score, sorted."""

    cleaned: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in rows:
        title = sanitize_text(pick(raw, "标题", "帖子标题", "title"), limit=200)
        body = sanitize_text(pick(raw, "内容", "正文", "body", "text"), limit=1000)
        if title is None and body is None:
            continue
        published_raw = pick(raw, "发布时间", "published_at", "publishedAt", "time", "date")
        if published_raw is None:
            continue
        published = isoformat_sh(parse_instant(published_raw, field="publishedAt"))
        author = pick(raw, "作者", "author", "user")
        explicit_id = pick(raw, "帖子ID", "post_id", "postId", "id")
        post_id = (
            str(explicit_id)
            if explicit_id
            else "guba-" + sha256_hex(f"{platform}|{author}|{title}|{published}")[:16]
        )
        if post_id in seen:
            continue
        seen.add(post_id)
        explicit_score = num(pick(raw, "情绪分", "sentiment_score", "sentimentScore"))
        score = explicit_score if explicit_score is not None else score_sentiment(
            " ".join(part for part in (title, body) if part)
        )
        record = {
            "postId": post_id,
            "platform": platform,
            "symbol": symbol,
            "title": title,
            "body": body,
            "author": str(author) if author else None,
            "publishedAt": published,
            "fetchedAt": fetched_at,
            "readCount": _optional_int(pick(raw, "阅读", "阅读数", "read_count", "readCount")),
            "commentCount": _optional_int(pick(raw, "评论", "评论数", "comment_count", "commentCount")),
            "likeCount": _optional_int(pick(raw, "点赞", "点赞数", "like_count", "likeCount")),
            "sentimentScore": score,
            "methodVersion": METHOD_VERSION,
            "sourceMark": "proxy",
            "dedupeHash": sha256_hex(f"{platform}|{post_id}|{published}"),
            "recordId": "sha256:" + record_digest("social_post", symbol, post_id),
        }
        if pick(raw, "链接", "url", "link"):
            record["url"] = str(pick(raw, "链接", "url", "link"))
        cleaned.append(record)
    return sorted(cleaned, key=lambda item: (item["publishedAt"], item["postId"]))


def _optional_int(value: object) -> int | None:
    number = num(value)
    return None if number is None else int(round(number))


def collect_posts(
    fetch_page: Callable[[int], Iterable[dict[str, Any]]],
    *,
    max_pages: int,
    limiter: RateLimiter | None = None,
    page_cap: int = MAX_PAGES_PER_DAY,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Fetch at most ``min(max_pages, page_cap)`` pages, one call per page.

    ``limiter`` is injected so tests can use a fake clock. Returning metadata
    (``pageCapHit``) makes the truncation visible instead of silent.
    """

    if max_pages < 1:
        raise UsageError("max_pages must be >= 1", details={"maxPages": max_pages})
    if page_cap < 1:
        raise UsageError("page_cap must be >= 1", details={"pageCap": page_cap})
    requested = min(max_pages, page_cap)
    posts: list[dict[str, Any]] = []
    pages_fetched = 0
    for page in range(1, requested + 1):
        if limiter is not None:
            limiter.acquire()
        batch = list(fetch_page(page))
        if not batch:
            break
        posts.extend(batch)
        pages_fetched += 1
    meta = {
        "pagesRequested": requested,
        "pagesFetched": pages_fetched,
        "pageCap": page_cap,
        "pageCapHit": max_pages > page_cap,
    }
    return posts, meta


def aggregate_social(
    posts: list[dict[str, Any]],
    *,
    symbol: str,
    as_of: str,
    method_version: str = METHOD_VERSION,
    source_mark: str = "proxy",
) -> dict[str, Any] | None:
    """Aggregate posts into one ``SocialDigest``; ``None`` when nothing is scorable."""

    if not posts:
        return None
    scored = [post for post in posts if post.get("sentimentScore") is not None]
    if not scored:
        return None
    values = [float(post["sentimentScore"]) for post in scored]  # type: ignore[arg-type]
    average = sum(values) / len(values)
    sentiment = round((average + 1.0) / 2.0, 4)
    bullish = round(sum(1 for value in values if value > 0.1) / len(values), 4)
    bearish = round(sum(1 for value in values if value < -0.1) / len(values), 4)
    engagement = sum(
        int(post.get(key) or 0)
        for post in posts
        for key in ("readCount", "commentCount", "likeCount")
    )
    heat = round(min(1.0, math.log1p(len(posts) * 2 + engagement) / math.log1p(2000)), 4)
    return make_social_digest(
        as_of=as_of,
        heat=heat,
        sentiment=sentiment,
        bearish_share=bearish,
        bullish_share=bullish,
        sample_size=len(posts),
        method_version=method_version,
        source_mark=source_mark,
        extras={
            "scoredSampleSize": len(scored),
            "platform": "eastmoney_guba",
            "symbol": symbol,
        },
    )


def fetch_guba(
    symbol: str,
    date: str,
    *,
    max_pages: int = 5,
    limiter: RateLimiter | None = None,
) -> RawBatch:
    """Live Guba fetch (network; not used in tests).

    AkShare exposes the Guba feed as a single call rather than pages, so the
    page cap is applied as a row cap of ``MAX_PAGES_PER_DAY * ROWS_PER_PAGE``
    and the truncation is recorded in ``extra['pageCapHit']``.
    """

    ak = require("akshare", "pip install akshare")
    limiter = limiter or RateLimiter(max_calls=1, period=1.0)
    limiter.acquire()
    try:
        table = ak.stock_guba_em(symbol=symbol)
    except AttributeError as exc:  # pragma: no cover - depends on ak version
        raise SourceError(
            "installed akshare has no stock_guba_em; upgrade akshare",
            details={"source": SOCIAL_SOURCE, "endpoint": SOCIAL_ENDPOINT},
        ) from exc
    except Exception as exc:  # pragma: no cover - network path
        raise wrap_source_error(exc, source=SOCIAL_SOURCE, endpoint=SOCIAL_ENDPOINT) from exc
    rows = table_records(table)
    cap = MAX_PAGES_PER_DAY * ROWS_PER_PAGE
    capped = rows[:cap]
    return RawBatch(
        dataset="social",
        source=SOCIAL_SOURCE,
        endpoint=SOCIAL_ENDPOINT,
        records=capped,
        fetched_at=now_shanghai(),
        extra={"rowsReturned": len(rows), "pageCapHit": len(rows) > cap},
    )


def assert_asof(posts: list[dict[str, Any]]) -> None:
    for post in posts:
        if not post.get("fetchedAt", "").endswith("+08:00"):
            raise SchemaInvalid(
                "post fetchedAt must be Asia/Shanghai ISO-8601",
                details={"postId": post.get("postId")},
            )
