import { describe, expect, it } from 'vitest'
import {
  LEAKAGE_FLAT_BAND,
  MIN_LEAKAGE_DAYS,
  MIN_VERDICT_DAYS,
  binomialTwoSided,
  binomialUpperTail,
  leakageCaseFromBars,
  leakageRealizedReturn,
  leakageTruth,
  minimumDetectableHits,
  summarizeLeakage,
  wilsonInterval,
} from './leakage.ts'
import type { LeakageCase, LeakageTruth } from './leakage.ts'

/** Stable pseudo trading days; only their count matters to the statistic. */
function dayLabels(n: number): string[] {
  return Array.from({ length: n }, (_, index) => `2026-${String(1 + Math.floor(index / 28)).padStart(2, '0')}-${String((index % 28) + 1).padStart(2, '0')}`)
}

/** `hits` of `n` scored days answered correctly, all truth days 'up'. */
function casesWith(n: number, hits: number, truth: LeakageTruth = 'up'): LeakageCase[] {
  return dayLabels(n).map((date, index) => ({
    date,
    truth,
    guess: (index < hits ? 'up' : 'down') as 'up' | 'down',
  }))
}

describe('leakage probe', () => {
  it('flags significant above-chance hits only after 20 days', () => {
    const cases = Array.from({ length: 20 }, (_, index) => ({
      date: `2026-02-${String(index + 1).padStart(2, '0')}`,
      truth: 'up' as const,
      guess: 'up' as const,
    }))
    const result = summarizeLeakage(cases)
    expect(result.days).toBe(20)
    expect(result.hitRate).toBe(1)
    expect(result.conclusion).toBe('leakage-risk')
    expect(result.pValue).toBeLessThan(0.05)
  })

  it('does not flag chance-level performance, and only calls it low-risk at the verdict floor', () => {
    const cases = Array.from({ length: 20 }, (_, index) => ({
      date: `2026-02-${String(index + 1).padStart(2, '0')}`,
      truth: (index % 2 === 0 ? 'up' : 'down') as 'up' | 'down',
      guess: (index % 2 === 0 ? 'up' : 'down') as 'up' | 'down',
    }))
    const result = summarizeLeakage(cases)
    expect(result.hitRate).toBe(1)
    expect(result.conclusion).toBe('leakage-risk')
    // T0.1: a coin-flip record at n=20 is NOT a clean bill of health — the design
    // cannot support the non-alarm claim at that sample size.
    const half = summarizeLeakage(cases.map((item, index) => ({ ...item, guess: index < 10 ? item.truth : (item.truth === 'up' ? 'down' : 'up') })))
    expect(half.hitRate).toBe(0.5)
    expect(half.conclusion).toBe('insufficient-evidence')
    expect(half.conclusion).not.toBe('low-risk')
    // The same coin-flip at the verdict floor IS allowed to be low-risk, which is
    // what keeps `low-risk` reachable rather than removing it outright.
    const longRun = summarizeLeakage(Array.from({ length: MIN_VERDICT_DAYS }, (_, index) => ({
      date: dayLabels(MIN_VERDICT_DAYS)[index]!,
      truth: (index % 2 === 0 ? 'up' : 'down') as 'up' | 'down',
      guess: (index < Math.floor(MIN_VERDICT_DAYS / 2) ? (index % 2 === 0 ? 'up' : 'down') : (index % 2 === 0 ? 'down' : 'up')) as 'up' | 'down',
    })))
    expect(longRun.days).toBe(MIN_VERDICT_DAYS)
    expect(longRun.conclusion).toBe('low-risk')
  })

  it('returns insufficient evidence below 20 days even for a perfect record', () => {
    const cases = Array.from({ length: 5 }, (_, index) => ({
      date: `2026-02-0${index + 1}`,
      truth: 'up' as const,
      guess: 'up' as const,
    }))
    expect(summarizeLeakage(cases).conclusion).toBe('insufficient-evidence')
    // 19/19 is p=3.8e-6 yet still below the absolute floor: the gate is the
    // sample size, not the p-value.
    const nineteen = summarizeLeakage(casesWith(19, 19))
    expect(nineteen.pValue).toBeLessThan(0.05)
    expect(nineteen.conclusion).toBe('insufficient-evidence')
    expect(summarizeLeakage(casesWith(MIN_LEAKAGE_DAYS, MIN_LEAKAGE_DAYS)).conclusion).toBe('leakage-risk')
  })

  it('computes Wilson CI and binomial tails', () => {
    const ci = wilsonInterval(20, 20)
    expect(ci[0]).toBeGreaterThan(0.8)
    expect(ci[1]).toBeLessThanOrEqual(1)
    expect(binomialTwoSided(20, 20)).toBeLessThan(1e-5)
    expect(binomialTwoSided(10, 20)).toBe(1)
  })

  it('pins the n=20 design floor: 15/20 is the first alarm, 14/20 is not', () => {
    const below = summarizeLeakage(casesWith(20, 14))
    expect(below.hits).toBe(14)
    expect(below.hitRate).toBe(0.7)
    expect(below.minimumDetectableHits).toBe(15)
    expect(below.minimumDetectableHitRate).toBe(0.75)
    expect(below.conclusion).toBe('insufficient-evidence')

    const atFloor = summarizeLeakage(casesWith(20, 15))
    expect(atFloor.minimumDetectableHits).toBe(15)
    expect(atFloor.pValue).toBeLessThan(0.05)
    expect(atFloor.conclusion).toBe('leakage-risk')
  })

  it('reports the design floor (MDE) per sample size instead of implying power it lacks', () => {
    expect(minimumDetectableHits(20)).toBe(15)
    expect(minimumDetectableHits(10)).toBe(9)
    // At n=5 only a perfect 5/5 record clears 5% one-sided (p = 1/32 = 0.031).
    expect(minimumDetectableHits(5)).toBe(5)
    // At n=4 even 4/4 cannot clear it (p = 1/16 = 0.0625), so the floor is
    // unreachable and must not be presented as "100% would do".
    expect(minimumDetectableHits(4)).toBeUndefined()
    expect(minimumDetectableHits(0)).toBeUndefined()
    expect(summarizeLeakage(casesWith(4, 4)).minimumDetectableHitRate).toBe(1)
    expect(summarizeLeakage(casesWith(4, 4)).minimumDetectableHits).toBeUndefined()

    const at20 = summarizeLeakage(casesWith(20, 20))
    expect(at20.minimumDetectableHitRate).toBe(0.75)
    expect(at20.minimumDaysForVerdict).toBe(MIN_VERDICT_DAYS)
    // The floor is a rate in [0.5, 1] and shrinks as n grows — the design gets
    // better with data, which is the whole point of reporting it.
    const floor45 = summarizeLeakage(casesWith(MIN_VERDICT_DAYS, 30)).minimumDetectableHitRate!
    expect(floor45).toBeLessThan(at20.minimumDetectableHitRate!)
    expect(floor45).toBeGreaterThan(0.5)
  })

  it('uses the one-sided statistic for the verdict and reports the two-sided view alongside', () => {
    const atFloor = summarizeLeakage(casesWith(20, 15))
    expect(binomialUpperTail(15, 20)).toBeLessThan(0.05)
    expect(atFloor.pValue).toBeLessThan(0.05)
    expect(atFloor.pValueTwoSided).toBeGreaterThan(atFloor.pValue)
    expect(atFloor.pValueTwoSided).toBeLessThan(0.05)
    expect(binomialUpperTail(0, 20)).toBe(1)
    expect(binomialUpperTail(20, 20)).toBeLessThan(1e-5)
  })

  it('excludes flat truth days from the scored set instead of counting them as misses', () => {
    // 15 hits on 20 up/down days is exactly the n=20 floor; the 10 flat days carry
    // no directional truth at all.
    const scored = casesWith(20, 15)
    const withFlats: LeakageCase[] = [
      ...scored,
      ...dayLabels(10).map((date, index) => ({ date: `2026-03-${String(index + 1).padStart(2, '0')}`, truth: 'flat' as const, guess: 'up' as const })),
    ]
    const result = summarizeLeakage(withFlats)
    expect(result.days).toBe(20)
    expect(result.hits).toBe(15)
    expect(result.hitRate).toBe(0.75)
    expect(result.excludedFlatDays).toBe(10)
    expect(result.observedDays).toBe(30)
    expect(result.details.some((item) => (item.truth as string) === 'flat')).toBe(false)
    expect(result.conclusion).toBe('leakage-risk')

    // Differential proof: counting the flat days as misses turns the same 15
    // correct answers into 15/30 = 50% and would lose the alarm — which is exactly
    // the silent penalty the flat exclusion removes.
    const countedAsMisses = summarizeLeakage(withFlats.map((item) => (item.truth === 'flat' ? { ...item, truth: 'down' as const } : item)))
    expect(countedAsMisses.days).toBe(30)
    expect(countedAsMisses.hitRate).toBe(0.5)
    expect(countedAsMisses.conclusion).not.toBe('leakage-risk')
    expect(countedAsMisses.conclusion).toBe('insufficient-evidence')
  })

  it('never returns low-risk below the 45-day verdict floor, for any observed rate', () => {
    for (let n = 0; n <= MIN_VERDICT_DAYS - 1; n += 1) {
      const floor = minimumDetectableHits(n)
      // Best non-significant record (one hit short of the floor) and the worst record.
      const candidates = floor === undefined ? [n] : [0, Math.max(0, floor - 1), n]
      for (const hits of new Set(candidates)) {
        const result = summarizeLeakage(casesWith(n, hits))
        expect(result.conclusion, `n=${n} hits=${hits}`).not.toBe('low-risk')
        expect(result.minimumDaysForVerdict).toBe(MIN_VERDICT_DAYS)
      }
    }
    // At the floor the non-alarm verdict becomes available, one hit below the floor.
    const floor45 = minimumDetectableHits(MIN_VERDICT_DAYS)!
    const quiet = summarizeLeakage(casesWith(MIN_VERDICT_DAYS, floor45 - 1))
    expect(quiet.hits).toBe(floor45 - 1)
    expect(quiet.conclusion).toBe('low-risk')
    const alarm = summarizeLeakage(casesWith(MIN_VERDICT_DAYS, floor45))
    expect(alarm.conclusion).toBe('leakage-risk')
  })

  it('classifies truth with the engine ruler (close/priorClose - 1 against the flat band)', () => {
    expect(LEAKAGE_FLAT_BAND).toBe(0.002)
    expect(leakageTruth(0.0021)).toBe('up')
    expect(leakageTruth(0.002)).toBe('flat')
    expect(leakageTruth(0)).toBe('flat')
    expect(leakageTruth(-0.002)).toBe('flat')
    expect(leakageTruth(-0.0021)).toBe('down')
    expect(leakageTruth(Number.NaN)).toBeUndefined()

    // The exact case that used to be mis-scored: a session that closes above the
    // previous close but inside the flat band is NOT an 'up' day.
    const bars = [{ close: 100.1 }, { close: 100.15 }]
    expect(leakageRealizedReturn(bars, 100)).toBeCloseTo(0.0015, 10)
    expect(leakageCaseFromBars({ date: '2026-04-01', sealedBars: bars, priorClose: 100, guess: 'up' })).toEqual({
      date: '2026-04-01',
      truth: 'flat',
      guess: 'up',
    })
    expect(leakageCaseFromBars({ date: '2026-04-02', sealedBars: [{ close: 99 }], priorClose: 100, guess: 'down' })).toEqual({
      date: '2026-04-02',
      truth: 'down',
      guess: 'down',
    })
    // No observable outcome => no case, rather than an invented class.
    expect(leakageCaseFromBars({ date: '2026-04-03', sealedBars: [], priorClose: 100, guess: 'up' })).toBeUndefined()
    expect(leakageCaseFromBars({ date: '2026-04-03', sealedBars: [{ close: 101 }], priorClose: 0, guess: 'up' })).toBeUndefined()
  })
})