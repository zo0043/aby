# aby_data — Python data sidecar (510300)

Local research tooling for the A-share multi-agent sandbox. It only fetches,
cleans and writes **immutable data snapshots**; it computes no features,
decisions or forecasts. The TypeScript reader (`packages/data`) consumes the
output and is the sole source of as-of slicing.

Research/engineering use only. Nothing here is investment advice.

## Requirements

- Python 3.11+ (stdlib only for cleaning, fixtures and validation).
- Optional, lazy-imported network libraries: `baostock`, `akshare`,
  `requests` (`pip install -e ".[baostock,akshare,network]"`).
- Tests: `pip install -r requirements-dev.txt` (pytest only).

## Commands

Run from `python/` (or install with `pip install -e .` and use `aby-data`):

```bash
# Offline deterministic fixture (no clock, no network)
python -m aby_data fixture --symbol 510300 --replay-date 2026-01-06 \
  --baseline-date 2026-01-05 --seed 42 --bars 48 --format jsonl \
  --out /tmp/snapshot [--include-sealed] [--force]

# Real refresh from free public sources into a NEW directory
python -m aby_data refresh --symbol 510300 --replay-date 2026-01-06 \
  --out /tmp/snapshot-real [--partial] \
  [--pcf-history /tmp/pcf-history]

# Accumulated historical PCF store (append-only, newest visible wins)
python -m aby_data pcf-history list --root /tmp/pcf-history [--symbol 510300]
python -m aby_data pcf-history import /tmp/snapshot-real --root /tmp/pcf-history

# Verify checksums, manifest schema, counts, 48-bar coverage, sealed gating
python -m aby_data validate /tmp/snapshot

# Print the verified manifest (one JSON object)
python -m aby_data manifest /tmp/snapshot
```

`--format` currently accepts only `jsonl`; Parquet is not implemented (the TS
loader reads JSONL). Exit codes: `0` ok, `2` argument/data/checksum/coverage,
`3` source/network/unavailable library, `4` schema/format, `5` retries
exhausted. Every failure prints exactly one JSON object
`{"code","message","details?"}` to stderr. There is no silent stale-data
fallback.

## Snapshot layout and immutability

```
out/
  manifest.json            # camelCase keys, matches packages/data/src/snapshot.ts
  checksums.sha256         # sha256 over manifest + every data file
  baseline/bars_5m.jsonl   # T-1, 48 five-minute bars (09:30-11:30, 13:00-15:00)
  baseline/daily.jsonl
  baseline/calendar.jsonl
  baseline/holdings.jsonl  # proxy, T-1 evening
  baseline/pcf.json        # PCF or proxy monthly weights, may be null
  baseline/nav.json
  stream/news.jsonl        # available_at = published_at + 30 min
  stream/social.jsonl      # proxy social digests
  stream/fundflow.jsonl
  sealed/outcome_bars_5m.jsonl  # empty unless --include-sealed
```

- `snapshot_id = sha256(schemaVersion + datasetVersion + replayDate +
  baselineAsOf + sorted(path, sha256))`. It excludes `createdAt`, so identical
  input always yields the same id.
- A snapshot directory is never modified. The writer assembles a hidden
  sibling, validates it, then renames it into place. An existing `--out` is
  refused (`SNAPSHOT_EXISTS`). `--force` exists **only** for `fixture`, and it
  will replace a directory only when its manifest declares
  `fixture.synthetic == true`; `refresh` has no force flag.
- Sealed rows are written only with `--include-sealed`; otherwise the file is
  present but empty and `sealed.paths` is `[]`. `scoringAllowed` is `false` for
  synthetic fixtures. `manifest`/`validate` only report sealed paths, never
  contents.
- Missing data is `null` plus `missingFields`/`manifest.missing`; zero is never
  written for an unknown value. `--partial` records gaps instead of aborting.

## Sources: real / proxy / simulated

| Dataset | Source | Mark | Notes |
|---|---|---|---|
| 5m bars, daily, calendar | BaoStock | `real` | 48-bar gap/duplicate/timezone checks |
| News | AkShare `stock_news_em` | `real` | untrusted; +30 min delay; body ≤400 chars |
| News tone/salience | — | not fabricated | left `null`; derived scores must be marked proxy |
| Guba posts / digest | AkShare Eastmoney | `proxy` | lexicon score `guba-digest-1`, 20-page cap |
| Fund flow / margin / LHB | AkShare Eastmoney | `real` | missing components stay `null` |
| Holder accounts, ETF shares | Eastmoney/fund disclosures | `proxy` | lagging, `lagDays`, confidence band |
| Position estimates | documented heuristic | `proxy` | `holdings-proxy-1`; never presented as fact |
| PCF | SSE current-day XML | `real` | refuses a PCF from another trade date |
| Monthly weights fallback | CSI | `proxy` | `fallback=true`, `lagDays`, shares/cash `null` |
| ETF NAV | Eastmoney fund info | `real` | IOPV/premium not implemented here |
| Fixture | generated | `simulated` (+ proxy blocks) | `fixture.synthetic=true`, not scorable |

PCF/weights enter a *refresh* snapshot only when `available_at <= T-1 15:00`;
today's PCF is never replayed as yesterday's basket. `refresh --pcf-history`
records today's real PCF into an append-only store (`<tradeDate>/<etf>.json`)
and prefers the newest stored PCF that is visible at the baseline, before
falling back to the current PCF or monthly weights. The synthetic fixture is
an exception by design: its PCF block is explicitly `proxy`/`fallback` and is
only there to exercise the readiness UI.

## Environment variables

| Variable | Meaning |
|---|---|
| `ABY_NEWS_DELAY_MINUTES` | News availability delay in minutes (default 30). |
| `ABY_PCF_URL` | Override the SSE PCF query URL. |
| `ABY_PCF_FILE` | Read a local PCF document instead of the network (audit/replay). |

No credentials are read, no `~/.dsh` paths are touched, and no paid APIs are
used.

## Tests

```bash
python -m pytest
```

Coverage includes: manifest determinism, checksum tamper detection, 48-bar
coverage/duplicate/gap handling, the 30-minute news delay and body truncation,
Guba rate-limit/page-cap with a fake clock, null-not-zero rules, PCF
fallback/proxy marking, CLI stderr JSON + exit codes, fixture reproducibility,
and (when local `tsx` is available) TypeScript `loadSnapshot` opening the
Python fixture.

## Known limitations

- Network refresh is not exercised by the test suite and public endpoints can
  change; failures surface as typed errors rather than cached data.
- Parquet output, IOPV/premium estimation, and trading-holiday derivation
  beyond the fetched calendar are not implemented.
- Historical PCF is only as complete as the days `refresh --pcf-history` has
  actually run; missing days fall back to monthly weights with `lagDays`.
- Guba pagination depends on AkShare's single-call API; the page cap is applied
  as a row cap and reported via `pageCapHit`.
- The Guba lexicon is a deliberately simple proxy method, not a sentiment
  model.
