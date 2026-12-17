from __future__ import annotations

import pytest

from aby_data.adapters.akshare_news import (
    BODY_LIMIT,
    available_by,
    classify_news_category,
    clean_news,
    filter_window,
    news_delay_minutes,
    news_lookback_days,
    news_window,
    rows_in_window,
)
from tests.conftest import load_fixture


def test_news_category_prior_is_conservative_and_source_aware() -> None:
    assert classify_news_category("央行宣布降准", None, "新华社") == "policy"
    assert classify_news_category("沪深300资金净流入", None, "财联社") == "liquidity"
    assert classify_news_category("某公司净利润不及预期", None, "证券时报") == "company"
    assert classify_news_category("传闻今晚有大利好", None, "股吧") == "rumor"
    assert classify_news_category("产品资料概要更新", None, "东方财富") == "news"


def test_clean_news_carries_the_classified_category() -> None:
    items = clean_news(load_fixture("news_raw.json"), symbol="510300")
    assert next(item for item in items if item["title"] == "政策面释放稳增长信号")["category"] == "policy"


def test_available_at_is_published_plus_30_minutes() -> None:
    items = clean_news(load_fixture("news_raw.json"), symbol="510300")
    first = next(item for item in items if item["title"] == "政策面释放稳增长信号")
    assert first["publishedAt"] == "2026-01-05T16:30:00+08:00"
    assert first["availableAt"] == "2026-01-05T17:00:00+08:00"
    second = next(item for item in items if item["title"] == "隔夜海外市场回落")
    assert second["publishedAt"] == "2026-01-06T08:20:00+08:00"
    assert second["availableAt"] == "2026-01-06T08:50:00+08:00"
    assert available_by(first, "2026-01-05T16:59:00+08:00") is False
    assert available_by(first, "2026-01-05T17:00:00+08:00") is True


def test_dedupe_and_junk_rows() -> None:
    items = clean_news(load_fixture("news_raw.json"), symbol="510300")
    assert [item["title"] for item in items] == ["政策面释放稳增长信号", "隔夜海外市场回落"]
    hashes = [item["dedupeHash"] for item in items]
    assert len(hashes) == len(set(hashes))
    # A zero-width-only title is skipped rather than fabricated.
    assert all(item["title"].strip() for item in items)


def test_body_is_sanitized_and_truncated() -> None:
    items = clean_news(load_fixture("news_raw.json"), symbol="510300")
    first = next(item for item in items if item["title"] == "政策面释放稳增长信号")
    assert "<script>" not in (first["body"] or "")
    assert "<p>" not in (first["body"] or "")
    long_body = next(item for item in items if item["title"] == "隔夜海外市场回落")["body"]
    assert long_body is not None and len(long_body) <= BODY_LIMIT
    assert long_body.endswith("\u2026")


def test_news_is_untrusted_real_and_tone_is_a_marked_proxy() -> None:
    items = clean_news(load_fixture("news_raw.json"), symbol="510300")
    for item in items:
        assert item["untrusted"] is True
        assert item["sourceMark"] == "real"
        assert item["publishedAt"].endswith("+08:00")
        assert item["availableAt"].endswith("+08:00")
        assert item["symbols"] == ["510300"]
        # The source has no sentiment field, so any score here is derived and
        # must say so.
        assert item["fieldMarks"] == {"tone": "proxy", "salience": "proxy"}
        assert 0.05 < item["tone"] < 0.95
        assert 0.05 < item["salience"] < 0.95
        assert item["provenance"]["transformVersion"] == "news-1.1.0"
        assert item["sentimentBasis"].startswith("lexicon:")
        assert item["toneHits"]

    bullish = next(item for item in items if item["title"] == "政策面释放稳增长信号")
    bearish = next(item for item in items if item["title"] == "隔夜海外市场回落")
    assert bullish["tone"] > 0.5 > bearish["tone"]
    assert bullish["salience"] > bearish["salience"]


def test_unmatched_headline_keeps_tone_null_instead_of_neutral() -> None:
    rows = [
        {
            "新闻标题": "交易型开放式指数基金产品资料概要更新",
            "发布时间": "2026-01-06 09:00:00",
            "文章来源": "东方财富",
        }
    ]
    item = clean_news(rows, symbol="510300")[0]
    assert item["tone"] is None
    assert item["salience"] is None
    assert "fieldMarks" not in item
    assert item["toneHits"] == []


def test_delay_is_configurable_and_env_bound(monkeypatch: pytest.MonkeyPatch) -> None:
    items = clean_news(load_fixture("news_raw.json"), symbol="510300", delay_minutes=0)
    first = next(item for item in items if item["title"] == "政策面释放稳增长信号")
    assert first["availableAt"] == first["publishedAt"]
    monkeypatch.setenv("ABY_NEWS_DELAY_MINUTES", "45")
    assert news_delay_minutes() == 45
    monkeypatch.setenv("ABY_NEWS_DELAY_MINUTES", "nope")
    with pytest.raises(Exception) as excinfo:
        news_delay_minutes()
    assert getattr(excinfo.value, "code", "") == "SCHEMA_INVALID"


def test_filter_window_uses_publication_time() -> None:
    items = clean_news(load_fixture("news_raw.json"), symbol="510300")
    window = filter_window(items, start="2026-01-06T00:00:00+08:00", end="2026-01-06T09:15:00+08:00")
    assert [item["title"] for item in window] == ["隔夜海外市场回落"]


def test_news_window_looks_back_far_enough_for_a_shallow_source() -> None:
    # Eastmoney returns only ~10 recent items; an 18-hour band between the
    # baseline close and the readiness stamp intersects it almost always empty.
    start, end = news_window(
        "2026-11-04T15:00:00+08:00", "2026-11-05T09:15:00+08:00", lookback_days=7
    )
    assert start == "2026-10-28T15:00:00+08:00"
    assert end == "2026-11-05T09:15:00+08:00"


def test_news_window_end_is_the_leakage_bound_not_later(monkeypatch) -> None:
    monkeypatch.delenv("ABY_NEWS_LOOKBACK_DAYS", raising=False)
    assert news_lookback_days() == 7
    monkeypatch.setenv("ABY_NEWS_LOOKBACK_DAYS", "30")
    assert news_lookback_days() == 30
    monkeypatch.setenv("ABY_NEWS_LOOKBACK_DAYS", "999")
    with pytest.raises(Exception) as excinfo:
        news_lookback_days()
    assert getattr(excinfo.value, "code", "") == "SCHEMA_INVALID"


def test_rows_in_window_keeps_shallow_history_and_drops_the_future() -> None:
    rows = [
        {"新闻标题": "T-9", "发布时间": "2026-10-26 13:44:50"},
        {"新闻标题": "T-2", "发布时间": "2026-11-02 13:48:30"},
        {"新闻标题": "unpublished yet", "发布时间": "2026-11-05 12:28:57"},
        {"新闻标题": "no time", "新闻内容": "x"},
    ]
    kept = rows_in_window(
        rows, "2026-10-28T15:00:00+08:00", "2026-11-05T09:15:00+08:00"
    )
    assert [row["新闻标题"] for row in kept] == ["T-2"]
