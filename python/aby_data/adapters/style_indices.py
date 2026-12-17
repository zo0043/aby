"""CSI style-lane adapter for DS-8 S1.

Three daily index proxies provide observable cross-sectional calibration:
300 value, 300 growth and CSI 500. The residual lane is derived by the engine,
not fabricated as a fourth index.
"""

from __future__ import annotations

from typing import Any

from ..records import make_style_lane, num, pick
from ..timeutil import day_at, normalize_date
from .base import RawBatch, now_shanghai, require, table_records, wrap_source_error

STYLE_SOURCE = "akshare:csindex"
STYLE_ENDPOINT = "index_hist_csindex"
LANE_INDICES: dict[str, tuple[str, str]] = {
    "large_value": ("000919", "沪深300价值"),
    "large_growth": ("000918", "沪深300成长"),
    "mid_small": ("000905", "中证500"),
}


def fetch_style_lanes(start_date: str, end_date: str) -> RawBatch:
    try:
        ak = require("akshare", "pip install akshare")
        start = normalize_date(start_date).replace("-", "")
        end = normalize_date(end_date).replace("-", "")
        fetched = now_shanghai()
        records: list[dict[str, Any]] = []
        for lane_id, (code, name) in LANE_INDICES.items():
            frame = ak.index_hist_csindex(symbol=code, start_date=start, end_date=end)
            for row in table_records(frame):
                day = normalize_date(pick(row, "日期", "date") or "")
                close = num(pick(row, "收盘", "close"))
                pct = num(pick(row, "涨跌幅", "returnPct"))
                records.append(
                    make_style_lane(
                        lane_id=lane_id,
                        trade_date=day,
                        index_code=code,
                        index_name=name,
                        close=close,
                        return_pct=None if pct is None else pct / 100,
                        available_at=day_at(day, 18, 0),
                        source_mark="real",
                    )
                )
        records.sort(key=lambda item: (item["tradeDate"], item["laneId"]))
        return RawBatch(
            dataset="style_lanes",
            source=STYLE_SOURCE,
            endpoint=STYLE_ENDPOINT,
            records=records,
            fetched_at=fetched,
        )
    except Exception as exc:
        raise wrap_source_error(exc, source=STYLE_SOURCE, endpoint=STYLE_ENDPOINT) from exc
