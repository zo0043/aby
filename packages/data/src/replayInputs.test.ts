import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SnapshotBundle, SnapshotFile } from '@aby/contracts'
import { makeFixtureBundle } from './fixture.ts'
import * as inputs from './replayInputs.ts'

const calendarPath = 'baseline/calendar.jsonl'
const dailyPath = 'baseline/daily.jsonl'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aby-replay-inputs-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

function bundle(replayDate: string, baselineDay: string): SnapshotBundle {
  const b = makeFixtureBundle({ replayDate, baselineDay })
  b.manifest.fixture = undefined
  b.manifest.readinessAsOf = `${replayDate}T09:15:00+08:00`
  return b
}

function artifact(b: SnapshotBundle, path: string, rows: object[]): SnapshotFile {
  const content = rows.map((row) => JSON.stringify(row) + '\n').join('')
  const file = join(root, b.manifest.replayDate, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return {
    path, format: 'jsonl', rows: rows.length, bytes: Buffer.byteLength(content), visibility: 'baseline',
    schema: path === calendarPath ? 'calendar@1.0.0' : 'daily_bar@1.0.0',
    sha256: createHash('sha256').update(content).digest('hex'),
  }
}

function daily(tradeDate: string, close: number, availableAt = `${tradeDate}T15:30:00+08:00`) {
  return { tradeDate, close, availableAt, symbol: '510300', sourceMark: 'real' }
}

const sessions = [
  ['2026-01-08', true], ['2026-01-09', true], ['2026-01-10', false],
  ['2026-01-11', false], ['2026-01-12', true], ['2026-01-13', true],
] as const

function calendar(rows: ReadonlyArray<readonly [string, boolean]> = sessions) {
  return rows.map(([tradeDate, isTradingDay]) => ({
    tradeDate, isTradingDay, source: 'baostock', sourceMark: 'real', exchange: 'SSE',
  }))
}

function save(b: SnapshotBundle, bars: object[], days = calendar()) {
  b.manifest.files = [artifact(b, dailyPath, bars), artifact(b, calendarPath, days)]
  writeManifest(b)
}

function writeManifest(b: SnapshotBundle) {
  writeFileSync(join(root, b.manifest.replayDate, 'manifest.json'), JSON.stringify(b.manifest))
}

describe('shared replay inputs', () => {
  it('uses official coverage and compares daily availability at the replay cutoff by instant', () => {
    const prior = bundle('2026-01-09', '2026-01-08')
    const replay = bundle('2026-01-12', '2026-01-09')
    const next = bundle('2026-01-13', '2026-01-12')
    save(prior, [daily('2026-01-08', 4)])
    // Equal via different offset. This T−1 row would be invisible at T−1 15:00.
    replay.manifest.readinessAsOf = '2026-01-12T01:15:00Z'
    save(replay, [daily('2026-01-09', 4.4, '2026-01-12T10:15:00+09:00')])
    save(next, [daily('2026-01-12', 4.8)])
    const result = inputs.replayInputs(root, ['2026-01-13', '2026-01-09', '2026-01-12'])
    expect(result.calendar).toEqual(['2026-01-09', '2026-01-12', '2026-01-13'])
    const history = result.historyFor(replay)
    expect(history.historyReturns).toHaveLength(1)
    expect(history.historyReturns[0]).toBeCloseTo(0.1)
    expect(history.priorReturn).toBeCloseTo(0.1)

    const earlier = { ...replay, manifest: { ...replay.manifest, readinessAsOf: '2026-01-12T09:14:59.999+08:00' } }
    expect(result.historyFor(earlier)).toEqual({ historyReturns: [] })
  })

  it('does not substitute an earlier return when the exact prior session lacks a bar', () => {
    const replay = bundle('2026-01-13', '2026-01-12')
    save(replay, [daily('2026-01-08', 4), daily('2026-01-09', 4.4)])
    const history = inputs.replayInputs(root, ['2026-01-13']).historyFor(replay)
    expect(history.historyReturns).toHaveLength(1)
    expect(history.historyReturns[0]).toBeCloseTo(0.1)
    expect(history.priorReturn).toBeUndefined()
  })

  it('rejects gaps in civil-day calendar coverage, including missing closed dates', () => {
    const prior = bundle('2026-01-09', '2026-01-08')
    const replay = bundle('2026-01-12', '2026-01-09')
    const partialCalendar = calendar(sessions.filter(([date]) => date !== '2026-01-10'))
    save(prior, [daily('2026-01-08', 4)], partialCalendar)
    save(replay, [daily('2026-01-09', 4.4)], partialCalendar)
    const result = inputs.replayInputs(root, ['2026-01-09', '2026-01-12'])
    expect(result.calendar).toEqual([])
    expect(result.historyFor(replay).priorReturn).toBeUndefined()
  })

  it('does not stitch returns over a supported session whose price is missing', () => {
    const replay = bundle('2026-01-13', '2026-01-12')
    save(replay, [daily('2026-01-08', 4), daily('2026-01-12', 5)])
    expect(inputs.replayInputs(root, ['2026-01-13']).historyFor(replay)).toEqual({ historyReturns: [] })
  })

  it('will not turn a tainted daily artifact or preloaded unverified bars into a score baseline', () => {
    const replay = bundle('2026-01-13', '2026-01-12')
    save(replay, [daily('2026-01-09', 4), daily('2026-01-12', 4.4)])
    writeFileSync(join(root, '2026-01-13', dailyPath), JSON.stringify(daily('2026-01-12', 9)) + '\n')
    replay.baselineDaily[0]!.sourceMark = 'real'
    const result = inputs.replayInputs(root, ['2026-01-13'], new Map([['2026-01-13', replay]]))
    expect(result.calendar).toEqual(['2026-01-13'])
    expect(result.historyFor(replay)).toEqual({ historyReturns: [] })
  })

  it('rejects a calendar file whose declared path is not the designated baseline path', () => {
    const replay = bundle('2026-01-13', '2026-01-12')
    save(replay, [daily('2026-01-09', 4), daily('2026-01-12', 4.4)])
    replay.manifest.files.find((entry) => entry.path === calendarPath)!.path = 'baseline/../baseline/calendar.jsonl'
    writeManifest(replay)
    const result = inputs.replayInputs(root, ['2026-01-13'])
    expect(result.calendar).toEqual([])
    expect(result.historyFor(replay)).toEqual({ historyReturns: [] })
  })

  it('caps readiness at T 09:15 and never borrows bars from a future archive', () => {
    const replay = bundle('2026-01-12', '2026-01-09')
    const next = bundle('2026-01-13', '2026-01-12')
    replay.manifest.readinessAsOf = '2026-01-12T09:29:00+08:00'
    save(replay, [daily('2026-01-08', 4), daily('2026-01-09', 4.4, '2026-01-12T01:16:00Z')])
    save(next, [daily('2026-01-09', 8), daily('2026-01-12', 9, '2026-01-12T01:00:00Z')])
    const result = inputs.replayInputs(root, ['2026-01-12', '2026-01-13'])
    expect(result.calendar).toEqual(['2026-01-12', '2026-01-13'])
    expect(result.historyFor(replay)).toEqual({ historyReturns: [] })
  })

  it('selects only the requested proven calendar window within a sparse archive', () => {
    const replay = bundle('2026-01-12', '2026-01-09')
    save(replay, [])
    const result = inputs.replayInputs(root, ['2026-01-05', '2026-01-12'])
    expect(result.calendar).toEqual([])
    expect(result.calendarFor(['2026-01-12'])).toEqual(['2026-01-12'])
    expect(result.calendarFor(['2026-01-09', '2026-01-12'])).toEqual(['2026-01-09', '2026-01-12'])
  })

  it('can prove an explicit predecessor span without requiring that predecessor’s own baseline', () => {
    const prior = bundle('2026-01-09', '2026-01-08')
    const replay = bundle('2026-01-12', '2026-01-09')
    const covered = calendar(sessions.slice(1))
    save(prior, [], covered)
    save(replay, [], covered)
    const result = inputs.replayInputs(root, ['2026-01-09', '2026-01-12'])
    expect(result.calendarFor(['2026-01-09', '2026-01-12'])).toEqual([])
    expect(result.calendarFor(['2026-01-09', '2026-01-12'], false))
      .toEqual(['2026-01-09', '2026-01-12'])
  })

  it('reuses verified bytes and does not reread changed files for the same collector', () => {
    const replay = bundle('2026-01-13', '2026-01-12')
    save(replay, [daily('2026-01-09', 4), daily('2026-01-12', 4.4)])
    const input = inputs.replayInputs(root, ['2026-01-13'])
    expect(input.historyFor(replay).priorReturn).toBeCloseTo(0.1)
    writeFileSync(join(root, '2026-01-13', dailyPath), '\n')
    expect(input.historyFor(replay).priorReturn).toBeCloseTo(0.1)
    expect(inputs.replayInputs(root, ['2026-01-13']).historyFor(replay).priorReturn).toBeUndefined()
  })
})
