"""Command line interface: ``python -m aby_data``.

Success prints exactly one JSON object on stdout. Every failure prints exactly
one JSON object ``{code,message,details?}`` on stderr and exits non-zero
(2 data/args, 3 source, 4 schema, 5 retries). There is no fallback to a
previous snapshot anywhere.
"""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any

from . import __version__
from .errors import AbyError, SchemaInvalid, UnsupportedFormat, UsageError
from .fixture import DEFAULT_BASELINE, DEFAULT_REPLAY, DEFAULT_SEED, generate_fixture
from .history import MAX_CHUNK_DAYS, import_history
from .pcf_history import import_snapshot_pcf, list_pcf_history
from .refresh import run_refresh
from .seal import seal_snapshot
from .snapshot import load_manifest, validate_snapshot
from .timeutil import normalize_date


def _date(value: str, field: str = "date") -> str:
    """Normalize a CLI date, mapping a malformed value to an argument error."""

    try:
        return normalize_date(value, field=field)
    except SchemaInvalid as exc:
        raise UsageError(exc.message, details=exc.details) from exc


class JsonArgumentParser(argparse.ArgumentParser):
    """Argparse that never writes free-form text for an error."""

    def error(self, message: str) -> None:  # type: ignore[override]
        raise UsageError(message, details={"usage": self.format_usage().strip()})


def build_parser() -> JsonArgumentParser:
    parser = JsonArgumentParser(
        prog="aby_data",
        description="Local A-share data sidecar for the aby sandbox (510300).",
    )
    parser.add_argument("--version", action="version", version=f"aby_data {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    refresh = sub.add_parser("refresh", help="fetch free public sources into a new snapshot")
    refresh.add_argument("--symbol", default="510300")
    refresh.add_argument("--replay-date", required=True, help="T (replay day), YYYY-MM-DD")
    refresh.add_argument("--baseline-date", default=None, help="T-1 (defaults to the calendar)")
    refresh.add_argument("--out", required=True, help="new snapshot directory (must not exist)")
    refresh.add_argument(
        "--partial",
        action="store_true",
        help="write an incomplete snapshot and record gaps in manifest.missing",
    )
    refresh.add_argument("--max-pages", type=int, default=5, help="Guba pages (hard cap 20)")
    refresh.add_argument(
        "--news-delay", type=int, default=None, help="news availability delay minutes (default 30)"
    )
    refresh.add_argument(
        "--news-lookback-days",
        type=int,
        default=None,
        help="how many days before the baseline close a scraped headline may be published (default 7)",
    )
    refresh.add_argument("--baseline-as-of", default=None)
    refresh.add_argument("--readiness-as-of", default=None)
    refresh.add_argument(
        "--pcf-history",
        default=None,
        help="directory of accumulated historical PCFs (read T-1, record today's)",
    )

    daily = sub.add_parser("history", help="fetch an isolated 510300 unadjusted daily history bundle")
    daily.add_argument("--start", required=True, help="inclusive first calendar date, YYYY-MM-DD")
    daily.add_argument("--end", required=True, help="inclusive last calendar date, YYYY-MM-DD")
    daily.add_argument("--out", required=True, help="isolated history bundle directory (never overwritten)")
    daily.add_argument("--chunk-days", type=int, default=MAX_CHUNK_DAYS, help="max calendar days per request (1–366)")

    history = sub.add_parser("pcf-history", help="manage the append-only PCF store")
    history_sub = history.add_subparsers(dest="history_command", required=True)
    history_import = history_sub.add_parser("import", help="import baseline/pcf.json from a snapshot")
    history_import.add_argument("snapshot_dir")
    history_import.add_argument("--root", required=True, help="PCF history directory")
    history_list = history_sub.add_parser("list", help="list stored PCFs")
    history_list.add_argument("--root", required=True, help="PCF history directory")
    history_list.add_argument("--symbol", default=None)

    validate = sub.add_parser("validate", help="verify checksums, schema, counts and coverage")
    validate.add_argument("snapshot_dir")

    seal = sub.add_parser("seal", help="write the replay day's real outcome bars into an existing snapshot")
    seal.add_argument("snapshot_dir")
    seal.add_argument("--symbol", default="510300")
    seal.add_argument("--bars", type=int, default=48)
    seal.add_argument("--force", action="store_true", help="re-seal even if scoringAllowed is already true")

    manifest = sub.add_parser("manifest", help="print the manifest after verification")
    manifest.add_argument("snapshot_dir")

    fixture = sub.add_parser("fixture", help="generate the deterministic offline fixture")
    fixture.add_argument("--symbol", default="510300")
    fixture.add_argument("--replay-date", default=DEFAULT_REPLAY)
    fixture.add_argument("--baseline-date", default=DEFAULT_BASELINE)
    fixture.add_argument("--seed", type=int, default=DEFAULT_SEED)
    fixture.add_argument("--bars", type=int, default=48)
    fixture.add_argument(
        "--format",
        default="jsonl",
        help="output format; only jsonl is implemented (the TS loader reads it)",
    )
    fixture.add_argument("--out", required=True)
    fixture.add_argument("--include-sealed", action="store_true")
    fixture.add_argument(
        "--force",
        action="store_true",
        help="replace an existing *fixture* directory (refused for non-fixture snapshots)",
    )
    return parser


def _emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + "\n")


def _summary(manifest: dict[str, Any]) -> dict[str, Any]:
    readiness = manifest.get("readiness") or {}
    return {
        "snapshotId": manifest.get("snapshotId"),
        "replayDate": manifest.get("replayDate"),
        "baselineTradeDate": manifest.get("baselineTradeDate"),
        "baselineAsOf": manifest.get("baselineAsOf"),
        "readinessAsOf": manifest.get("readinessAsOf"),
        "files": len(manifest.get("files") or []),
        "counts": manifest.get("counts"),
        "missing": manifest.get("missing"),
        "readiness": {key: value.get("state") for key, value in readiness.items()},
        "sealed": manifest.get("sealed"),
    }


def _dispatch(args: argparse.Namespace) -> dict[str, Any]:
    if args.command == "refresh":
        path, manifest = run_refresh(
            symbol=args.symbol,
            replay_date=_date(args.replay_date, "replayDate"),
            out_dir=args.out,
            partial=args.partial,
            baseline_date=args.baseline_date,
            max_pages=args.max_pages,
            news_delay=args.news_delay,
            news_lookback_days=args.news_lookback_days,
            baseline_as_of=args.baseline_as_of,
            readiness_as_of=args.readiness_as_of,
            pcf_history_dir=args.pcf_history,
        )
        return {"ok": True, "command": "refresh", "out": path, "partial": bool(args.partial), **_summary(manifest)}

    if args.command == "history":
        out, manifest, reused = import_history(
            _date(args.start, "start"), _date(args.end, "end"), args.out, chunk_days=args.chunk_days,
        )
        return {"ok": True, "command": "history", "out": str(out), "reused": reused, **manifest}

    if args.command == "pcf-history":
        if args.history_command == "import":
            return import_snapshot_pcf(args.root, args.snapshot_dir, etf_symbol=args.symbol)
        if args.history_command == "list":
            entries = list_pcf_history(args.root, etf_symbol=args.symbol)
            return {"ok": True, "command": "pcf-history", "count": len(entries), "entries": entries}
        raise UsageError(f"unknown pcf-history command: {args.history_command}")

    if args.command == "seal":
        return {"ok": True, "command": "seal", **seal_snapshot(args.snapshot_dir, symbol=args.symbol, force=args.force, expected_bars=args.bars)}

    if args.command == "validate":
        result = validate_snapshot(args.snapshot_dir)
        return {"command": "validate", **result}

    if args.command == "manifest":
        manifest = load_manifest(args.snapshot_dir, verify=True)
        return manifest

    if args.command == "fixture":
        if str(args.format).lower() != "jsonl":
            raise UnsupportedFormat(
                "only --format jsonl is implemented; the TypeScript loader reads JSONL",
                details={"format": args.format},
            )
        if args.bars < 2 or args.bars > 48 or args.bars % 2 != 0:
            raise UsageError("--bars must be an even number in [2, 48]", details={"bars": args.bars})
        out, manifest = generate_fixture(
            args.out,
            symbol=args.symbol,
            replay_date=_date(args.replay_date, "replayDate"),
            baseline_date=_date(args.baseline_date, "baselineDate"),
            seed=args.seed,
            bars=args.bars,
            include_sealed=args.include_sealed,
            force=args.force,
        )
        return {
            "ok": True,
            "command": "fixture",
            "out": out,
            "seed": args.seed,
            "includeSealed": bool(args.include_sealed),
            **_summary(manifest),
        }

    raise UsageError(f"unknown command: {args.command}")


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
        _emit(_dispatch(args))
        return 0
    except AbyError as exc:
        sys.stderr.write(json.dumps(exc.envelope(), ensure_ascii=False) + "\n")
        return exc.exit_code
    except BrokenPipeError:  # pragma: no cover - shell pipe closed
        return 0
    except Exception as exc:  # defensive: still one JSON object, non-zero exit
        payload = {
            "code": "INTERNAL_ERROR",
            "message": str(exc) or type(exc).__name__,
            "details": {"type": type(exc).__name__},
        }
        sys.stderr.write(json.dumps(payload, ensure_ascii=False) + "\n")
        return 4


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
