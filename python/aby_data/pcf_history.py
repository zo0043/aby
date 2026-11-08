"""Append-only local PCF accumulation store.

The SSE endpoint only serves the *current* PCF, so a replay day T can never
obtain T-1 weights from the network. This module keeps every PCF that a daily
refresh observes, keyed by trade date, and answers ``load`` queries strictly
from documents whose ``asOf`` is not later than the requested instant. A
today's PCF can therefore never leak into a past baseline.

Layout::

    <root>/<tradeDate>/<etfSymbol>.json

Writes are atomic (temp file + ``os.replace``) and idempotent: recording the
same payload twice returns the existing path unchanged; a different payload
for an already recorded trade date raises ``SCHEMA_INVALID`` instead of
silently replacing history.
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any, Iterable

from .errors import SchemaInvalid, SnapshotNotFound
from .timeutil import normalize_date, normalize_instant

DEFAULT_ETF = "510300"
_REQUIRED_KEYS = ("tradeDate", "etfSymbol", "asOf", "constituents")


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _validate(pcf: dict[str, Any], *, etf_symbol: str | None) -> dict[str, Any]:
    if not isinstance(pcf, dict):
        raise SchemaInvalid("PCF history entry must be an object")
    for key in _REQUIRED_KEYS:
        if pcf.get(key) is None:
            raise SchemaInvalid(f"PCF history entry is missing {key}", details={"field": key})
    trade_date = normalize_date(pcf["tradeDate"])
    symbol = str(pcf["etfSymbol"]).strip()
    if etf_symbol is not None and symbol != etf_symbol:
        raise SchemaInvalid(
            "PCF is for a different ETF",
            details={"requested": etf_symbol, "document": symbol},
        )
    as_of = normalize_instant(pcf["asOf"])
    if as_of[:10] > trade_date:
        raise SchemaInvalid(
            "PCF asOf is after its own trade date",
            details={"tradeDate": trade_date, "asOf": as_of},
        )
    if pcf.get("fallback") is True or pcf.get("sourceMark") != "real":
        raise SchemaInvalid(
            "only a real PCF can enter the history store (monthly weights are a proxy)",
            details={"sourceMark": pcf.get("sourceMark"), "fallback": pcf.get("fallback")},
        )
    constituents = pcf["constituents"]
    if not isinstance(constituents, list) or not constituents:
        raise SchemaInvalid("PCF history entry has no constituents")
    for item in constituents:
        if not isinstance(item, dict) or not item.get("symbol"):
            raise SchemaInvalid("PCF constituent is missing a symbol")
    normalized = dict(pcf)
    normalized["tradeDate"] = trade_date
    normalized["etfSymbol"] = symbol
    normalized["asOf"] = as_of
    return normalized


def _entry_path(root: str | Path, trade_date: str, etf_symbol: str) -> Path:
    return Path(root).expanduser().resolve() / trade_date / f"{etf_symbol}.json"


def record_pcf(
    root: str | Path,
    pcf: dict[str, Any],
    *,
    etf_symbol: str | None = None,
) -> tuple[Path, bool]:
    """Persist one PCF; return ``(path, created)``.

    ``created`` is ``False`` when an identical document was already stored.
    """

    normalized = _validate(pcf, etf_symbol=etf_symbol)
    path = _entry_path(root, normalized["tradeDate"], normalized["etfSymbol"])
    blob = _canonical(normalized) + "\n"
    if path.is_file():
        existing = path.read_text(encoding="utf-8")
        if _canonical(json.loads(existing)) == _canonical(normalized):
            return path, False
        raise SchemaInvalid(
            "PCF history already holds a different document for this trade date",
            details={"path": str(path), "tradeDate": normalized["tradeDate"]},
        )

    path.parent.mkdir(parents=True, exist_ok=True)
    handle = tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        prefix=f".{path.name}.tmp-",
        dir=str(path.parent),
        delete=False,
    )
    temp = Path(handle.name)
    try:
        handle.write(blob)
        handle.flush()
        os.fsync(handle.fileno())
        handle.close()
        os.replace(temp, path)
    except Exception:
        handle.close()
        temp.unlink(missing_ok=True)
        raise
    return path, True


def _iter_entries(root: str | Path, *, etf_symbol: str | None = None) -> Iterable[dict[str, Any]]:
    base = Path(root).expanduser().resolve()
    if not base.is_dir():
        return
    for day_dir in sorted(base.iterdir()):
        if not day_dir.is_dir():
            continue
        for file in sorted(day_dir.glob("*.json")):
            try:
                value = json.loads(file.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                raise SchemaInvalid(
                    "PCF history entry is not valid JSON",
                    details={"path": str(file), "error": str(exc)},
                ) from exc
            if not isinstance(value, dict):
                raise SchemaInvalid("PCF history entry must be an object", details={"path": str(file)})
            if etf_symbol is not None and value.get("etfSymbol") != etf_symbol:
                continue
            normalized = _validate(value, etf_symbol=etf_symbol)
            if normalized["tradeDate"] != day_dir.name:
                raise SchemaInvalid(
                    "PCF history directory does not match the document trade date",
                    details={"path": str(file), "directory": day_dir.name},
                )
            yield {**normalized, "path": str(file)}


def load_pcf_history(
    root: str | Path,
    *,
    as_of: str,
    etf_symbol: str = DEFAULT_ETF,
    trade_date: str | None = None,
) -> dict[str, Any] | None:
    """Latest PCF with ``asOf <= as_of`` (and, optionally, a fixed trade date)."""

    stamp = normalize_instant(as_of)
    wanted_day = normalize_date(trade_date) if trade_date else None
    best: dict[str, Any] | None = None
    for entry in _iter_entries(root, etf_symbol=etf_symbol):
        if wanted_day and entry["tradeDate"] != wanted_day:
            continue
        if entry["asOf"] > stamp:
            continue
        if best is None or (entry["asOf"], entry["tradeDate"]) > (best["asOf"], best["tradeDate"]):
            best = entry
    if best is None:
        return None
    return {key: value for key, value in best.items() if key != "path"}


def list_pcf_history(
    root: str | Path,
    *,
    etf_symbol: str | None = None,
) -> list[dict[str, Any]]:
    """Metadata for every stored PCF, sorted by trade date."""

    entries = [
        {
            "tradeDate": entry["tradeDate"],
            "etfSymbol": entry["etfSymbol"],
            "asOf": entry["asOf"],
            "constituents": len(entry["constituents"]),
            "path": entry["path"],
            "provenance": entry.get("provenance"),
        }
        for entry in _iter_entries(root, etf_symbol=etf_symbol)
    ]
    return sorted(entries, key=lambda entry: (entry["tradeDate"], entry["etfSymbol"]))


def import_snapshot_pcf(
    root: str | Path,
    snapshot_dir: str | Path,
    *,
    etf_symbol: str | None = None,
) -> dict[str, Any]:
    """Copy ``baseline/pcf.json`` from a verified snapshot into the store."""

    from .snapshot import load_manifest

    snapshot = Path(snapshot_dir).expanduser().resolve()
    load_manifest(snapshot, verify=True)
    source = snapshot / "baseline" / "pcf.json"
    if not source.is_file():
        raise SnapshotNotFound("snapshot has no baseline/pcf.json", details={"path": str(source)})
    try:
        pcf = json.loads(source.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise SchemaInvalid("baseline/pcf.json is not valid JSON", details={"error": str(exc)}) from exc
    if not isinstance(pcf, dict):
        raise SchemaInvalid("baseline/pcf.json must be an object")
    path, created = record_pcf(root, pcf, etf_symbol=etf_symbol)
    return {
        "ok": True,
        "created": created,
        "path": str(path),
        "tradeDate": pcf["tradeDate"],
        "etfSymbol": pcf["etfSymbol"],
        "asOf": pcf["asOf"],
    }
