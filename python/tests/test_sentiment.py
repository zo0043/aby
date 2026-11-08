from __future__ import annotations

from aby_data.sentiment import (
    EVENT_TERMS,
    LEXICON_VERSION,
    NEGATIVE,
    POSITIVE,
    DerivedSentiment,
    score_news,
    score_text,
)


def test_no_hit_returns_none_rather_than_a_neutral_score() -> None:
    assert score_text("今日两市统计口径说明") is None
    assert score_text("") is None
    assert score_text(None) is None


def test_event_only_headline_is_neutral_direction_with_high_salience() -> None:
    # An unclassified event still deserves to reach the agent's attention, but
    # the lexicon has read no direction, so tone must stay exactly 0.5 (the
    # engine's no-op), not be dropped and not be guessed.
    derived = score_text("央行宣布降准")
    assert derived is not None
    assert derived.tone == 0.5
    assert derived.salience > 0.5


def test_direction_and_strength() -> None:
    bullish = score_text("ETF放量上涨")
    bearish = score_text("ETF缩量下跌")
    assert bullish is not None and bearish is not None
    assert bullish.tone > 0.5 > bearish.tone
    assert abs(bullish.tone - 0.5) == abs(bearish.tone - 0.5)


def test_a_single_weak_keyword_does_not_saturate() -> None:
    weak = score_text("市场放量")
    strong = score_text("涨停、创新高、净流入、翻倍")
    assert weak is not None and strong is not None
    assert 0.5 < weak.tone < 0.75
    assert strong.tone > weak.tone
    assert strong.tone < 0.95


def test_mixed_polarity_cancels_towards_neutral() -> None:
    mixed = score_text("净流出与净流入对冲")
    assert mixed is not None
    assert mixed.tone == 0.5
    assert mixed.salience > 0.2


def test_overlapping_terms_are_consumed_once() -> None:
    # 创新高 also contains 新高; masking must stop it counting twice and
    # inflating both polarity weight and the salience hit count.
    combined = score_text("净利润创新高")
    assert combined is not None
    assert combined.hits.count("创新高") == 1
    assert "新高" not in combined.hits


def test_negation_within_two_characters_cancels_the_hit() -> None:
    assert score_text("无风险利率说明") is None
    assert score_text("风险释放") is not None


def test_salience_ranks_an_event_above_a_plain_move() -> None:
    event = score_text("央行宣布降准")
    plain = score_text("市场下跌")
    assert event is not None and plain is not None
    assert event.tone == 0.5
    assert event.salience > plain.salience
    assert 0.05 < plain.salience < 0.95


def test_scoring_is_deterministic_across_calls() -> None:
    text = "宽基ETF底仓配置需求持续升温！成交额接近翻倍"
    first = score_text(text)
    second = score_text(text)
    assert first is not None and second is not None
    assert first == second
    assert isinstance(first, DerivedSentiment)


def test_title_carries_seventy_percent_of_the_direction() -> None:
    bearish_title = score_news("海外市场大跌", "但国内政策利好、资金净流入、业绩创新高")
    bullish_title = score_news("国内政策利好、资金净流入", "海外市场大跌")
    assert bearish_title is not None and bullish_title is not None
    assert bearish_title.tone < bullish_title.tone
    # Importance is a ceiling, not an average.
    assert bearish_title.salience == bullish_title.salience


def test_body_alone_can_score_when_the_title_is_blank_of_keywords() -> None:
    derived = score_news("沪深300ETF说明", "份额持续放量，成交额站上百亿关口")
    assert derived is not None
    assert derived.tone > 0.5


def test_extreme_headlines_stay_inside_the_honest_band() -> None:
    for text in [
        "涨停",
        "跌停",
        "央行降准印花税万亿",
        "缩量下跌抛压风险波动不确定性下行",
        "创新高翻倍净流入吸金增持回购超预期",
    ]:
        derived = score_text(text)
        assert derived is not None
        # 0.35 gain on a clamped net direction means the lexicon never claims
        # the certainty the [0.05, 0.95] bounds would imply.
        assert 0.05 < derived.tone < 0.95
        assert 0.05 < derived.salience < 0.95


def test_lexicon_version_is_recorded() -> None:
    assert LEXICON_VERSION == "ashare-lexicon-1.0.0"
    assert POSITIVE and NEGATIVE and EVENT_TERMS
    assert set(POSITIVE.values()) <= {1.0, 1.5, 2.0}
    assert set(NEGATIVE.values()) <= {1.0, 1.5, 2.0}
