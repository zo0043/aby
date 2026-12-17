import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Rng, deriveSeed } from './rng.ts'
import {
  autocorrelation,
  blockBootstrapCI,
  effectiveSampleSize,
  meanStatistic,
  movingBlockBootstrap,
  movingBlockBootstrapIndices,
  pairedBlockBootstrapDiff,
  quantileSorted,
  stationaryBootstrap,
  stationaryBootstrapIndices,
  suggestBlockMean,
} from './blockBootstrap.ts'

/** Repo-relative snapshot root; the directory is gitignored so the real-data block self-skips. */
const REAL_SNAPSHOT_ROOT = join(import.meta.dirname, '../../../data/snapshots')

/** Deterministic AR(1) series with autocorrelation close to `rho`. */
function ar1(n: number, rho: number, seed = 12345): number[] {
  const rng = new Rng(seed)
  const out: number[] = []
  let value = 0
  for (let index = 0; index < n; index += 1) {
    value = rho * value + rng.normal()
    out.push(value)
  }
  return out
}

function width(interval: { lower: number; upper: number }): number {
  return interval.upper - interval.lower
}

describe('autocorrelation', () => {
  it('is ~1 for a constant-slope series and ~0 for an alternating one', () => {
    const trending = Array.from({ length: 50 }, (_, index) => index)
    expect(autocorrelation(trending, 1)).toBeGreaterThan(0.9)
    const alternating = Array.from({ length: 50 }, (_, index) => (index % 2 === 0 ? 1 : -1))
    expect(autocorrelation(alternating, 1)).toBeLessThan(-0.9)
  })

  it('recovers the AR(1) coefficient on a long synthetic series', () => {
    expect(autocorrelation(ar1(4000, 0.7), 1)).toBeGreaterThan(0.6)
    expect(autocorrelation(ar1(4000, 0.7), 1)).toBeLessThan(0.8)
  })

  it('returns 0 rather than NaN when the series is too short', () => {
    expect(autocorrelation([1], 1)).toBe(0)
    expect(autocorrelation([], 1)).toBe(0)
    expect(autocorrelation([1, 2], 1)).toBe(0)
  })
})

describe('bootstrap determinism', () => {
  const series = ar1(60, 0.5)

  it('reproduces identical draws for the same seed and differs for another seed', () => {
    const a = stationaryBootstrapIndices(60, { blockMean: 5, n: 8, seed: 99 })
    const b = stationaryBootstrapIndices(60, { blockMean: 5, n: 8, seed: 99 })
    const c = stationaryBootstrapIndices(60, { blockMean: 5, n: 8, seed: 100 })
    expect(a).toEqual(b)
    expect(a).not.toEqual(c)
  })

  it('gives a byte-identical CI for the same seed', () => {
    const options = { blockMean: 6, n: 500, seed: 7, level: 0.9 }
    const first = blockBootstrapCI(series, meanStatistic, options)
    const second = blockBootstrapCI(series, meanStatistic, options)
    expect(first.lower).toBe(second.lower)
    expect(first.upper).toBe(second.upper)
    expect(first.samples).toEqual(second.samples)
  })

  it('uses the seeded Rng rather than Math.random', () => {
    const original = Math.random
    let called = 0
    Math.random = () => {
      called += 1
      return original()
    }
    try {
      blockBootstrapCI(series, meanStatistic, { blockMean: 4, n: 200, seed: 3 })
      pairedBlockBootstrapDiff(series, series, { blockMean: 4, n: 200, seed: 3 })
      effectiveSampleSize(series, { blockMean: 4, n: 200, seed: 3 })
    } finally {
      Math.random = original
    }
    expect(called).toBe(0)
  })
})

describe('stationary bootstrap degenerates to the iid bootstrap at blockMean = 1', () => {
  it('draws every position independently (no runs longer than 1 by construction of p = 1)', () => {
    const indices = stationaryBootstrapIndices(40, { blockMean: 1, n: 50, seed: 5 })
    // p = 1 means a fresh uniform start at every position, so consecutive duplicates are
    // possible but there is no run-length structure to exploit.
    const draw = indices[0]!
    expect(draw).toHaveLength(40)
    expect(draw.every((index) => index >= 0 && index < 40)).toBe(true)
  })

  it('produces a variance ratio of exactly 1 against itself (the null check)', () => {
    const series = ar1(80, 0.6)
    const result = effectiveSampleSize(series, { blockMean: 1, n: 3000, seed: 11 })
    expect(result.inflation).toBe(1)
    expect(result.nEff).toBe(result.n)
    expect(result.clampsAtNominal).toBe(false)
  })
})

describe('block bootstrap CI is wider than the iid CI on autocorrelated data', () => {
  // THE KEY REGRESSION PROOF. An iid bootstrap assumes every observation is new information;
  // on a serially correlated series that understates the sampling variance of the mean. The
  // block bootstrap keeps runs of adjacent observations together, so it sees the redundancy.
  it('is materially wider for AR(1) at rho = 0.8 (n = 200)', () => {
    const series = ar1(200, 0.8, 4242)
    expect(autocorrelation(series, 1)).toBeGreaterThan(0.7)

    const iid = blockBootstrapCI(series, meanStatistic, { blockMean: 1, n: 2000, seed: 21 })
    const blockMean = suggestBlockMean(series)
    expect(blockMean).toBeGreaterThan(5)
    const block = blockBootstrapCI(series, meanStatistic, { blockMean, n: 2000, seed: 21 })

    expect(width(block)).toBeGreaterThan(width(iid))
    // Not a marginal widening: rho = 0.8 carries roughly (1+rho)/(1-rho) = 9x the variance,
    // so the interval should be at least ~2x wider, not 1.05x.
    expect(width(block)).toBeGreaterThan(2 * width(iid))
  })

  it('is wider at every rho above zero (monotone in dependence)', () => {
    for (const rho of [0.2, 0.4, 0.6]) {
      const series = ar1(150, rho, 777)
      const iid = blockBootstrapCI(series, meanStatistic, { blockMean: 1, n: 800, seed: 5 })
      const block = blockBootstrapCI(series, meanStatistic, { blockMean: suggestBlockMean(series), n: 800, seed: 5 })
      expect(width(block)).toBeGreaterThan(width(iid))
    }
  })

  it('does not manufacture width on an independent series', () => {
    const rng = new Rng(deriveSeed(1, 'iid'))
    const series = Array.from({ length: 200 }, () => rng.normal())
    const iid = blockBootstrapCI(series, meanStatistic, { blockMean: 1, n: 2000, seed: 8 })
    const block = blockBootstrapCI(series, meanStatistic, { blockMean: suggestBlockMean(series), n: 2000, seed: 8 })
    // Weak dependence at most: the widening must be small, never a doubling.
    expect(width(block)).toBeLessThan(1.6 * width(iid))
  })

  it('brackets the observed statistic', () => {
    const series = ar1(120, 0.5, 31)
    const interval = blockBootstrapCI(series, meanStatistic, { blockMean: 5, n: 1000, seed: 2 })
    expect(interval.lower).toBeLessThanOrEqual(interval.statistic)
    expect(interval.upper).toBeGreaterThanOrEqual(interval.statistic)
  })

  it('works with the moving-block variant too', () => {
    const series = ar1(120, 0.7, 31)
    const iid = blockBootstrapCI(series, meanStatistic, { blockMean: 1, n: 1000, seed: 2 })
    const moving = blockBootstrapCI(series, meanStatistic, { blockMean: 10, n: 1000, seed: 2, method: 'moving' })
    expect(width(moving)).toBeGreaterThan(width(iid))
    expect(movingBlockBootstrapIndices(20, { blockMean: 5, n: 3, seed: 1 })[0]).toHaveLength(20)
    expect(movingBlockBootstrap(series, { blockMean: 10, n: 4, seed: 1 })).toHaveLength(4)
  })
})

describe('paired block bootstrap', () => {
  it('gives a zero-width interval containing 0 when the two arms are identical', () => {
    const series = ar1(80, 0.6, 5)
    const result = pairedBlockBootstrapDiff(series, [...series], { blockMean: 4, n: 500, seed: 1 })
    expect(result.mean).toBe(0)
    expect(result.lower).toBe(0)
    expect(result.upper).toBe(0)
    expect(result.n).toBe(80)
  })

  it('detects a real paired improvement and keeps the pairing', () => {
    const incumbent = ar1(200, 0.5, 9)
    // Candidate is uniformly better by 1.0 — a paired test must see that through the noise.
    const candidate = incumbent.map((value) => value - 1)
    const result = pairedBlockBootstrapDiff(incumbent, candidate, { blockMean: 8, n: 2000, seed: 3 })
    expect(result.mean).toBeCloseTo(1, 6)
    expect(result.lower).toBeGreaterThan(0)
  })

  it('is narrower than a difference of independently resampled means (pairing pays)', () => {
    const incumbent = ar1(200, 0.5, 9)
    const candidate = incumbent.map((value, index) => value - 1 + 0.3 * (index % 3 === 0 ? 1 : -1))
    const paired = pairedBlockBootstrapDiff(incumbent, candidate, { blockMean: 8, n: 2000, seed: 3 })
    // Determine the unpaired comparator honestly: resample each arm with its OWN index draw,
    // so the arms are treated as independent samples. Reusing one draw would just rebuild the
    // paired statistic (the pairing is the shared index draw).
    const drawsA = stationaryBootstrapIndices(200, { blockMean: 8, n: 2000, seed: 3 })
    const drawsB = stationaryBootstrapIndices(200, { blockMean: 8, n: 2000, seed: 404 })
    const unpairedWidth = (() => {
      const diffMeans = drawsA.map((indices, replicate) => {
        const indicesB = drawsB[replicate]!
        let sumA = 0
        let sumB = 0
        for (const index of indices) sumA += incumbent[index]!
        for (const index of indicesB) sumB += candidate[index]!
        return sumA / indices.length - sumB / indicesB.length
      }).sort((a, b) => a - b)
      return quantileSorted(diffMeans, 0.975) - quantileSorted(diffMeans, 0.025)
    })()
    // The two arms are almost perfectly correlated (candidate = incumbent - 1 + small noise),
    // so the paired interval must be dramatically tighter, not merely narrower.
    expect(width(paired)).toBeLessThan(0.6 * unpairedWidth)
  })

  it('handles mismatched arm lengths by truncating to the shorter arm', () => {
    const result = pairedBlockBootstrapDiff([1, 2, 3, 4], [1, 2], { blockMean: 2, n: 50, seed: 1 })
    expect(result.n).toBe(2)
  })

  it('returns NaN rather than a fabricated interval for empty input', () => {
    const result = pairedBlockBootstrapDiff([], [], { blockMean: 1, n: 10, seed: 1 })
    expect(Number.isNaN(result.mean)).toBe(true)
    expect(result.replicates).toBe(0)
  })
})

describe('effective sample size', () => {
  it('never exceeds the nominal n — the anti-optimism guard', () => {
    // Negatively autocorrelated data genuinely carries more information than n iid points,
    // and the raw measurement says so, but the verdict must not spend that.
    const alternating = Array.from({ length: 40 }, (_, index) => (index % 2 === 0 ? 1 : -1))
    const result = effectiveSampleSize(alternating, { blockMean: 2, n: 2000, seed: 4 })
    expect(result.rawInflation).toBeLessThan(1)
    expect(result.clampsAtNominal).toBe(true)
    expect(result.nEff).toBe(result.n)
    expect(result.inflation).toBe(1)
  })

  it('shrinks nEff on strongly positively autocorrelated data', () => {
    const series = ar1(200, 0.8, 51)
    const result = effectiveSampleSize(series, { blockMean: 20, n: 2000, seed: 4 })
    expect(result.inflation).toBeGreaterThan(3)
    expect(result.nEff).toBeLessThan(result.n / 3)
  })

  it('reports the ACF it used, up to the requested lag', () => {
    const result = effectiveSampleSize(ar1(60, 0.5), { blockMean: 4, n: 200, seed: 4, maxLag: 3 })
    expect(result.acf).toHaveLength(3)
    expect(result.acf[0]).toBeGreaterThan(result.acf[2]!)
  })

  it('is a no-op on a sample too short to estimate anything', () => {
    const result = effectiveSampleSize([1, 2], { blockMean: 5, n: 100, seed: 4 })
    expect(result.nEff).toBe(2)
    expect(result.inflation).toBe(1)
  })
})

describe('block length rule', () => {
  it('grows with the autocorrelation and stays within [1, n/3]', () => {
    const weak = suggestBlockMean(ar1(300, 0.1, 2))
    const strong = suggestBlockMean(ar1(300, 0.9, 2))
    expect(strong).toBeGreaterThan(weak)
    for (const rho of [0, 0.2, 0.5, 0.9, 0.99]) {
      const b = suggestBlockMean(ar1(300, rho, 2))
      expect(b).toBeGreaterThanOrEqual(1)
      expect(b).toBeLessThanOrEqual(100)
    }
  })

  it('falls back to n^(1/3) rather than 1 when rho is non-positive', () => {
    // A zero point estimate at small n is not proof of independence, so unit blocks would be
    // the wrong default.
    expect(suggestBlockMean([1, 2, 3, 4, 5, 6, 7, 8])).toBeGreaterThan(1)
  })

  it('clamps to 1 for degenerate input', () => {
    expect(suggestBlockMean([])).toBe(1)
    expect(suggestBlockMean([1])).toBe(1)
  })
})

describe('quantileSorted', () => {
  it('interpolates linearly and clamps the probability', () => {
    expect(quantileSorted([1, 2, 3, 4], 0.5)).toBe(2.5)
    expect(quantileSorted([1, 2, 3, 4], 0)).toBe(1)
    expect(quantileSorted([1, 2, 3, 4], 1)).toBe(4)
    expect(quantileSorted([7], 0.3)).toBe(7)
    expect(Number.isNaN(quantileSorted([], 0.5))).toBe(true)
  })
})

/**
 * Real-data regression proof.
 *
 * Skipped automatically when `data/snapshots` is absent (the directory is gitignored and
 * regenerated locally), so the suite stays green on a fresh clone. When the data IS present,
 * this pins the finding the block bootstrap was built for: the per-tick loss series carries far
 * less independent information than its 48-tick length suggests, and an iid interval materially
 * understates it.
 *
 * It deliberately does NOT assert that the daily series widens — measured, it does not, and a
 * test asserting otherwise would be forcing the data to agree with a prior.
 */
describe.skipIf(!existsSync(REAL_SNAPSHOT_ROOT))('real 23+ day snapshots: per-tick dependence', () => {
  function sessions(): Array<{ date: string; loss: number[]; dailyReturn: number }> {
    return readdirSync(REAL_SNAPSHOT_ROOT)
      .filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))
      .sort()
      .map((date) => {
        const readBars = (file: string): Array<{ close: number }> =>
          readFileSync(join(REAL_SNAPSHOT_ROOT, date, file), 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { close: number })
        const baseline = readBars('baseline/bars_5m.jsonl')
        const sealed = readBars('sealed/outcome_bars_5m.jsonl')
        const priorClose = baseline[baseline.length - 1]!.close
        return {
          date,
          loss: sealed.map((bar) => Math.abs(bar.close / priorClose - 1)),
          dailyReturn: sealed[sealed.length - 1]!.close / priorClose - 1,
        }
      })
  }

  it('per-tick loss is strongly positively autocorrelated on every session', () => {
    const all = sessions()
    expect(all.length).toBeGreaterThanOrEqual(20)
    const acfs = all.map((session) => autocorrelation(session.loss, 1))
    for (const acf of acfs) expect(acf).toBeGreaterThan(0.3)
    const mean = acfs.reduce((sum, value) => sum + value, 0) / acfs.length
    expect(mean).toBeGreaterThan(0.7)
  })

  it('the block interval on per-tick mean loss is materially wider than the iid interval', () => {
    const ratios = sessions().map((session) => {
      const blockMean = suggestBlockMean(session.loss)
      const iid = blockBootstrapCI(session.loss, meanStatistic, { blockMean: 1, n: 800, seed: 11 })
      const block = blockBootstrapCI(session.loss, meanStatistic, { blockMean, n: 800, seed: 11 })
      return width(block) / width(iid)
    })
    const median = [...ratios].sort((a, b) => a - b)[Math.floor(ratios.length / 2)]!
    // Measured ~2.1x. Assert a conservative floor so the test is not brittle to a new day.
    expect(median).toBeGreaterThan(1.5)
  })

  it('effective sample per 48-tick session is well below 48', () => {
    const neffs = sessions().map((session) => {
      const blockMean = suggestBlockMean(session.loss)
      return effectiveSampleSize(session.loss, { blockMean, n: 800, seed: 11 }).nEff
    })
    const median = [...neffs].sort((a, b) => a - b)[Math.floor(neffs.length / 2)]!
    expect(median).toBeLessThan(24)
    expect(median).toBeGreaterThan(2)
  })

  it('does NOT widen at the daily scale, and the code reports that honestly', () => {
    // The daily |return| series is mildly negatively autocorrelated on this data, so the
    // block correction narrows it. The unit is right precisely because the dependence lives
    // inside the session — asserting a widening here would be fitting the story to a wish.
    const daily = sessions().map((session) => Math.abs(session.dailyReturn))
    const blockMean = suggestBlockMean(daily)
    const iid = blockBootstrapCI(daily, meanStatistic, { blockMean: 1, n: 2000, seed: 11 })
    const block = blockBootstrapCI(daily, meanStatistic, { blockMean, n: 2000, seed: 11 })
    expect(autocorrelation(daily, 1)).toBeLessThan(0)
    expect(width(block) / width(iid)).toBeLessThan(1.2)
    // ... and the effective sample is never credited above nominal, whatever the measurement.
    const effective = effectiveSampleSize(daily, { blockMean, n: 2000, seed: 11 })
    expect(effective.nEff).toBeLessThanOrEqual(daily.length)
  })
})
