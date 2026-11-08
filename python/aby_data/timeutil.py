"""Asia/Shanghai time helpers and the 48-slot trading session.

Pure functions only: no clock reads. Every function that produces a timestamp
returns an ISO-8601 string with an explicit ``+08:00`` offset.
"""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta, timezone

from .errors import SchemaInvalid

SHANGHAI = timezone(timedelta(hours=8), "Asia/Shanghai")
BAR_MINUTES = 5
BARS_PER_NORMAL_DAY = 48

_ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ISO_MINUTE = re.compile(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$")


def parse_instant(value: object, *, field: str = "timestamp") -> datetime:
    """Parse a source timestamp and return it in Asia/Shanghai.

    Accepted shapes (all seen from free public sources):

    * ``2026-01-05T09:35:00+08:00`` / ISO with any explicit offset (converted)
    * ``2026-01-05 09:35:00`` / ``2026-01-05T09:35`` (naive -> Shanghai)
    * ``20260105093500000`` (BaoStock 5m, 17 digits, milliseconds)
    * ``20260105093500`` (14 digits)
    * ``2026-01-05`` (midnight Shanghai)
    * ``datetime`` objects, naive treated as Shanghai
    * epoch seconds / milliseconds (int/float)

    Anything else raises :class:`SchemaInvalid`. An explicit offset is honoured
    and converted; naive values are *documented* as Shanghai (BaoStock never
    emits an offset).
    """

    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, date):
        dt = datetime(value.year, value.month, value.day, tzinfo=SHANGHAI)
    elif isinstance(value, bool):
        raise SchemaInvalid(f"{field}: boolean is not a timestamp", details={field: value})
    elif isinstance(value, (int, float)):
        number = float(value)
        # Heuristic: > 1e11 is epoch milliseconds.
        seconds = number / 1000.0 if number > 1e11 else number
        dt = datetime.fromtimestamp(seconds, tz=timezone.utc).astimezone(SHANGHAI)
    elif value is None:
        raise SchemaInvalid(f"{field}: missing timestamp", details={field: None})
    else:
        text = str(value).strip()
        if not text:
            raise SchemaInvalid(f"{field}: empty timestamp", details={field: value})
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            if re.fullmatch(r"\d{17}", text):
                base = datetime.strptime(text[:14], "%Y%m%d%H%M%S")
                dt = base + timedelta(milliseconds=int(text[14:]))
                dt = dt.replace(tzinfo=SHANGHAI)
            elif re.fullmatch(r"\d{14}", text):
                dt = datetime.strptime(text, "%Y%m%d%H%M%S").replace(tzinfo=SHANGHAI)
            elif _ISO_DATE.match(text) or _ISO_MINUTE.match(text):
                dt = datetime.fromisoformat(text)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=SHANGHAI)
            else:
                dt = datetime.fromisoformat(text)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=SHANGHAI)
        except ValueError as exc:
            raise SchemaInvalid(
                f"{field}: unparseable timestamp {text!r}", details={field: text}
            ) from exc
    return dt.astimezone(SHANGHAI)


def isoformat_sh(dt: datetime) -> str:
    """Format as ``YYYY-MM-DDTHH:MM:SS+08:00`` (seconds precision)."""

    return dt.astimezone(SHANGHAI).strftime("%Y-%m-%dT%H:%M:%S+08:00")


def normalize_instant(value: object, *, field: str = "timestamp") -> str:
    return isoformat_sh(parse_instant(value, field=field))


def normalize_date(value: object, *, field: str = "date") -> str:
    """Normalize a trading day to ``YYYY-MM-DD``."""

    if isinstance(value, datetime):
        return value.astimezone(SHANGHAI).strftime("%Y-%m-%d")
    if isinstance(value, date):
        return value.isoformat()
    text = str(value or "").strip().replace("/", "-")
    candidate = None
    if re.fullmatch(r"\d{8}", text):
        candidate = f"{text[:4]}-{text[4:6]}-{text[6:]}"
    elif re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        candidate = text
    elif re.fullmatch(r"\d{4}-\d{2}-\d{2}[T ].+", text):
        return parse_instant(text, field=field).strftime("%Y-%m-%d")
    if candidate is not None:
        try:
            date.fromisoformat(candidate)
        except ValueError as exc:
            raise SchemaInvalid(
                f"{field}: invalid trading day {value!r}", details={field: value}
            ) from exc
        return candidate
    raise SchemaInvalid(f"{field}: invalid trading day {value!r}", details={field: value})


def day_at(day: str, hour: int, minute: int = 0) -> str:
    """``YYYY-MM-DD`` + time -> ``...+08:00`` ISO instant."""

    return f"{normalize_date(day)}T{hour:02d}:{minute:02d}:00+08:00"


def day_start(day: str) -> str:
    return day_at(day, 0, 0)


def day_end(day: str) -> str:
    return f"{normalize_date(day)}T23:59:59+08:00"


def date_of(value: object) -> date:
    return parse_instant(value).date()


def days_between(later: object, earlier: object) -> int:
    return (date_of(later) - date_of(earlier)).days


def previous_weekday(day: str) -> str:
    """Calendar-day previous weekday (holiday-unaware); adapters use the
    exchange calendar when one is available."""

    current = date.fromisoformat(normalize_date(day)) - timedelta(days=1)
    while current.weekday() >= 5:
        current -= timedelta(days=1)
    return current.isoformat()


def bar_slots(day: str, bars: int = BARS_PER_NORMAL_DAY) -> list[dict[str, object]]:
    """Build ``bars`` equal-length slots covering 09:30-11:30 and 13:00-15:00.

    Only ``bars`` values whose half-session size divides 120 minutes are
    accepted, so each slot is a whole number of minutes. The normal A-share day
    is 48 five-minute slots; smaller values exist only for tests/fixtures.
    """

    day = normalize_date(day)
    if bars < 2 or bars > BARS_PER_NORMAL_DAY or bars % 2 != 0:
        from .errors import UsageError

        raise UsageError(f"--bars must be an even number in [2, {BARS_PER_NORMAL_DAY}]")
    per_session = bars // 2
    if 120 % per_session != 0:
        from .errors import UsageError

        raise UsageError(f"--bars={bars} does not divide the 120-minute session evenly")
    step = 120 // per_session
    slots: list[dict[str, object]] = []
    index = 0
    for start_minute, session in ((9 * 60 + 30, "morning"), (13 * 60, "afternoon")):
        for offset in range(per_session):
            start = start_minute + offset * step
            end = start + step
            slots.append(
                {
                    "index": index,
                    "session": session,
                    "start_minute": start,
                    "end_minute": end,
                    "start": day_at(day, start // 60, start % 60),
                    "end": day_at(day, end // 60, end % 60),
                }
            )
            index += 1
    return slots


def slot_for_end(value: object, day: str, bars: int = BARS_PER_NORMAL_DAY) -> dict[str, object] | None:
    """Match a bar end timestamp to a session slot (minute precision)."""

    dt = parse_instant(value)
    minutes = dt.hour * 60 + dt.minute
    for slot in bar_slots(day, bars):
        if slot["end_minute"] == minutes:  # type: ignore[index]
            return slot
    return None


def coverage_window(bars: list[dict], expected: int) -> dict[str, object]:
    """Coverage summary for 5-minute bars (no zero filling)."""

    actual = len(bars)
    missing = max(0, expected - actual)
    starts = [b.get("start") for b in bars if b.get("start")]
    ends = [b.get("end") for b in bars if b.get("end")]
    return {
        "expected": expected,
        "actual": actual,
        "missingBars": missing,
        "missingPct": round(missing / expected * 100.0, 4) if expected else None,
        "start": min(starts) if starts else None,
        "end": max(ends) if ends else None,
    }
