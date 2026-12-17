"""Seal an existing pre-open snapshot with the replay day's real outcome bars.

The refresh command builds a snapshot before the session starts: the baseline
channel carries T-1 bars (engine-readable) and the sealed channel is left empty
because T's own bars do not exist yet. Once T closes, ``aby_data seal`` fetches
those bars and writes them into ``sealed/outcome_bars_5m.jsonl`` — the only file
touched — then re-derives manifest counts/checksums and appends an audit record.

Immutability contract: baseline/, stream/ and manifest fields other than the
sealed accounting are never modified. A failed fetch writes nothing.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .adapters.base import now_shanghai
from .adapters.baostock import clean_bars_5m, fetch_bars_5m
from .errors import AbyError, ManifestInvalid
from .snapshot import compute_checksum, compute_snapshot_id
from .timeutil import isoformat_sh

SH = timezone(timedelta(hours=8))
SEALED_REL = "sealed/outcome_bars_5m.jsonl"
BARS_EXPECTED = 48


def seal_snapshot(
    snapshot_dir: str | Path,
    *,
    symbol: str = "510300",
    force: bool = False,
    expected_bars: int = BARS_EXPECTED,
) -> dict[str, Any]:
    """Fetch the replay day's outcome bars and write them into an existing snapshot."""

    root = Path(snapshot_dir).expanduser().resolve()
    manifest_path = root / "manifest.json"
    if not manifest_path.is_file():
        raise ManifestInvalid(f"manifest.json not found: {manifest_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    replay = str(manifest["replayDate"])
    sealed_state = manifest.get("sealed") or {}
    if sealed_state.get("scoringAllowed") and not force:
        return {
            "ok": True,
            "action": "seal",
            "snapshot": str(root),
            "replayDate": replay,
            "skipped": True,
            "reason": "already sealed",
        }

    # 1. fetch the replay day's real 5-minute bars; prior close comes from the
    #    snapshot's own baseline daily row (T-1), never a refetch.
    prior_close = _baseline_close(root)
    batch = fetch_bars_5m(symbol, replay, replay)
    bars = clean_bars_5m(
        batch.records,
        symbol=symbol,
        trade_date=replay,
        prior_close=prior_close,
        expected=expected_bars,
        fetched_at=batch.fetched_at,
    )
    if len(bars) < expected_bars:
        raise AbyError("BAR_GAP", f"sealed bars incomplete: {len(bars)}/{expected_bars} present")

    # 2. write sealed/outcome_bars_5m.jsonl — the only data file touched
    sealed_path = root / "sealed" / "outcome_bars_5m.jsonl"
    sealed_path.parent.mkdir(parents=True, exist_ok=True)
    with sealed_path.open("w", encoding="utf-8") as handle:
        for bar in bars:
            handle.write(json.dumps(bar, ensure_ascii=False) + "\n")

    # 3. manifest: counts, sealed accounting, file entry, audit trail
    stamp = now_shanghai()
    manifest["counts"]["byDataset"]["sealed"] = {"real": len(bars), "proxy": 0, "simulated": 0}
    manifest["sealed"] = {
        "paths": [SEALED_REL],
        "scoringAllowed": True,
        "sealedAt": stamp,
        "sealSource": "baostock",
    }
    manifest.setdefault("amendments", []).append(
        {"at": stamp, "action": "seal", "reason": f"outcome bars fetched after close ({len(bars)} bars)"}
    )
    blob = sealed_path.read_bytes()
    for entry in manifest["files"]:
        if entry["path"] == SEALED_REL:
            entry["rows"] = len(bars)
            entry["bytes"] = len(blob)
            entry["sha256"] = hashlib.sha256(blob).hexdigest()
    # The snapshot id and manifest checksum are derived from the file inventory,
    # so sealing MUST recompute them — otherwise validate_snapshot fails with
    # "snapshotId does not match snapshot contents" on the next run.
    manifest["snapshotId"] = compute_snapshot_id(
        schema_version=str(manifest["schemaVersion"]),
        dataset_version=str(manifest["datasetVersion"]),
        replay_date=str(manifest["replayDate"]),
        baseline_as_of=str(manifest["baselineAsOf"]),
        files=manifest["files"],
    )
    manifest["checksum"] = compute_checksum(manifest["snapshotId"], manifest["files"])
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

    # 4. checksums.sha256 — manifest.json's own line refreshed last (it just changed)
    _refresh_checksums(root)

    return {
        "ok": True,
        "action": "seal",
        "snapshot": str(root),
        "replayDate": replay,
        "skipped": False,
        "bars": len(bars),
        "scoringAllowed": True,
        "snapshotId": manifest["snapshotId"],
    }


def _baseline_close(root: Path) -> float | None:
    """T-1 close from baseline/daily.jsonl (the row whose tradeDate == baselineTradeDate)."""

    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    baseline = str(manifest["baselineTradeDate"])
    daily_path = root / "baseline" / "daily.jsonl"
    if not daily_path.is_file():
        return None
    prior = None
    for line in daily_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if row.get("tradeDate") == baseline:
            prior = row.get("close")
    return prior


def _refresh_checksums(root: Path) -> None:
    cs_path = root / "checksums.sha256"
    lines = []
    for line in cs_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        digest, rel = line.split("  ", 1)
        target = root / rel
        if target.is_file():
            digest = hashlib.sha256(target.read_bytes()).hexdigest()
        lines.append(f"{digest}  {rel}")
    cs_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def cli_seal(args: argparse.Namespace) -> int:
    result = seal_snapshot(
        args.snapshot_dir,
        symbol=args.symbol,
        force=args.force,
        expected_bars=args.bars,
    )
    print(json.dumps(result, ensure_ascii=False))
    return 0
