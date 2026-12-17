import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync, readFileSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { verifyHistoryBundle } from './history.ts'

const repo = fileURLToPath(new URL('../../..', import.meta.url))
const script = `
from datetime import date, timedelta
from aby_data.history import import_history
from aby_data.adapters import baostock
from aby_data.adapters.base import RawBatch
from sys import argv

PRICES = {"2026-01-08": "12", "2026-01-09": "8", "2026-01-12": "11.5625", "2026-01-13": "10"}
FETCHED = "2026-01-15T09:00:00.432109+08:00"
def dates(start, end):
    a, b = date.fromisoformat(start), date.fromisoformat(end)
    return [(a + timedelta(days=i)).isoformat() for i in range((b - a).days + 1)]
def calendar(start, end):
    rows = [{"calendar_date": d, "is_trading_day": str(int(d in PRICES))} for d in dates(start, end)]
    return RawBatch("calendar", "baostock", "offline_fixture", rows, fetched_at=FETCHED)
def daily(symbol, start, end):
    assert symbol == "510300"
    rows = [{"date": d, "code": "sh.510300", "adjustflag": "3", "tradestatus": "1",
             "open": "10", "high": "13", "low": "7", "close": PRICES[d]} for d in dates(start, end) if d in PRICES]
    return RawBatch("bars_daily", "baostock", "offline_fixture", rows, fetched_at=FETCHED)
baostock.fetch_calendar, baostock.fetch_daily = calendar, daily
for destination in argv[1:]:
    FETCHED = "2026-01-15T09:00:00.432109+08:00"
    PRICES["2026-01-08"] = "12"
    PRICES["2026-01-13"] = "10"
    if destination.endswith("revised-target"):
        PRICES["2026-01-13"] = "12"
        FETCHED = "2026-01-16T09:00:00.432109+08:00"
    if destination.endswith("revised-training"):
        PRICES["2026-01-08"] = "9"
    import_history("2026-01-08", "2026-01-13", destination, chunk_days=2)
`
let root: string, good: string, corrupt: string, revised: string, training: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'aby-research-fixture-'))
  good = join(root, 'valid')
  corrupt = join(root, 'corrupt')
  revised = join(root, 'revised-target')
  training = join(root, 'revised-training')
  execFileSync('python3', ['-c', script, good, corrupt, training, revised], {
    cwd: repo, env: { ...process.env, PYTHONPATH: join(repo, 'python'), PYTHONDONTWRITEBYTECODE: '1' },
  })
  appendFileSync(join(corrupt, 'daily.jsonl'), '{}\n')
  writeFileSync(join(root, 'study.json'), JSON.stringify({ schemaVersion: 1, trainingStart: '2026-01-08',
    evaluation: { start: '2026-01-09', end: '2026-01-12' }, minTrain: 2, ridge: 0.1,
    delta: 0.01, minPaired: 4, minCoverage: 0.75, designAlternative: 0.05,
    bootstrap: { blockLengths: [1, 2], replicates: 100, seed: 5 } }))
})
afterAll(() => { if (root) rmSync(root, { recursive: true }) })

it('validates manifest and artifact checksums from the real offline Python history publisher', () => {
  const bundle = verifyHistoryBundle(good)
  expect(bundle.sessions).toEqual(['2026-01-08', '2026-01-09', '2026-01-12', '2026-01-13'])
  expect(bundle.sourceMark).toBe('real') // source adapter tag on the fixture bytes, not proof of market origin
  expect(bundle.batchId).toMatch(/^sha256:[0-9a-f]{64}$/)
  expect(bundle.bars[1]).toMatchObject({ tradeDate: '2026-01-09', close: 8, isTradable: true })
  expect(bundle.bars[2]?.close).toBe(11.562) // Python half-even tie
})
it('rejects changed payload bytes even if every JSONL line is parseable', () => {
  expect(() => verifyHistoryBundle(corrupt)).toThrow(/checksum/)
})
it.each([
  ['raw date', 'daily.jsonl', '"date":"2026-01-08"', '"date":"2026-01-09"', /identity/],
  ['normalized close', 'daily.jsonl', '"close":12.0', '"close":11.0', /OHLC parity/],
  ['raw session flag', 'calendar.jsonl', '"is_trading_day":"1"', '"is_trading_day":"0"', /calendar parity/],
])('checks %s against source fields, even after rehashing', (name, file, from, to, error) => {
  const altered = join(root, name)
  cpSync(good, altered, { recursive: true })
  const artifact = join(altered, file)
  const manifest = join(altered, 'manifest.json')
  // Repair both digests so the inconsistency reaches semantic validation.
  const original = readFileSync(artifact, 'utf8')
  expect(original).toContain(from)
  writeFileSync(artifact, original.replace(from, to))
  execFileSync('python3', ['-c', `
from aby_data.hashing import sha256_file, sha256_text
import json
from pathlib import Path
from sys import argv
manifest = Path(argv[1])
body = json.loads(manifest.read_bytes())
body.pop("batchId")
for entry in body["files"]:
    if entry["path"] == Path(argv[2]).name:
        entry["sha256"] = sha256_file(argv[2])
body["batchId"] = "sha256:" + sha256_text(body)
manifest.write_text(json.dumps(body))
`, manifest, artifact], { cwd: repo, env: { ...process.env, PYTHONPATH: join(repo, 'python'), PYTHONDONTWRITEBYTECODE: '1' } })
  expect(() => verifyHistoryBundle(altered)).toThrow(error)
})

it('CLI emits deterministic proxy/development JSON with an explicit sparse verdict', () => {
  const protocol = join(root, 'study.json')
  writeFileSync(protocol, JSON.stringify({ schemaVersion: 1, trainingStart: '2026-01-08', evaluation: { start: '2026-01-09', end: '2026-01-12' },
    minTrain: 2, ridge: 0.1, delta: 0.01, minPaired: 4, minCoverage: 0.75, designAlternative: 0.05,
    bootstrap: { blockLengths: [1, 2], replicates: 100, seed: 5 } }))
  const command = ['--import', 'tsx', 'scripts/research-evaluate.ts', '--history', good, '--protocol', protocol]
  const opts = { cwd: repo, encoding: 'utf8' as const, env: { ...process.env, TSX_DISABLE_CACHE: '1' } }
  const first = execFileSync(process.execPath, command, opts)
  expect(first).toBe(execFileSync(process.execPath, command, opts))
  expect(JSON.parse(first)).toMatchObject({
    evidenceClass: 'historical-proxy-development', calendarId: 'SSE',
    implementation: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/), node: process.versions.node },
    evaluation: { pairedCount: 2, verdict: 'insufficient-evidence',
      rows: [{ targetDate: '2026-01-12', label: 1, baseline: 1 / 3 }, { targetDate: '2026-01-13', label: 0 }] },
  })
  const invalid = spawnSync(process.execPath, command.map(arg => arg === good ? corrupt : arg), opts)
  expect(invalid.status).toBe(1)
  expect(invalid.stdout).toBe('')
  expect(invalid.stderr).toMatch(/checksum/)

  const dir = join(root, 'cache')
  mkdirSync(dir)
  const cached = (history = good) => {
    const child = spawnSync(process.execPath, [
      ...command.map(arg => arg === good ? history : arg), '--cache-dir', dir, '--cache-stats',
    ], opts)
    expect(child.status, child.stderr).toBe(0)
    return { output: child.stdout, stages: JSON.parse(child.stderr).stages }
  }
  const cold = cached()
  const warm = cached()
  expect(cold.output).toBe(first)
  expect(warm.output).toBe(first)
  expect(cold.stages.prediction.computations).toBe(1)
  expect(warm.stages.prediction.computations).toBe(0)
  expect(warm.stages.settlement.computations).toBe(0)
  const correction = cached(revised)
  expect(correction.output).toBe(execFileSync(process.execPath, command.map(arg => arg === good ? revised : arg), opts))
  const changed = JSON.parse(correction.output)
  expect(changed.frozen).toEqual(JSON.parse(first).frozen)
  expect(changed.lineage.batchId).not.toBe(JSON.parse(first).lineage.batchId)
  expect(changed.evaluation.rows.at(-1).label).toBe(1)
  expect(correction.stages.prediction.computations).toBe(0)
  expect(correction.stages.settlement.computations).toBe(1)
  expect(cached(training).stages.prediction.computations).toBe(1)

  const invalidCached = spawnSync(process.execPath, [
    ...command.map(arg => arg === good ? corrupt : arg), '--cache-dir', dir,
  ], opts)
  expect(invalidCached.stdout).toBe('')
  expect(invalidCached.stderr).toMatch(/checksum/)

  const overlap = join(root, 'research-artifacts-v1')
  cpSync(good, overlap, { recursive: true })
  const invalidRoot = spawnSync(process.execPath, [
    ...command.map(arg => arg === good ? overlap : arg), '--cache-dir', root,
  ], opts)
  expect(invalidRoot.status).toBe(1)
  expect(invalidRoot.stdout).toBe('')
  expect(invalidRoot.stderr).toMatch(/separate from the history/)
}, 20_000)

it('benchmarks one fixture study with parity and honest baseline labels', () => {
  const benchmark = spawnSync(process.execPath, [
    '--import', 'tsx', 'scripts/benchmark-research.ts', '--history', good, '--protocol', join(root, 'study.json'),
    '--source', 'fixture', '--trials', '2', '--revised-history', revised,
  ], { cwd: repo, encoding: 'utf8', env: { ...process.env, TSX_DISABLE_CACHE: '1' } })
  expect(benchmark.status, benchmark.stderr).toBe(0)
  const report = JSON.parse(benchmark.stdout)
  expect(report).toMatchObject({ source: 'fixture', uniqueResearchQuestions: 1,
    historicalSpeedup: null, sandboxSpeedup: null, acceptance100x: 'not-validated' })
  expect(report.cases.map((item: { name: string }) => item.name)).toEqual([
    'cold', 'warm', 'evaluation-change', 'outcome-correction', 'prediction-change', 'full-cache-reset',
  ])
  const [cold, warm, evaluation, correction, prediction, reset] = report.cases
  expect(warm.preflight).toEqual(cold.preflight)
  expect(reset.preflight).toEqual(cold.preflight)
  expect(evaluation.preflight.protocolHash).not.toBe(cold.preflight.protocolHash)
  expect(prediction.preflight.protocolHash).not.toBe(cold.preflight.protocolHash)
  expect(prediction.preflight.lineage).toEqual(cold.preflight.lineage)
  expect(correction.preflight.protocolHash).toBe(cold.preflight.protocolHash)
  expect(correction.preflight.lineage.batchId).not.toBe(cold.preflight.lineage.batchId)
  expect(correction.parity).toBe(true)
  expect(correction.trials).toHaveLength(2)
  expect(correction.trials[0].cached.stages).toMatchObject({
    prediction: { computations: 0 }, settlement: { computations: 1 }, evaluation: { computations: 1 },
  })
}, 90_000)
