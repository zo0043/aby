import { describe, expect, it } from 'vitest'
import type { SnapshotBundle } from '@aby/contracts'
import { makeFixtureBundle } from './fixture.ts'
import * as pointInTime from './pointInTime.ts'

const calendar = [
  '2026-09-29', '2026-09-30', '2026-10-08', '2026-10-09',
  '2026-10-12', '2026-10-13', '2026-10-14', '2026-10-15',
]

/** Test-only analogue of the real-marked BaoStock wire format, not market evidence. */
function testBundle(replayDate = calendar[1]!, baselineDay = calendar[0]!) {
  const bundle = makeFixtureBundle({ replayDate, baselineDay })
  delete bundle.manifest.fixture
  bundle.manifest.sealed.scoringAllowed = true
  const previous = bundle.baselineBars.at(-1)!
  previous.sourceMark = 'real'
  previous.open = previous.high = previous.low = previous.close = 4
  for (const bar of bundle.sealedBars!) {
    bar.sourceMark = 'real'
    bar.open = bar.high = bar.low = bar.close = 4.4
  }
  return bundle
}

describe('eligibleSealedOutcome', () => {
  it('accepts one complete BaoStock-style regular session and a real prior close', () => {
    const bundle = testBundle()
    // Equal instants expressed with different offsets must not change eligibility.
    const first = bundle.sealedBars![0]!
    first.start = '2026-09-30T01:30:00Z'
    first.end = '2026-09-30T01:35:00Z'
    first.availableAt = '2026-09-30T01:35:00Z'
    const outcome = pointInTime.eligibleSealedOutcome(bundle)
    expect(outcome).toMatchObject({ date: '2026-09-30', priorDate: '2026-09-29', priorClose: 4, close: 4.4 })
    expect(outcome?.bars).toHaveLength(48)
  })

  it.each<[string, (bundle: SnapshotBundle) => void]>([
    ['scoring is not authorized', (b) => { b.manifest.sealed.scoringAllowed = false }],
    ['there is a synthetic fixture marker', (b) => { b.manifest.fixture = { synthetic: true, seed: 3, generator: 'test' } }],
    ['sealed truth is absent', (b) => { delete b.sealedBars }],
    ['a bar is not real', (b) => { b.sealedBars![17]!.sourceMark = 'proxy' }],
    ['an otherwise well-formed bar has the wrong date', (b) => { b.sealedBars![17]!.tradeDate = '2026-09-29' }],
    ['an otherwise well-formed bar has the wrong symbol', (b) => { b.sealedBars![17]!.symbol = '600519' }],
    ['a bar is missing', (b) => { b.sealedBars!.splice(17, 1) }],
    ['a duplicated bar masks a gap', (b) => { b.sealedBars![17] = { ...b.sealedBars![16]! } }],
    ['a bar is off the trading grid', (b) => { b.sealedBars![24]!.start = '2026-09-30T12:55:00+08:00' }],
    ['a bar claims it was available before closing', (b) => { b.sealedBars![0]!.availableAt = '2026-09-30T01:29:00Z' }],
    ['a close is invalid', (b) => { b.sealedBars!.at(-1)!.close = Number.NaN }],
    ['the previous session close is not real', (b) => { b.baselineBars.at(-1)!.sourceMark = 'proxy' }],
    ['the previous close is after the cutoff', (b) => { b.baselineBars.at(-1)!.availableAt = '2026-09-29T07:30:00Z' }],
  ])('rejects the outcome when %s', (_name, mutate) => {
    const bundle = testBundle()
    mutate(bundle)
    expect(pointInTime.eligibleSealedOutcome(bundle)).toBeUndefined()
  })

  it('does not treat a scored counterfactual as a real outcome', () => {
    expect(pointInTime.eligibleSealedOutcome(testBundle(), 'B1')).toBeUndefined()
  })
})

describe('fiveDayOutcomeReturns', () => {
  function outcomes() {
    return calendar.slice(1).map((date, index) => ({ date, bars: testBundle(date, calendar[index]!).sealedBars!, priorClose: 4, close: 4.4 }))
  }

  it('keys the five daily returns by modeled session T, crossing the official holiday gap', () => {
    const returns = pointInTime.fiveDayOutcomeReturns(calendar, outcomes())
    expect([...returns.keys()]).toEqual(['2026-09-30', '2026-10-08', '2026-10-09'])
    expect(returns.get('2026-09-30')).toBeCloseTo(0.61051)
  })

  it('omits every window with a missing session, even when five valid rows remain', () => {
    const source = outcomes().filter((row) => row.date !== '2026-10-08')
    const returns = pointInTime.fiveDayOutcomeReturns(calendar, source)
    expect([...returns.keys()]).toEqual(['2026-10-09'])
  })

  describe('verifiedFiveDayOutcomeReturns', () => {
    const official = ['2026-09-28', ...calendar]
    const calendarFor = (days: readonly string[]) =>
      days.every(date => official.includes(date))
        ? official.slice(official.indexOf(days[0]!), official.indexOf(days.at(-1)!) + 1)
        : []

    function linkedOutcomes() {
      return calendar.slice(1).map((date, index) => {
        const priorDate = calendar[index]!
        return {
          date, priorDate, bars: testBundle(date, priorDate).sealedBars!,
          priorClose: 4 + index / 8, close: 4 + (index + 1) / 8,
        }
      })
    }

    it('accepts five consecutive sessions spanning a holiday with a verified prior date but no sixth outcome', () => {
      const result = pointInTime.verifiedFiveDayOutcomeReturns(linkedOutcomes().slice(0, 5), calendarFor)
      expect([...result]).toEqual([['2026-09-30', 0.15625]])
    })

    it.each([
      [0, '2026-09-28'],
      [2, '2026-09-30'],
    ] as const)('rejects a T−2 anchor on row %i (%s)', (index, priorDate) => {
      const rows = linkedOutcomes().slice(0, 5)
      rows[index] = { ...rows[index]!, priorDate }
      expect(pointInTime.verifiedFiveDayOutcomeReturns(rows, calendarFor).size).toBe(0)
    })

    it('rejects a mismatched prices chain even when dates and prices are individually valid', () => {
      const rows = linkedOutcomes().slice(0, 5)
      rows[2] = { ...rows[2]!, priorClose: rows[2]!.priorClose + 0.001 }
      expect(pointInTime.verifiedFiveDayOutcomeReturns(rows, calendarFor).size).toBe(0)
    })

    it('keeps later verified windows after earlier calendar coverage is missing', () => {
      const rows = linkedOutcomes()
      const known = calendar.slice(2)
      const verifiedCalendar = (dates: readonly string[]) =>
        dates.every(date => known.includes(date))
          ? known.slice(known.indexOf(dates[0]!), known.indexOf(dates.at(-1)!) + 1)
          : []
      const results = pointInTime.verifiedFiveDayOutcomeReturns(rows, verifiedCalendar)
      expect([...results.keys()]).toEqual(['2026-10-09'])
      const withGap = rows.filter(row => row.date !== '2026-10-12')
      expect(pointInTime.verifiedFiveDayOutcomeReturns(withGap, verifiedCalendar).size).toBe(0)
    })
  })

  it('does not guess calendar coverage if no official sessions were supplied', () => {
    expect(pointInTime.fiveDayOutcomeReturns([], outcomes()).size).toBe(0)
  })

  it('does not let duplicate truth overwrite an eligible day', () => {
    const source = outcomes()
    const returns = pointInTime.fiveDayOutcomeReturns(calendar, [...source, source[1]!])
    expect([...returns.keys()]).toEqual(['2026-10-09'])
  })
})
