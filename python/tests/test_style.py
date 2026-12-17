from __future__ import annotations

import pytest

from aby_data.adapters import style_indices


def test_fetch_style_lanes_normalizes_four_csi_proxies(monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeAk:
        def index_hist_csindex(self, *, symbol: str, start_date: str, end_date: str):
            assert start_date == "20260901"
            assert end_date == "20261130"
            return [
                {"日期": "2026-11-30", "收盘": 100.0, "涨跌幅": 1.25},
                {"日期": "2026-11-29", "收盘": None, "涨跌幅": None},
            ]

    monkeypatch.setattr(style_indices, "require", lambda *args, **kwargs: FakeAk())
    batch = style_indices.fetch_style_lanes("2026-09-01", "2026-11-30")
    assert batch.dataset == "style_lanes"
    assert len(batch.records) == 6
    assert {row["laneId"] for row in batch.records} == set(style_indices.LANE_INDICES)
    first = next(row for row in batch.records if row["tradeDate"] == "2026-11-30")
    assert first["returnPct"] == pytest.approx(0.0125)
    assert first["sourceMark"] == "real"
    missing = next(row for row in batch.records if row["tradeDate"] == "2026-11-29")
    assert missing["close"] is None
    assert missing["returnPct"] is None
