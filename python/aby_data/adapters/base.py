"""Shared adapter plumbing: raw batches, lazy imports, source timestamps.

Network access lives only in ``aby_data.adapters``. Importing an adapter module
never imports baostock/akshare/requests; those are resolved on the first fetch
call and produce a typed ``SOURCE_UNAVAILABLE`` error with an install hint when
missing. All ``clean_*`` functions in adapters are pure and testable offline.
"""

from __future__ import annotations

import importlib
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from ..errors import SourceError, unavailable_library
from ..timeutil import SHANGHAI, isoformat_sh


@dataclass
class RawBatch:
    """Raw upstream payload plus audit metadata (see data-design section 6)."""

    dataset: str
    source: str
    endpoint: str
    records: list[dict[str, Any]] = field(default_factory=list)
    raw_path: str | None = None
    fetched_at: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    def as_source_entry(self, fetched_at: str | None = None) -> dict[str, Any]:
        return {
            "id": self.source,
            "datasets": [self.dataset],
            "fetchedAt": fetched_at or self.fetched_at or "",
        }


def require(module: str, install: str) -> Any:
    """Lazy-import a third-party module or raise SOURCE_UNAVAILABLE."""

    try:
        return importlib.import_module(module)
    except ImportError as exc:  # pragma: no cover - depends on local env
        raise unavailable_library(module, install) from exc


def now_shanghai() -> str:
    """Timestamp used by live fetchers only (never by cleaning/fixture code)."""

    return isoformat_sh(datetime.now(tz=SHANGHAI))


def table_records(table: Any) -> list[dict[str, Any]]:
    """Convert an AkShare/pandas DataFrame (or list of dicts) to plain rows."""

    if table is None:
        return []
    if isinstance(table, list):
        return [dict(row) for row in table]
    if hasattr(table, "to_dict"):
        try:
            return [dict(row) for row in table.to_dict("records")]
        except TypeError as exc:  # pragma: no cover - pandas API drift
            raise SourceError("unexpected tabular payload from source") from exc
    raise SourceError(
        "source returned an unsupported payload type",
        details={"type": type(table).__name__},
    )


def wrap_source_error(exc: BaseException, *, source: str, endpoint: str) -> SourceError:
    return SourceError(
        f"{source} request failed at {endpoint}: {exc}",
        details={"source": source, "endpoint": endpoint, "error": repr(exc)},
    )
