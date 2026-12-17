import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { empiricalCrps, evaluateRange, forecastRange, parseRangeProtocol, settleRange, type RangeProtocol } from './rangeStudy.ts'
import type { DayBar } from './study.ts'

const days = ['2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09', '2026-01-12', '2026-01-13']
const bar = (tradeDate: string, value: number, availableAt = `${tradeDate}T07:30:00Z`, isTradable: boolean | null = true): DayBar =>
  ({ tradeDate, open: 8, close: 8 * (1 + value), availableAt, isTradable })
const bars = days.map((d, i) => bar(d, [0, 0.25, 0.25, 0, -0.125, 0][i]!))
const protocol = {
  schemaVersion: 1, trainingStart: days[0]!, evaluation: { start: days[3]!, end: days[3]! },
  lambda: 0.5, sigmaFloor: 0.01, minHistory: 4, minPaired: 6, minCoverage: 0.8, delta: 0.005,
  bootstrap: { blockLengths: [2], replicates: 100, seed: 19 },
} satisfies RangeProtocol

describe('offline return-distribution comparison', () => {
  it('scores the empirical CDF by CRPS, including a degenerate forecast', () => {
    expect(empiricalCrps([2], 1)).toBe(1)
    expect(empiricalCrps([0, 2], 1)).toBe(0.5)
    expect(empiricalCrps([0, 0, 1, 1], 0)).toBe(0.25)
    expect(() => empiricalCrps([], 0)).toThrow()
    expect(() => empiricalCrps(Array<number>(2), 0)).toThrow(/CRPS/)
    expect(() => empiricalCrps([NaN], 0)).toThrow(/CRPS/)
    expect(() => empiricalCrps([Number.MAX_VALUE], -Number.MAX_VALUE)).toThrow(/CRPS/)
  })

  it('freezes prior-only EWMA innovations and the exact SSE target; outcome poison changes scores only', () => {
    const frozen = forecastRange(protocol, days, bars)
    expect(frozen).toEqual(forecastRange(protocol, days, bars.slice(0, 4)))
    expect(frozen).toEqual(forecastRange(protocol, days, [...bars.slice(0, 4), bar(days[4]!, 10, 'invalid-time')]))
    expect(frozen.historyReturns).toEqual([0, 0.25, 0.25, 0])
    expect(frozen.innovations).toEqual([1, -1.5])
    expect(frozen.plans[0]).toMatchObject({
      decisionDate: days[3], targetDate: days[4], historyCount: 4, innovationCount: 2,
      ewmaMean: 0.09375, ewmaSigma: expect.closeTo(0.15934435979977452, 12),
    })
    const result = settleRange(frozen, date => bars.find(row => row.tradeDate === date))
    expect(result.rows[0]).toMatchObject({ realizedReturn: -0.125, extreme: false,
      baseline: { crps: 0.1875, covered: false, width: 0.25 },
      challenger: { crps: expect.closeTo(0.09959022487485908, 10), covered: true } })
    expect(settleRange(frozen, () => bar(days[5]!, 0)).exclusions).toMatchObject([
      { targetDate: days[4], reason: 'invalid-outcome' },
    ])
    expect(evaluateRange(protocol, result)).toMatchObject({ pairedCount: 1, coverage: 1,
      extreme: { count: 0, baseline: null }, verdict: 'insufficient-evidence', intervals: [] })
    const tail = settleRange(frozen, date => bar(date, -0.5))
    expect(evaluateRange(protocol, tail)).toMatchObject({ extreme: { count: 1, baseline: { intervalCoverage: 0 } } })
  })

  it('excludes still-unavailable or nontradable history and keeps equal-instant offsets inclusive', () => {
    const late = [...bars.slice(0, 3), bar(days[3]!, 0, '2026-01-09T15:30:01+08:00')]
    const notTradable = [...bars.slice(0, 3), bar(days[3]!, 0, '2026-01-09T15:30:00+08:00', null)]
    const malformed = [...bars.slice(0, 3), bar(days[3]!, 0, 'invalid-time')]
    for (const input of [late, notTradable, malformed]) {
      expect(forecastRange(protocol, days, input)).toMatchObject({ plannedCount: 1, plans: [],
        exclusions: [{ decisionDate: days[3], targetDate: days[4], reason: 'insufficient-history' }] })
    }
    expect(forecastRange(protocol, days, [...bars.slice(0, 3), bar(days[3]!, 0, '2026-01-09T15:30:00+08:00')]).plans)
      .toEqual(forecastRange(protocol, days, bars).plans)
  })

  it('rejects a malformed calendar even beyond the projection', () => {
    expect(() => forecastRange(protocol, [...days, days[4]!], bars)).toThrow(/sorted and unique/)
    expect(() => forecastRange(protocol, [...days, 'not-a-date'], bars)).toThrow(/civil date/)
  })

  it('excludes malformed outcome availability without aborting settlement', () => {
    const frozen = forecastRange(protocol, days, bars)
    expect(settleRange(frozen, date => bar(date, 0, 'invalid-time'))).toMatchObject({
      rows: [], exclusions: [{ targetDate: days[4], reason: 'invalid-outcome' }],
    })
  })

  it('does not certify a collapsed circular bootstrap on alternating paired deltas', () => {
    const sessions = Array.from({ length: 11 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10))
    const sample = sessions.map((d, i) => bar(d, i % 3 / 8))
    const p = { ...protocol, trainingStart: sessions[0]!, evaluation: { start: sessions[4]!, end: sessions[9]! } }
    const paired = settleRange(forecastRange(p, sessions, sample), date => sample.find(row => row.tradeDate === date))
    expect(paired.rows).toHaveLength(6)
    paired.rows.forEach((row, i) => {
      row.delta = i % 2 === 0 ? -0.015 : -0.025
      row.baseline.crps = 0.05
      row.challenger.crps = row.baseline.crps + row.delta
    })
    const report = evaluateRange(p, paired)
    expect(report).toMatchObject({ verdict: 'insufficient-evidence', reason: 'collapsed-bootstrap-interval',
      intervals: [{ lower: expect.closeTo(-0.02, 12), upper: expect.closeTo(-0.02, 12) }] })
  })

  it('evaluates only paired days, emits deterministic non-IID intervals, never bridges a gap', () => {
    const sessions = Array.from({ length: 38 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10))
    const sample = sessions.map((d, i) => bar(d, [0, 0.015, -0.01, 0.05, 0, -0.05][i % 6]!))
    const p = { ...protocol, trainingStart: sessions[0]!, evaluation: { start: sessions[11]!, end: sessions[36]! } }
    const frozen = forecastRange(p, sessions, sample)
    const byDate = new Map(sample.map(row => [row.tradeDate, row]))
    const paired = settleRange(frozen, date => byDate.get(date))
    const result = evaluateRange(p, paired)
    expect(result).toMatchObject({ plannedCount: 26, pairedCount: 26, coverage: 1, intervals: [{
      blockLength: 2, lower: expect.any(Number), upper: expect.any(Number),
    }] })
    expect(result.delta).toBeCloseTo(result.challenger!.crps - result.baseline!.crps, 12)
    expect(result).toEqual(evaluateRange(p, paired))
    byDate.delete(sessions[20]!)
    expect(evaluateRange(p, settleRange(frozen, date => byDate.get(date)))).toMatchObject({
      plannedCount: 26, pairedCount: 25, verdict: 'insufficient-evidence', reason: 'calendar-gap', intervals: [],
    })
  })

  it('rejects empty, IID-only or non-increasing block plans before evaluation', () => {
    for (const blockLengths of [[], [1], [3, 2], [2, 2]]) {
      expect(() => parseRangeProtocol({ ...protocol, bootstrap: { ...protocol.bootstrap, blockLengths } })).toThrow(/block/)
    }
    expect(parseRangeProtocol(protocol)).toEqual(protocol)
  })
})

it('runs the independent CLI offline on a Python-produced verified bundle', () => {
  const root = mkdtempSync(join(tmpdir(), 'aby-range-test-'))
  try {
    const repo = fileURLToPath(new URL('../../..', import.meta.url))
    const history = join(root, 'history')
    const spec = join(root, 'spec.json')
    const python = `
from datetime import date, timedelta
from aby_data.adapters import baostock
from aby_data.adapters.base import RawBatch
from aby_data.history import import_history
import sys
prices = {"2026-01-06": "8", "2026-01-07": "10", "2026-01-08": "10", "2026-01-09": "8", "2026-01-12": "7"}
stamp = "2026-01-15T09:00:00+08:00"
def dates(s, e):
    first = date.fromisoformat(s)
    return [(first + timedelta(days=i)).isoformat() for i in range((date.fromisoformat(e)-first).days+1)]
def calendar(s, e):
    return RawBatch("calendar", "baostock", "offline", [{"calendar_date": d, "is_trading_day": str(int(d in prices))} for d in dates(s,e)], fetched_at=stamp)
def daily(symbol, s, e):
    assert symbol == "510300"
    return RawBatch("bars_daily", "baostock", "offline", [{"date": d, "open": "8", "close": prices[d], "low": "7", "high": "10", "code": "sh.510300", "adjustflag": "3", "tradestatus": "1"} for d in dates(s,e) if d in prices], fetched_at=stamp)
baostock.fetch_calendar, baostock.fetch_daily = calendar, daily
import_history("2026-01-06", "2026-01-12", sys.argv[1])
`
    const env = { ...process.env, PYTHONPATH: join(repo, 'python'), PYTHONDONTWRITEBYTECODE: '1', TSX_DISABLE_CACHE: '1' }
    execFileSync('python3', ['-c', python, history], { cwd: repo, env })
    writeFileSync(spec, JSON.stringify(protocol))
    const args = ['--import', 'tsx', 'scripts/research-range-evaluate.ts', '--history', history, '--protocol', spec]
    const options = { cwd: repo, env, encoding: 'utf8' as const }
    const first = execFileSync(process.execPath, args, options)
    expect(first).toBe(execFileSync(process.execPath, args, options))
    expect(JSON.parse(first)).toMatchObject({
      evidenceClass: 'historical-proxy-development', symbol: '510300', metric: 'empirical-crps',
      lineage: { batchId: expect.stringMatching(/^sha256:/) }, implementation: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      evaluation: { pairedCount: 1, verdict: 'insufficient-evidence', rows: [{ targetDate: '2026-01-12', realizedReturn: -0.125 }] },
    })
    const invalid = spawnSync(process.execPath, [...args, '--history', history], options)
    expect(invalid.status).toBe(1)
    expect(invalid.stdout).toBe('')
  } finally {
    rmSync(root, { recursive: true })
  }
}, 15_000)
