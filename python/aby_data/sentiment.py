"""Bag-of-words sentiment proxy for news headlines.

The sources we can reach for free (Eastmoney ``stock_news_em``) publish text
only -- no sentiment score. ``clean_news`` therefore used to leave ``tone``
and ``salience`` as ``None``, which made the whole news channel numerically
inert: every agent saw headlines that could not move a belief.

This module derives those two fields from a fixed lexicon. It is a *proxy*,
never a source value, so the record carries ``fieldMarks = {tone: proxy,
salience: proxy}`` and the lexicon version. Rules that keep it honest:

* A headline with no lexicon hit stays ``None`` -- no neutral 0.5 is invented.
* A headline that matches only event words (``央行宣布降准``) is scored
  ``tone = 0.5`` with a raised salience: the event is worth reading, but the
  lexicon has not read a direction, and 0.5 is the engine's no-op.
* Matched spans are consumed once, longest term first, so ``创新高`` cannot
  also score as ``新高``.
* A negation character (``不未无没非难``) within two characters before a term
  cancels that hit, so ``无风险`` does not read as bearish.
* Direction is scaled by how much polarity evidence backs it, then clamped to
  (0.05, 0.95): one weak keyword never reads as conviction and the lexicon
  never claims certainty.
"""

from __future__ import annotations

from dataclasses import dataclass, field

LEXICON_VERSION = "ashare-lexicon-1.0.0"

NEGATION_CHARS = "不未无没非难"
NEGATION_WINDOW = 2

POSITIVE: dict[str, float] = {}
for _weight, _terms in {
    2.0: [
        "涨停",
        "大涨",
        "暴涨",
        "新高",
        "创新高",
        "利好",
        "增持",
        "回购",
        "净流入",
        "吸金",
        "超预期",
        "翻倍",
        "扭亏",
        "转正",
    ],
    1.5: [
        "上涨",
        "走强",
        "回暖",
        "反弹",
        "突破",
        "增长",
        "提振",
        "改善",
        "复苏",
        "盈利",
        "获批",
        "中标",
        "分红",
        "加码",
        "强劲",
        "活跃",
        "升温",
        "景气",
        "稳中向好",
        "配置需求",
    ],
    1.0: [
        "放量",
        "修复",
        "回升",
        "上行",
        "向好",
        "推动",
        "支持",
        "支撑",
        "布局",
        "扩容",
        "稳步",
    ],
}.items():
    for _term in _terms:
        POSITIVE[_term] = float(_weight)

NEGATIVE: dict[str, float] = {}
_NEGATIVE_TERMS = {
    2.0: [
        "跌停",
        "大跌",
        "暴跌",
        "利空",
        "减持",
        "净流出",
        "爆仓",
        "退市",
        "立案",
        "调查",
        "处罚",
        "罚款",
        "违规",
        "强平",
        "强制平仓",
        "商誉减值",
        "违约",
        "黑天鹅",
        "跳水",
        "崩",
        "造假",
        "暴雷",
    ],
    1.5: [
        "下跌",
        "走弱",
        "低迷",
        "缩量",
        "亏损",
        "下滑",
        "承压",
        "变脸",
        "诉讼",
        "仲裁",
        "质押",
        "恐慌",
        "冲击",
        "下调",
        "拖累",
        "破位",
        "倒挂",
        "挤兑",
        "赎回压力",
    ],
    1.0: [
        "风险",
        "波动",
        "不确定性",
        "回落",
        "调整",
        "抛压",
        "下行",
        "失血",
        "退潮",
        "低于预期",
        "不乐观",
    ],
}
for _weight, _terms in _NEGATIVE_TERMS.items():
    for _term in _terms:
        NEGATIVE[_term] = float(_weight)

EVENT_TERMS: dict[str, float] = {
    "央行": 2.0,
    "降准": 2.0,
    "降息": 2.0,
    "国常会": 2.0,
    "证监会": 2.0,
    "印花税": 2.0,
    "汇金": 2.0,
    "社保": 1.5,
    "退市": 2.0,
    "立案": 2.0,
    "重组": 2.0,
    "并购": 2.0,
    "停牌": 1.5,
    "熔断": 2.0,
    "创纪录": 2.0,
    "纪录": 1.5,
    "万亿": 2.0,
    "千亿": 1.5,
    "涨停": 1.5,
    "跌停": 1.5,
    "成交额": 1.0,
    "放量": 1.0,
    "净流入": 1.0,
    "吸金": 1.0,
    "创新高": 1.5,
    "季报": 1.0,
    "业绩": 1.0,
    "政策": 1.0,
    "会议": 1.0,
    "试点": 1.0,
    "批复": 1.5,
    "获批": 1.0,
    "中标": 1.0,
    "回购": 1.0,
    "减持": 1.0,
    "增持": 1.0,
    "分红": 1.0,
    "IPO": 1.0,
    "ETF": 0.5,
}


@dataclass(frozen=True)
class DerivedSentiment:
    tone: float
    salience: float
    hits: tuple[str, ...] = field(default=())


def _scan(text: str, lexicon: dict[str, float]) -> tuple[float, tuple[str, ...]]:
    """Weighted hits with span masking: each character participates once."""

    consumed: list[tuple[int, int]] = []
    hits: list[str] = []
    weight = 0.0
    for term in sorted(lexicon, key=lambda t: (-len(t), t)):
        start = text.find(term)
        while start != -1:
            end = start + len(term)
            if not any(span[0] < end and start < span[1] for span in consumed):
                consumed.append((start, end))
                tail = text[max(0, start - NEGATION_WINDOW) : start]
                if not any(char in NEGATION_CHARS for char in tail):
                    weight += lexicon[term]
                    hits.append(term)
            start = text.find(term, end)
    return weight, tuple(hits)


def score_text(text: str | None) -> DerivedSentiment | None:
    """Derive (tone, salience) from one string, or ``None`` when nothing matches.

    ``None`` is the honest answer for a headline the lexicon cannot read; the
    engine treats it as "unscored" instead of "neutral".
    """

    if not text:
        return None
    positive, pos_hits = _scan(text, POSITIVE)
    negative, neg_hits = _scan(text, NEGATIVE)
    # The event lexicon only adds salience; a term can be both a direction
    # word and an event word (``涨停``), which is why the scans run separately.
    event, event_hits = _scan(text, EVENT_TERMS)
    polarity = positive + negative
    if polarity == 0.0 and event == 0.0:
        return None
    net = (positive - negative) / polarity if polarity > 0 else 0.0
    # One weak hit must not read as conviction: the net direction is scaled by
    # how much polarity evidence backs it (2.0 weight units = fully stated).
    strength = min(1.0, polarity / 2.0)
    tone = round(min(0.95, max(0.05, 0.5 + 0.35 * net * strength)), 4)
    hits = tuple(dict.fromkeys((*pos_hits, *neg_hits, *event_hits)))
    distinct = min(len(set(hits)), 3)
    salience = round(min(0.95, max(0.05, 0.15 + 0.2 * min(event, 2.0) + 0.08 * distinct)), 4)
    return DerivedSentiment(tone=tone, salience=salience, hits=hits)


def score_news(title: str | None, body: str | None) -> DerivedSentiment | None:
    """Combine headline and body: the title carries 70% of the direction.

    Salience takes the stronger of the two -- importance is a ceiling, not an
    average, because one key event in the title is enough to make the item
    worth reading.
    """

    from_title = score_text(title)
    from_body = score_text(body) if body else None
    if from_title is None and from_body is None:
        return None
    if from_title is None:
        return from_body
    if from_body is None:
        return from_title
    hits = tuple(dict.fromkeys((*from_title.hits, *from_body.hits)))[:8]
    return DerivedSentiment(
        tone=round(0.7 * from_title.tone + 0.3 * from_body.tone, 4),
        salience=round(max(from_title.salience, from_body.salience), 4),
        hits=hits,
    )
