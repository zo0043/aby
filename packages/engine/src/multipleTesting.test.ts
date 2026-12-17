import { describe, expect, it } from 'vitest'
import { Rng } from './rng.ts'
import {
  DEFAULT_ALPHA,
  MIN_PERIODS_FOR_MULTIPLE_TESTING,
  PERIODS_FOR_80_POWER_M5,
  bootstrapNullStatistics,
  holm,
  realityCheck,
  romanoWolf,
  spaTest,
} from './multipleTesting.ts'

/** B x m matrix of standard-normal null statistics, deterministic. */
function nullMatrix(rows: number, m: number, seed = 777): number[][] {
  const rng = new Rng(seed)
  return Array.from({ length: rows }, () => Array.from({ length: m }, () => rng.normal()))
}

describe('holm step-down', () => {
  it('matches the textbook adjusted values for (0.01, 0.02, 0.03, 0.04)', () => {
    // Holm: max over j <= k of (m - j + 1) * p_(j)
    //   k=1: 4*0.01 = 0.04
    //   k=2: max(0.04, 3*0.02) = 0.06
    //   k=3: max(0.06, 2*0.03) = 0.06
    //   k=4: max(0.06, 1*0.04) = 0.06
    const result = holm([0.01, 0.02, 0.03, 0.04])
    expect(result.method).toBe('holm')
    expect(result.adjusted.map((entry) => entry.adjusted)).toEqual([0.04, 0.06, 0.06, 0.06])
    expect(result.rejectedCount).toBe(1)
    expect(result.adjusted[0]!.rejected).toBe(true)
  })

  it('is monotone and order-preserving for unsorted input', () => {
    const result = holm([0.04, 0.001, 0.3])
    // sorted raw: 0.001 (idx 1), 0.04 (idx 0), 0.3 (idx 2)
    // k=1: 3*0.001 = 0.003 ; k=2: max(0.003, 2*0.04)=0.08 ; k=3: max(0.08, 0.3)=0.3
    expect(result.adjusted[1]!.adjusted).toBeCloseTo(0.003, 6)
    expect(result.adjusted[0]!.adjusted).toBeCloseTo(0.08, 6)
    expect(result.adjusted[2]!.adjusted).toBeCloseTo(0.3, 6)
  })

  it('caps adjusted p at 1 and never lowers a raw p', () => {
    const result = holm([0.9, 0.95, 0.99])
    for (const entry of result.adjusted) {
      expect(entry.adjusted).toBeLessThanOrEqual(1)
      expect(entry.adjusted).toBeGreaterThanOrEqual(entry.raw)
    }
  })

  it('rejects nothing under a null-looking family and reports under-powering', () => {
    const result = holm([0.4, 0.6, 0.8], { periods: 23 })
    expect(result.rejectedCount).toBe(0)
    expect(result.underpowered).toBe(true)
    expect(result.note).toContain('功效')
  })

  it('quotes no bootstrap floor, because Holm is exact and not a Monte-Carlo grid', () => {
    expect(holm([0.1, 0.2]).minimumAchievableP).toBeNull()
  })

  it('handles the empty family', () => {
    const result = holm([])
    expect(result.m).toBe(0)
    expect(result.rejectedCount).toBe(0)
    expect(result.adjusted).toEqual([])
  })
})

describe('romano-wolf step-down max-T', () => {
  it('rejects a family whose observed statistics are far outside the null', () => {
    const bootstrapStatistics = nullMatrix(500, 4)
    const result = romanoWolf({ observed: [8, 9, 7, 8.5], bootstrapStatistics, alpha: 0.05, periods: 200 })
    expect(result.method).toBe('romano-wolf')
    expect(result.rejectedCount).toBe(4)
    expect(result.adjusted.every((entry) => entry.adjusted <= DEFAULT_ALPHA)).toBe(true)
    // The max of 4 standard normals over 500 draws is ~2.5, so 7+ is overwhelming.
    expect(result.minimumAchievableP).toBeCloseTo(1 / 501, 6)
  })

  it('does NOT reject a family drawn from its own null', () => {
    const bootstrapStatistics = nullMatrix(500, 4, 99)
    // Observed statistics are themselves draws from the same null: nothing should survive.
    const observed = nullMatrix(1, 4, 1234)[0]!
    const result = romanoWolf({ observed, bootstrapStatistics, alpha: 0.05, periods: 200 })
    expect(result.rejectedCount).toBe(0)
  })

  it('is more conservative than the raw marginal p-values (the point of the correction)', () => {
    // Build a family where each marginal is moderately significant, so multiplicity matters.
    const bootstrapStatistics = nullMatrix(400, 6, 5)
    const observed = [2.2, 2.1, 2.0, 1.9, 1.8, 2.05]
    const result = romanoWolf({ observed, bootstrapStatistics, alpha: 0.05, periods: 300 })
    const rawSignificant = result.adjusted.filter((entry) => entry.raw <= 0.05).length
    // Whatever the exact counts, the correction can only reduce rejections, never add them.
    expect(result.rejectedCount).toBeLessThanOrEqual(rawSignificant)
  })

  it('holds the step-down monotonicity: adjusted p is non-decreasing along the ordering', () => {
    const result = romanoWolf({ observed: [3, 1, 2], bootstrapStatistics: nullMatrix(300, 3, 31), alpha: 0.05, periods: 120 })
    // Ordering is by observed statistic ascending: idx1 (1), idx2 (2), idx0 (3).
    const inOrder = [result.adjusted[1]!.adjusted, result.adjusted[2]!.adjusted, result.adjusted[0]!.adjusted]
    for (let index = 1; index < inOrder.length; index += 1) {
      expect(inOrder[index]!).toBeGreaterThanOrEqual(inOrder[index - 1]!)
    }
  })

  it('returns a degenerate but safe result for empty input', () => {
    const result = romanoWolf({ observed: [], bootstrapStatistics: [] })
    expect(result.m).toBe(0)
    expect(result.rejectedCount).toBe(0)
    expect(result.underpowered).toBe(true)
  })

  it('is deterministic (no Math.random)', () => {
    const original = Math.random
    Math.random = () => {
      throw new Error('Math.random must not be used')
    }
    try {
      romanoWolf({ observed: [2, 3, 1], bootstrapStatistics: nullMatrix(100, 3), periods: 100 })
      spaTest(
        Array.from({ length: 60 }, (_, t) => [Math.sin(t / 3), Math.cos(t / 5), 0.01]),
        { replicates: 100, seed: 1, blockMean: 4 },
      )
    } finally {
      Math.random = original
    }
  })
})

describe('SPA (Hansen, consistent recentering)', () => {
  /** Deterministic pseudo-random standard normals with a seeded generator. */
  function noise(n: number, seed: number): number[] {
    const rng = new Rng(seed)
    return Array.from({ length: n }, () => rng.normal())
  }

  it('detects a genuinely dominant candidate', () => {
    const n = 200
    const base = noise(n, 11)
    const differentials = base.map((value, t) => [
      value * 0.1 + 0.6, // clear winner
      noise(n, 12)[t]! * 0.1,
      noise(n, 13)[t]! * 0.1 - 0.3, // clear loser
    ])
    const result = spaTest(differentials, { replicates: 500, seed: 5, blockMean: 4, alpha: 0.05 })
    expect(result.beatsBenchmark).toBe(true)
    expect(result.pValue).toBeLessThanOrEqual(0.05)
    expect(result.underpowered).toBe(false)
    expect(result.method).toBe('hansen-spa-consistent')
  })

  it('does not reject when every candidate is centred at the benchmark', () => {
    const n = 200
    const differentials = Array.from({ length: n }, (_, t) => [noise(n, 21)[t]!, noise(n, 22)[t]!, noise(n, 23)[t]!])
    const result = spaTest(differentials, { replicates: 500, seed: 5, blockMean: 4, alpha: 0.05 })
    expect(result.beatsBenchmark).toBe(false)
    expect(result.pValue).toBeGreaterThan(0.05)
  })

  it('recenters duds out instead of letting them inflate the null', () => {
    const n = 150
    const winner = noise(n, 31).map((value) => value * 0.05 + 0.5)
    const dud = noise(n, 32).map((value) => value * 0.3 - 3)
    const differentials = Array.from({ length: n }, (_, t) => [winner[t]!, dud[t]!])
    const consistent = spaTest(differentials, { replicates: 400, seed: 7, blockMean: 3, alpha: 0.05 })
    const conservative = realityCheck(differentials, { replicates: 400, seed: 7, blockMean: 3, alpha: 0.05 })
    // The consistent version drops the hopeless candidate; the reality check keeps it.
    expect(consistent.excluded).toContain(1)
    expect(conservative.excluded).not.toContain(1)
    // Dropping a dud can only help or match: its null max is pinched at its own mean.
    expect(consistent.pValue).toBeLessThanOrEqual(conservative.pValue + 1e-9)
    expect(conservative.method).toBe('white-reality-check')
  })

  it('flags under-powering at n = 23 regardless of effect size', () => {
    const n = 23
    const huge = Array.from({ length: n }, (_, t) => [10, noise(n, 41)[t]!])
    const result = spaTest(huge, { replicates: 400, seed: 7, blockMean: 2, alpha: 0.05 })
    expect(result.periods).toBe(23)
    expect(result.underpowered).toBe(true)
    // The flag does not silently rewrite the p-value; it changes how it must be read.
    expect(result.note.length).toBeGreaterThan(0)
  })

  it('reports the bootstrap grid floor when nothing exceeds the observed statistic', () => {
    const n = 40
    const differentials = Array.from({ length: n }, (_, t) => [100, 100])
    const result = spaTest(differentials, { replicates: 200, seed: 7, blockMean: 2 })
    expect(result.pValue).toBeCloseTo(1 / 201, 6)
    expect(result.minimumAchievableP).toBeCloseTo(1 / 201, 6)
    expect(result.note).toContain('下限')
  })

  it('returns a safe non-verdict for empty input', () => {
    const result = spaTest([])
    expect(result.pValue).toBe(1)
    expect(result.beatsBenchmark).toBe(false)
    expect(result.underpowered).toBe(true)
  })
})

describe('power constants are derived, not asserted', () => {
  /** Exact one-sided binomial tail, recomputed here so the constants cannot silently drift. */
  function tail(hits: number, n: number, p: number): number {
    const choose = (a: number, b: number): number => {
      let result = 1
      for (let index = 1; index <= b; index += 1) result = (result * (a - b + index)) / index
      return result
    }
    let total = 0
    for (let k = hits; k <= n; k += 1) total += choose(n, k) * p ** k * (1 - p) ** (n - k)
    return total
  }
  function critical(n: number, p0: number, alpha: number): number | null {
    for (let k = 0; k <= n; k += 1) if (tail(k, n, p0) <= alpha) return k
    return null
  }

  it('PERIODS_FOR_80_POWER_M5 = 64 is the smallest n with 80% power under Bonferroni m=5', () => {
    const alpha = 0.05 / 5
    for (let n = 30; n < PERIODS_FOR_80_POWER_M5; n += 1) {
      const k = critical(n, 0.5, alpha)
      if (k === null) continue
      expect(tail(k, n, 0.7)).toBeLessThan(0.8)
    }
    const atSixtyFour = critical(PERIODS_FOR_80_POWER_M5, 0.5, alpha)!
    expect(tail(atSixtyFour, PERIODS_FOR_80_POWER_M5, 0.7)).toBeGreaterThanOrEqual(0.8)
    expect(atSixtyFour).toBe(42)
  })

  it('MIN_PERIODS_FOR_MULTIPLE_TESTING = 45 is genuinely below the 80%-power point', () => {
    // At 45 the power is ~0.635, which is why the floor is "cannot certify" and not
    // "adequately powered" — the two constants must not be conflated.
    const k = critical(MIN_PERIODS_FOR_MULTIPLE_TESTING, 0.5, 0.01)!
    expect(tail(k, MIN_PERIODS_FOR_MULTIPLE_TESTING, 0.7)).toBeLessThan(0.8)
    expect(MIN_PERIODS_FOR_MULTIPLE_TESTING).toBeLessThan(PERIODS_FOR_80_POWER_M5)
  })
})

describe('bootstrapNullStatistics', () => {
  it('centres each column on zero so the draws are from the null', () => {
    const column = Array.from({ length: 50 }, (_, t) => 5 + Math.sin(t))
    const rows = bootstrapNullStatistics([column], { blockMean: 3, replicates: 300, seed: 9 })
    expect(rows).toHaveLength(300)
    const means = rows.map((row) => row[0]!)
    const centre = means.reduce((sum, value) => sum + value, 0) / means.length
    // Centred at 0, not at 5.
    expect(Math.abs(centre)).toBeLessThan(0.5)
  })

  it('returns an empty matrix for empty input', () => {
    expect(bootstrapNullStatistics([], { blockMean: 1, replicates: 10, seed: 1 })).toEqual([])
  })
})
