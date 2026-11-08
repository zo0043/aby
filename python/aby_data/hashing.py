"""Deterministic JSON/JSONL serialization and SHA-256 helpers.

Canonical JSON mirrors the TypeScript ``canonicalJson`` used by the snapshot
writer: recursively sorted keys, compact separators, UTF-8, no whitespace.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Iterable

#: Matches the TS side (``canonicalJson`` = JSON.stringify of sorted keys).
CANONICAL_SEPARATORS = (",", ":")


def canonical_json(value: Any) -> str:
    return json.dumps(
        value,
        sort_keys=True,
        separators=CANONICAL_SEPARATORS,
        ensure_ascii=False,
        allow_nan=False,
    )


def sha256_hex(data: bytes | str) -> str:
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def sha256_text(value: Any) -> str:
    return sha256_hex(canonical_json(value))


def sha256_file(path: Path | str, chunk: int = 1 << 20) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            block = handle.read(chunk)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def jsonl_bytes(records: Iterable[dict[str, Any]]) -> bytes:
    """Compact JSONL, one record per line, LF terminated. Empty -> b''."""

    lines = [
        json.dumps(record, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        for record in records
    ]
    return ("\n".join(lines) + "\n").encode("utf-8") if lines else b""


def json_bytes(value: Any, *, pretty: bool = True) -> bytes:
    if pretty:
        text = json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False)
    else:
        text = json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    return text.encode("utf-8")


def parse_jsonl(text: str | bytes) -> list[dict[str, Any]]:
    if isinstance(text, bytes):
        text = text.decode("utf-8")
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def count_lines(data: bytes) -> int:
    if not data:
        return 0
    return sum(1 for line in data.split(b"\n") if line.strip())
