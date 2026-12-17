import { describe, expect, it } from 'vitest'
import { evaluate, forecast, forecastView, settle, type DayBar, type StudyProtocol } from './study.ts'

const protocol = { schemaVersion: 1, trainingStart: '2026-01-06', evaluation: { start: '2026-01-09', end: '2026-01-09' }, minTrain: 2,
  ridge: 0.1, delta: 0.01, bootstrap: { blockLengths: [1, 2], replicates: 100, seed: 51 },
  minPaired: 4, minCoverage: 0.75, designAlternative: 0.05 } satisfies StudyProtocol
const days = ['2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09', '2026-01-12']
const bar = (tradeDate: string, close: number, availableAt = `${tradeDate}T07:30:00Z`, isTradable: boolean | null = true): DayBar =>
  ({ tradeDate, open: 10, close, availableAt, isTradable })
const bars = days.map((day, i) => bar(day, [8, 12, 8, 12, 10][i]!))

describe('historical direction study', () => {
  it('passes only visible-price rows to the prediction stage while retaining the next session date', () => {
    const later = { ...protocol, trainingStart: days[1]! }
    const view = forecastView(later, [...days, '2026-01-13'], [...bars, bar('2026-01-13', 25)])
    expect(view.sessions).toEqual(['2026-01-07', '2026-01-08', '2026-01-09', '2026-01-12'])
    expect(view.bars.map(row => row.tradeDate)).toEqual(['2026-01-07', '2026-01-08', '2026-01-09'])
    expect(forecast(later, view.sessions, view.bars)).toEqual(forecast(later, days, bars))
  })

  it('uses past closed labels, next exchange session, and makes identical predictions from a visible prefix', () => {
    const run = (rows: DayBar[]) => forecast(protocol, days, rows)
    const result = run(bars)
    expect(result).toEqual(run(bars.slice(0, 4)))
    expect(result).toEqual(run([...bars.slice(0, 4), bar(days[4]!, 1e9)]))
    expect(result.predictions[0]).toMatchObject({ decisionDate: days[3], targetDate: days[4], trainCount: 3, baseline: 0.6 })
    expect(result.predictions[0]!.candidate).toBeLessThan(0.6)
    const pairs = settle(result, date => bars.find(row => row.tradeDate === date))
    expect(pairs.rows[0]!.label).toBe(0)
    expect(settle(result, () => undefined).exclusions).toEqual([{ decisionDate: days[3], targetDate: days[4], reason: 'missing-outcome' }])
  })

  it('ignores sessions before the declared training window even when more history is available', () => {
    const later = { ...protocol, trainingStart: '2026-01-07' }
    const result = forecast(later, days, bars)
    expect(result.predictions[0]).toMatchObject({ trainCount: 2, baseline: 0.5 })
    expect(result).toEqual(forecast(later, days.slice(1), bars.slice(1)))
  })

  it('excludes a still-unavailable training label and does not jump across an unavailable decision bar', () => {
    const delayed = [...bars]
    delayed[2] = bar(days[2]!, 8, '2026-01-09T16:00:00+08:00')
    const result = forecast(protocol, days, delayed)
    expect(result.predictions[0]).toMatchObject({ trainCount: 1, baseline: 2 / 3, candidate: 2 / 3, fallback: 'insufficient-training' })
    delayed[3] = bar(days[3]!, 12, '2026-01-09T07:30:00.000001Z')
    expect(forecast(protocol, days, delayed).exclusions[0]!.reason).toBe('unavailable-decision-bar')
  })

  it('checks manual Brier and uses null intervals rather than certifying sparse/degraded evidence', () => {
    const f = forecast(protocol, days, bars)
    f.predictions[0] = { ...f.predictions[0]!, baseline: 0.5, candidate: 0.2 }
    const scored = settle(f, date => bars.find(row => row.tradeDate === date))
    expect(evaluate(protocol, scored)).toMatchObject({ pairedCount: 1, plannedCount: 1,
      baselineBrier: 0.25, candidateBrier: expect.closeTo(0.04), delta: expect.closeTo(-0.21),
      verdict: 'insufficient-evidence', intervals: [], mde: null })
  })

  function syntheticAlternatingPairs(n: number) {
    const sessions = Array.from({ length: n + 1 }, (_, i) => new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10))
    return { plannedCount: n, exclusions: [], rows: sessions.slice(1).map((targetDate, i) => ({
      decisionDate: sessions[i]!, decisionAt: `${sessions[i]}T15:30:00+08:00`, targetDate,
      targetStart: `${targetDate}T09:30:00+08:00`, targetEnd: `${targetDate}T15:00:00+08:00`,
      labelAvailableAt: `${targetDate}T15:30:00+08:00`, calendarId: 'SSE' as const,
      label: 1 as const, baseline: 0.5, candidate: i % 2 === 0 ? 0.75 : 0.5,
      fallback: null, trainCount: 8, inputHash: `fixture-${i}`,
    })) }
  }

  it('does not accept a zero-width interval forced by the block period', () => {
    const p = { ...protocol, minPaired: 80, bootstrap: { ...protocol.bootstrap, blockLengths: [2] } }
    expect(evaluate(p, syntheticAlternatingPairs(80))).toMatchObject({
      delta: -3 / 32, verdict: 'insufficient-evidence', reason: 'collapsed-bootstrap-interval', powerQualified: false,
    })
  })

  it('reports insufficient evidence when the resampling matrix exceeds its work budget', () => {
    const p = { ...protocol, bootstrap: { ...protocol.bootstrap, blockLengths: [5], replicates: 5_000 } }
    expect(evaluate(p, syntheticAlternatingPairs(3_001))).toMatchObject({
      pairedCount: 3_001, intervals: [], verdict: 'insufficient-evidence', reason: 'bootstrap-work-limit',
    })
  })

  it('resamples dates in order, refuses to bridge gaps, and measures an injected effect', () => {
    const calendar = Array.from({ length: 48 }, (_, i) => new Date(Date.UTC(2026, 1, i + 1)).toISOString().slice(0, 10))
    const fixture = calendar.map((day, i) => bar(day, i % 2 === 0 ? 8 : 12))
    const p = { ...protocol, evaluation: { start: calendar[12]!, end: calendar[46]! } }
    const frozen = forecast(p, calendar, fixture)
    const scored = settle(frozen, date => fixture.find(row => row.tradeDate === date))
    const result = evaluate(p, scored)
    expect(result).toMatchObject({ pairedCount: 35, verdict: 'met' })
    for (const blockLengths of [[], [1], [0, 2]]) {
      const diagnostic = evaluate({ ...p, bootstrap: { ...p.bootstrap, blockLengths } }, scored)
      expect([diagnostic.verdict, diagnostic.powerQualified]).toEqual(['insufficient-evidence', false])
      if (blockLengths[0] === 1) expect([diagnostic.reason, diagnostic.mde]).toEqual(['iid-only', null])
    }
    const correlated = { ...scored, rows: scored.rows.map((row, i) => ({
      ...row, label: 0 as const, baseline: 0.7, candidate: i < 18 ? 0.2 : 0.45,
    })) }
    const underpowered = evaluate({ ...p, minPaired: 30, bootstrap: { ...p.bootstrap, blockLengths: [5] } }, correlated)
    expect(underpowered.reason).toBe('insufficient-effective-pairs')
    expect(underpowered.uncertainty!.effectivePairedCount).toBeLessThan(30)
    expect(result.intervals).toHaveLength(2)
    expect(result).toMatchObject({
      uncertainty: {
        iidStandardError: expect.any(Number),
        standardError: expect.any(Number),
        effectivePairedCount: expect.any(Number),
      },
    })
    expect(result.uncertainty!.effectivePairedCount).toBeLessThanOrEqual(result.pairedCount)
    expect(result.intervals[0]).toMatchObject({ blockLength: 1, standardError: expect.any(Number) })
    expect(result).toEqual(evaluate(p, scored))
    const gap = settle(frozen, date => date === calendar[20] ? undefined : fixture.find(row => row.tradeDate === date))
    expect(evaluate(p, gap)).toMatchObject({ verdict: 'insufficient-evidence', reason: 'calendar-gap' })
  })
})
