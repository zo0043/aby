"""Typed errors and the stderr JSON envelope.

Exit codes follow docs/design/data-design.md section 6:

====  ==========================================================
0     success
2     arguments, missing data, checksum/manifest/coverage error
3     network or upstream source error (incl. unavailable library)
4     schema / format error (incl. unexpected internal error)
5     retries exhausted
====  ==========================================================
"""

from __future__ import annotations

from typing import Any

EXIT_OK = 0
EXIT_DATA = 2
EXIT_SOURCE = 3
EXIT_SCHEMA = 4
EXIT_RETRY = 5

#: Error code -> (exit code, retryable).  ``retryable`` is advisory metadata for
#: callers; the CLI itself never falls back to stale files.
CODE_TABLE: dict[str, tuple[int, bool]] = {
    "ARGUMENT_INVALID": (EXIT_DATA, False),
    "SNAPSHOT_EXISTS": (EXIT_DATA, False),
    "SNAPSHOT_NOT_FOUND": (EXIT_DATA, False),
    "SNAPSHOT_INVALID": (EXIT_DATA, False),
    "MANIFEST_INVALID": (EXIT_DATA, False),
    "CHECKSUM_MISMATCH": (EXIT_DATA, False),
    "COVERAGE_INVALID": (EXIT_DATA, False),
    "DATA_MISSING": (EXIT_DATA, False),
    "DUPLICATE_BARS": (EXIT_DATA, False),
    "BAR_GAP": (EXIT_DATA, False),
    "SEALED_DENIED": (EXIT_DATA, False),
    "UNSUPPORTED_FORMAT": (EXIT_SCHEMA, False),
    "SOURCE_UNAVAILABLE": (EXIT_SOURCE, False),
    "SOURCE_ERROR": (EXIT_SOURCE, True),
    "SOURCE_RATE_LIMIT": (EXIT_SOURCE, True),
    "SOURCE_TIMEOUT": (EXIT_SOURCE, True),
    "RETRY_EXHAUSTED": (EXIT_RETRY, False),
    "SCHEMA_INVALID": (EXIT_SCHEMA, False),
    "INTERNAL_ERROR": (EXIT_SCHEMA, False),
}


class AbyError(Exception):
    """Base class for every error that crosses the CLI boundary."""

    code = "INTERNAL_ERROR"

    def __init__(
        self,
        message: str,
        *,
        details: dict[str, Any] | None = None,
        code: str | None = None,
    ) -> None:
        super().__init__(message)
        if code is not None:
            self.code = code
        self.message = message
        self.details = details

    @property
    def exit_code(self) -> int:
        return CODE_TABLE.get(self.code, (EXIT_SCHEMA, False))[0]

    @property
    def retryable(self) -> bool:
        return CODE_TABLE.get(self.code, (EXIT_SCHEMA, False))[1]

    def envelope(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details:
            payload["details"] = self.details
        return payload


class UsageError(AbyError):
    code = "ARGUMENT_INVALID"


class SnapshotExists(AbyError):
    code = "SNAPSHOT_EXISTS"


class SnapshotNotFound(AbyError):
    code = "SNAPSHOT_NOT_FOUND"


class SnapshotInvalid(AbyError):
    code = "SNAPSHOT_INVALID"


class ManifestInvalid(AbyError):
    code = "MANIFEST_INVALID"


class ChecksumMismatch(AbyError):
    code = "CHECKSUM_MISMATCH"


class CoverageInvalid(AbyError):
    code = "COVERAGE_INVALID"


class DataMissing(AbyError):
    code = "DATA_MISSING"


class DuplicateBars(AbyError):
    code = "DUPLICATE_BARS"


class BarGap(AbyError):
    code = "BAR_GAP"


class SealedDenied(AbyError):
    code = "SEALED_DENIED"


class UnsupportedFormat(AbyError):
    code = "UNSUPPORTED_FORMAT"


class SchemaInvalid(AbyError):
    code = "SCHEMA_INVALID"


class SourceUnavailable(AbyError):
    code = "SOURCE_UNAVAILABLE"


class SourceError(AbyError):
    code = "SOURCE_ERROR"


class SourceRateLimit(AbyError):
    code = "SOURCE_RATE_LIMIT"


class SourceTimeout(AbyError):
    code = "SOURCE_TIMEOUT"


class RetryExhausted(AbyError):
    code = "RETRY_EXHAUSTED"


def unavailable_library(module: str, install: str) -> SourceUnavailable:
    return SourceUnavailable(
        f"optional dependency '{module}' is not installed; install it with: {install}",
        details={"module": module, "install": install},
    )
