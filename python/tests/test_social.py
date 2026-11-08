from __future__ import annotations

import pytest

from aby_data.adapters.akshare_social import (
    MAX_PAGES_PER_DAY,
    aggregate_social,
    clean_posts,
    collect_posts,
    score_sentiment,
)
from aby_data.ratelimit import RateLimiter
from tests.conftest import load_fixture


def test_lexicon_returns_none_without_signal() -> None:
    assert score_sentiment("今天天气不错") is None
    assert score_sentiment(None) is None
    positive = score_sentiment("突破新高，看多买入")
    assert positive is not None and positive > 0
    negative = score_sentiment("跌停了，割肉离场")
    assert negative is not None and negative < 0


def test_clean_posts_dedupes_and_keeps_nulls() -> None:
    posts = clean_posts(
        load_fixture("guba_posts.json"),
        symbol="510300",
        fetched_at="2026-01-05T15:00:00+08:00",
    )
    assert len(posts) == 4
    assert len({post["postId"] for post in posts}) == 4
    second = next(post for post in posts if post["title"] == "跌停了，割肉")
    assert second["readCount"] is None  # '--' is unknown, not 0
    neutral = next(post for post in posts if post["title"] == "今天天气不错")
    assert neutral["sentimentScore"] is None
    assert all(post["sourceMark"] == "proxy" for post in posts)


def test_aggregate_never_fabricates_neutral_sentiment() -> None:
    posts = clean_posts(
        load_fixture("guba_posts.json"),
        symbol="510300",
        fetched_at="2026-01-05T15:00:00+08:00",
    )
    digest = aggregate_social(posts, symbol="510300", as_of="2026-01-05T15:00:00+08:00")
    assert digest is not None
    assert digest["sampleSize"] == 4
    assert digest["scoredSampleSize"] == 3
    assert digest["sentiment"] > 0.5
    assert digest["methodVersion"] == "guba-digest-1"
    assert digest["sourceMark"] == "proxy"
    assert digest["asOf"] == "2026-01-05T15:00:00+08:00"
    assert 0.0 <= digest["heat"] <= 1.0

    assert aggregate_social([], symbol="510300", as_of="2026-01-05T15:00:00+08:00") is None
    neutral_posts = [post for post in posts if post["sentimentScore"] is None]
    assert aggregate_social(neutral_posts, symbol="510300", as_of="2026-01-05T15:00:00+08:00") is None


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


def test_rate_limit_and_page_cap() -> None:
    clock = FakeClock()
    sleeps: list[float] = []
    limiter = RateLimiter(max_calls=1, period=1.0, clock=clock, sleeper=sleeps.append)
    calls: list[int] = []

    def fetch_page(page: int) -> list[dict]:
        calls.append(page)
        return [{"page": page}]

    posts, meta = collect_posts(fetch_page, max_pages=50, limiter=limiter, page_cap=MAX_PAGES_PER_DAY)
    assert len(posts) == MAX_PAGES_PER_DAY
    assert meta["pagesRequested"] == MAX_PAGES_PER_DAY
    assert meta["pagesFetched"] == MAX_PAGES_PER_DAY
    assert meta["pageCapHit"] is True
    assert calls == list(range(1, MAX_PAGES_PER_DAY + 1))
    assert len(sleeps) == MAX_PAGES_PER_DAY - 1
    assert all(wait == pytest.approx(1.0) for wait in sleeps)


def test_collect_posts_stops_on_empty_page() -> None:
    def fetch_page(page: int) -> list[dict]:
        return [{"page": page}] if page < 3 else []

    posts, meta = collect_posts(fetch_page, max_pages=10)
    assert len(posts) == 2
    assert meta["pagesFetched"] == 2
    assert meta["pageCapHit"] is False


def test_max_pages_must_be_positive() -> None:
    with pytest.raises(Exception) as excinfo:
        collect_posts(lambda page: [], max_pages=0)
    assert getattr(excinfo.value, "code", "") == "ARGUMENT_INVALID"
