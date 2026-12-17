import { describe, expect, it } from 'vitest'
import {
  baselineEntry,
  composeHistoryReturns,
  historyOf,
  listBaselines,
  makeForecast,
  scoreForecast,
  scorePathDistribution,
  UNIFORM_3CLASS_BRIER,
  UNIFORM_3CLASS_HIT_RATE,
} from './scoring.ts'
import type { ProcessMetrics } from '@aby/contracts'

const process: ProcessMetrics = {
  turnoverRate: 0.1,
  volatility: 0.01,
  limitUpCount: 0,
  volumeVolatilityCorr: 0,
  orderFlowAutocorr: 0,
  dispositionEffect: 0,
  herdingIndex: 0,
  sentimentDispersion: 0,
}

function forecast(returns: number[] = [-0.01, 0.01, 0.02]) {
  return makeForecast({
    runId: 'run-1',
    branchId: 'baseline',
    asOf: '2026-01-06T15:00:00+08:00',
    returns,
    seeds: [1, 2, 3],
    llmReused: true,
  })
}

describe('makeForecast', () => {
  it('uses the documented 0.2% flat band and Laplace (n+1)/(N+3) probabilities', () => {
    const result = forecast()
    expect(result.daily.flatBand).toBe(0.002)
    expect(result.daily.pUp).toBeCloseTo(0.5, 10)
    expect(result.daily.pDown).toBeCloseTo(1 / 3, 10)
    expect(result.daily.pFlat).toBeCloseTo(1 / 6, 10)
  })

  it('computes hand-checked return quantiles', () => {
    const result = forecast()
    expect(result.daily.quantiles.p10).toBeCloseTo(-0.006, 10)
    expect(result.daily.quantiles.p50).toBeCloseTo(0.01, 10)
    expect(result.daily.quantiles.p90).toBeCloseTo(0.018, 10)
  })
})

describe('scoreForecast', () => {
  it('breaks tied baseline votes consistently after scoring a different history', () => {
    const candidate = forecast()
    const tied = { historyReturns: [0.01, -0.01] }
    const score = (context: typeof tied) => scoreForecast(candidate, 0.01, true, process, undefined, context)
    const before = score(tied)
    expect(baselineEntry(before, 'hist_freq')?.hitRate).toBe(1)
    expect(baselineEntry(before, 'empiricalFreq')?.hitRate).toBe(1)
    score({ historyReturns: [-0.01] })
    expect(score(tied)).toEqual(before)
  })

  it('records the T..T+4 truth when the evaluator supplies it', () => {
    const withTruth = scoreForecast(forecast(), 0.01, true, process, undefined, { fiveDayReturn: 0.029571 })
    expect(withTruth.realized?.returnT).toBe(0.01)
    expect(withTruth.realized?.return5d).toBeCloseTo(0.029571, 6)
    const withoutTruth = scoreForecast(forecast(), 0.01, true, process)
    expect(withoutTruth.realized?.return5d).toBeUndefined()
  })

  it('scores direction and Brier values against a hand-computed fixture', () => {
    const score = scoreForecast(forecast(), 0.01, true, process)
    expect(score.scored).toBe(true)
    expect(score.direction).toEqual({ hit: true, predicted: 'up' })
    expect(score.brier.multiclass).toBeCloseTo(0.388889, 6)
    expect(score.brier.binary).toBeCloseTo(0.25, 6)
    expect(score.direction.predicted).toBe('up')
  })

  it('folds flat into 0.5 for the binary Brier target', () => {
    const score = scoreForecast(forecast(), 0.002, true, process)
    expect(score.realized?.returnT).toBe(0.002)
    expect(score.direction.predicted).toBe('up')
    expect(score.direction.hit).toBe(false)
    expect(score.brier.binary).toBeCloseTo(0, 6)
    expect(score.brier.multiclass).toBeCloseTo(1.055556, 6)
  })

  it('classifies a negative return outside the band as down', () => {
    const score = scoreForecast(forecast(), -0.005, true, process)
    expect(score.brier.multiclass).toBeCloseTo(0.722222, 6)
    expect(score.brier.binary).toBeCloseTo(0.25, 6)
  })

  it('emits ten calibration bins with ECE', () => {
    const score = scoreForecast(forecast(), 0.01, true, process)
    expect(score.calibration.bins).toHaveLength(10)
    const occupied = score.calibration.bins.filter((bin) => bin.count === 1)
    expect(occupied).toHaveLength(1)
    expect(occupied[0]).toMatchObject({ lower: 0.5, upper: 0.6, predicted: 0.5, observed: 1 })
    expect(score.calibration.ece).toBeCloseTo(0.5, 6)
  })

  it('computes the three baselines from prior returns without future data', () => {
    const score = scoreForecast(forecast(), 0.01, true, process, undefined, {
      historyReturns: [-0.01, -0.01, 0.01],
      priorReturn: -0.01,
    })
    const random = baselineEntry(score, 'random')!
    const hist = baselineEntry(score, 'hist_freq')!
    const persistence = baselineEntry(score, 'persistence')!
    // UPDATED (was `{ brier: 0.666667, hitRate: 0.333333 }`): the old assertion pinned the
    // hard-coded 3-class-uniform literal, which ignored the supplied label distribution. The
    // sample here shows only up and down (down, down, up), so the null-information prior is
    // uniform over those two classes and scores 0.5 against an `up` truth instead of 2/3.
    // The new assertion is strictly stronger: it checks the computed value AND the support it
    // came from, which the literal could not distinguish from an empty history.
    expect(random).toEqual({ name: 'random', brier: 0.5, hitRate: 0.5, degraded: false, sampleSize: 3, supportSize: 2 })
    expect(hist.brier).toBeCloseTo(0.722222, 6)
    expect(hist.hitRate).toBe(0)
    expect(persistence.brier).toBeCloseTo(2, 6)
    expect(persistence.hitRate).toBe(0)
  })

  it('derives the null-information baseline from the label distribution instead of a literal', () => {
    // Three observed classes: the only case where the documented 2/3 constant is legitimate.
    const threeClasses = scoreForecast(forecast(), 0.01, true, process, undefined, {
      historyReturns: [-0.01, 0.01, 0],
    })
    const balanced = baselineEntry(threeClasses, 'random')!
    expect(balanced.supportSize).toBe(3)
    expect(balanced.brier).toBe(0.666667)
    expect(balanced.brier).toBeCloseTo(UNIFORM_3CLASS_BRIER, 6)
    expect(balanced.hitRate).toBeCloseTo(1 / 3, 6)

    // Two observed classes (no flat): the null prior is 1/2-1/2, so the SAME truth (`up`)
    // scores 0.5. A constant would have reported 2/3 here — this is the regression.
    const twoClasses = scoreForecast(forecast(), 0.01, true, process, undefined, {
      historyReturns: [-0.01, 0.01, 0.02],
    })
    const narrowed = baselineEntry(twoClasses, 'random')!
    expect(narrowed.supportSize).toBe(2)
    expect(narrowed.brier).toBe(0.5)
    expect(narrowed.degraded).toBe(false)

    // A truth outside the observed support is punished, not waved through: flat truth
    // against {up, down} support scores 0.25 + 0.25 + 1 = 1.5.
    const outsideSupport = scoreForecast(forecast(), 0.001, true, process, undefined, {
      historyReturns: [-0.01, 0.01, 0.02],
    })
    expect(baselineEntry(outsideSupport, 'random')).toMatchObject({ brier: 1.5, hitRate: 0 })
    expect(baselineEntry(outsideSupport, 'hist_freq')!.supportSize).toBe(3) // Laplace allocates nonzero mass to flat.
    // Values must actually differ across distributions: that is what "computed" means.
    expect(narrowed.brier).not.toBe(balanced.brier)
  })

  it('emits an empiricalFreq baseline whose Brier varies with the label distribution', () => {
    // The real label mix of the 23-day fixture series: up 8 / down 10 / flat 5.
    const history = [
      ...Array.from({ length: 8 }, () => 0.01),
      ...Array.from({ length: 10 }, () => -0.01),
      ...Array.from({ length: 5 }, () => 0),
    ]
    expect(history).toHaveLength(23)
    const downDay = scoreForecast(forecast(), -0.005, true, process, undefined, { historyReturns: history })
    const empirical = baselineEntry(downDay, 'empiricalFreq')!
    expect(empirical.sampleSize).toBe(23)
    expect(empirical.degraded).toBe(false)
    expect(empirical.hitRate).toBe(1) // argmax is `down`, the realised label
    // Hand check: sum over labels of (p − 1{label})² with p = (8/23, 10/23, 5/23) is
    // 0.120982 + 0.319311 + 0.047259 = 0.487713 for a `down` truth.
    expect(empirical.brier).toBeCloseTo(0.487713, 6)
    // Zero-information but distribution-aware: it must beat the 3-class uniform literal.
    expect(empirical.brier).toBeLessThan(UNIFORM_3CLASS_BRIER)

    // Same frequencies, different truth → different Brier. A literal cannot do this.
    const upDay = scoreForecast(forecast(), 0.01, true, process, undefined, { historyReturns: history })
    expect(baselineEntry(upDay, 'empiricalFreq')!.brier).toBeCloseTo(0.661626, 6)
    expect(baselineEntry(upDay, 'empiricalFreq')!.hitRate).toBe(0)
  })

  it('labels a collapsed (empty) history as degraded instead of passing it off as a baseline', () => {
    // This is the real-snapshot failure mode: baseline/daily.jsonl holds a single row, so the
    // host could only ever supply zero returns and every fitted baseline silently became the
    // 1/3-1/3-1/3 prior. It must be labelled, with the sample size exposed for the panel.
    const score = scoreForecast(forecast(), 0.01, true, process, undefined, { historyReturns: [] })
    const empirical = baselineEntry(score, 'empiricalFreq')!
    expect(empirical).toMatchObject({ name: 'empiricalFreq', brier: 0.666667, degraded: true, sampleSize: 0 })
    expect(empirical.hitRate).toBeCloseTo(UNIFORM_3CLASS_HIT_RATE, 6)
    expect(baselineEntry(score, 'hist_freq')!.degraded).toBe(true)
    expect(baselineEntry(score, 'hist_freq')!.sampleSize).toBe(0)
    expect(baselineEntry(score, 'random')!.degraded).toBe(true)
    expect(baselineEntry(score, 'persistence')!.degraded).toBe(true)
    // The panel string the ticket asks for: "history n=0 (degraded)".
    expect(historyOf(score)).toMatchObject({ n: 0, degraded: true, up: 0, down: 0, flat: 0 })
    expect(listBaselines(score)).toHaveLength(4)
  })

  it('exposes the non-degraded history sample size and label counts', () => {
    const score = scoreForecast(forecast(), 0.01, true, process, undefined, {
      historyReturns: [-0.01, 0.01, 0, -0.02, 0.03],
      priorReturn: 0.03,
    })
    expect(historyOf(score)).toMatchObject({ n: 5, degraded: false, up: 2, down: 2, flat: 1, priorReturn: 0.03 })
    expect(baselineEntry(score, 'empiricalFreq')!.sampleSize).toBe(5)
  })

  it('blocks counterfactual and missing-truth scores', () => {
    const counterfactual = scoreForecast(forecast(), 0.01, false, process)
    expect(counterfactual).toMatchObject({ scored: false, blockedReason: 'counterfactual' })
    expect(counterfactual.baselines).toEqual([])
    const missing = scoreForecast(forecast(), undefined, true, process)
    expect(missing).toMatchObject({ scored: false, blockedReason: 'missing_truth' })
  })

describe('history composition (as-of safe)', () => {
  const bar = (tradeDate: string, close: number, availableAt: string) => ({ tradeDate, close, availableAt })

  it('composes one-session returns from prior days only, never the replay day', () => {
    const composition = composeHistoryReturns({
      replayDate: '2026-11-06',
      asOf: '2026-11-06T09:15:00+08:00',
      bars: [
        bar('2026-11-03', 4.0, '2026-11-03T15:30:00+08:00'),
        bar('2026-11-04', 4.08, '2026-11-04T15:30:00+08:00'),
        bar('2026-11-05', 4.11, '2026-11-05T15:30:00+08:00'),
        // The replay day itself must never contribute, even if stamped early.
        bar('2026-11-06', 4.5, '2026-11-06T09:00:00+08:00'),
      ],
    })
    expect(composition.barsUsed).toBe(3)
    expect(composition.returns).toHaveLength(2)
    expect(composition.returns[0]).toBeCloseTo(4.08 / 4.0 - 1, 12)
    expect(composition.returns[1]).toBeCloseTo(4.11 / 4.08 - 1, 12)
    expect(composition.priorReturn).toBeCloseTo(4.11 / 4.08 - 1, 12)
    expect(composition.degraded).toBe(false)
  })

  it('drops bars stamped after the as-of instant (no future data in the baseline)', () => {
    const composition = composeHistoryReturns({
      replayDate: '2026-11-06',
      asOf: '2026-11-05T09:15:00+08:00',
      bars: [
        bar('2026-11-03', 4.0, '2026-11-03T15:30:00+08:00'),
        bar('2026-11-04', 4.08, '2026-11-04T15:30:00+08:00'),
        bar('2026-11-05', 4.11, '2026-11-05T15:30:00+08:00'), // after asOf → excluded
      ],
    })
    expect(composition.barsUsed).toBe(2)
    expect(composition.returns).toHaveLength(1)
    expect(composition.returns).toHaveLength(1)
    // Excluding the last bar must not leave the earlier return behind as "the prior".
    expect(composition.priorReturn).toBeCloseTo(4.08 / 4.0 - 1, 12)
  })

  it('reports an empty history as degraded with an explicit sample size', () => {
    const composition = composeHistoryReturns({
      replayDate: '2026-11-03',
      asOf: '2026-11-03T09:15:00+08:00',
      bars: [bar('2026-11-02', 4.085, '2026-11-02T15:30:00+08:00')],
    })
    expect(composition.barsUsed).toBe(1)
    expect(composition.returns).toEqual([])
    expect(composition.priorReturn).toBeUndefined()
    expect(composition.degraded).toBe(true)
  })

  it('collapses duplicate trade dates across snapshots to the earliest-stamped copy', () => {
    const composition = composeHistoryReturns({
      replayDate: '2026-11-06',
      asOf: '2026-11-06T09:15:00+08:00',
      bars: [
        bar('2026-11-03', 4.0, '2026-11-03T15:30:00+08:00'),
        bar('2026-11-03', 9.99, '2026-11-04T10:00:00+08:00'), // later revision, same date
        bar('2026-11-04', 4.08, '2026-11-04T15:30:00+08:00'),
      ],
    })
    expect(composition.barsUsed).toBe(2)
    expect(composition.returns).toHaveLength(1)
    expect(composition.returns[0]).toBeCloseTo(4.08 / 4.0 - 1, 12)
  })

  it('excludes returns that span a data-series discontinuity and counts them', () => {
    // This is precisely the real fixture: the 2026-01-05 bar sits 301 days before the
    // 2026-11-02 real series, so close(11-02)/close(01-05) − 1 = 1.69% is a stitch artefact.
    const composition = composeHistoryReturns({
      replayDate: '2026-11-05',
      asOf: '2026-11-05T09:15:00+08:00',
      bars: [
        bar('2026-01-05', 4.017, '2026-01-05T15:00:00+08:00'),
        bar('2026-11-02', 4.085, '2026-11-02T15:30:00+08:00'),
        bar('2026-11-03', 4.092, '2026-11-03T15:30:00+08:00'),
        bar('2026-11-04', 4.175, '2026-11-04T15:30:00+08:00'),
      ],
    })
    expect(composition.skippedGaps).toBe(1)
    expect(composition.barsUsed).toBe(4)
    expect(composition.returns).toHaveLength(2)
    // 4.092/4.085−1 then 4.175/4.092−1 — the 301-day pair never enters.
    expect(composition.returns[0]).toBeCloseTo(4.092 / 4.085 - 1, 12)
    expect(composition.returns[1]).toBeCloseTo(4.175 / 4.092 - 1, 12)
    // The stitch return itself (1.69%) must be absent — that is the assertion that matters.
    const stitch = 4.085 / 4.017 - 1
    expect(composition.returns.some((value) => Math.abs(value - stitch) < 1e-12)).toBe(false)
  })
})

describe('path scoring (DS-1)', () => {
  // Two identical paths at 0 — a degenerate (point) distribution.
  it('T1: a point distribution scores CRPS = |c − y| exactly', () => {
    const score = scorePathDistribution([[0, 0, 0], [0, 0, 0]], [0, 0.01, 0.02])!
    expect(score).not.toBeNull()
    // Per tick: |0−0|=0, |0−0.01|=0.01, |0−0.02|=0.02 → mean = 0.01
    expect(score.crps).toBeCloseTo(0.01, 6)
    expect(score.pathsUsed).toBe(2)
    expect(score.ticksScored).toBe(3)
    expect(score.ticksTotal).toBe(3)
    // Scale: |0−0| + |0.01−0| + |0.02−0.01| = 0.02 → /3 = 0.00666…
    expect(score.crpsScale).toBeCloseTo(0.02 / 3, 6)
    expect(score.normalizedCrps).toBeCloseTo(0.01 / (0.02 / 3), 6)
    // Both samples are 0, so q10=q90=0: only tick 0 is in band.
    expect(score.coverage).toBeCloseTo(1 / 3, 6)
    expect(score.band).toHaveLength(3)
    expect(score.lowVariation).toBe(false)
  })

  it('T2: a perfect point forecast scores CRPS = 0', () => {
    const score = scorePathDistribution([[0.01, 0.02], [0.01, 0.02]], [0.01, 0.02])!
    expect(score.crps).toBeCloseTo(0, 6)
    expect(score.coverage).toBeCloseTo(1, 6)
    expect(score.normalizedCrps).toBeCloseTo(0, 6)
  })

  it('T3: the auction-gap offset aligns 49-point paths to 48-bar truth', () => {
    // Path length 49 (auction gap at index 0), truth 48 → offset 1.
    const path = [999, ...Array.from({ length: 48 }, (_, t) => t * 0.001)]
    const score = scorePathDistribution([path, path], path.slice(1))!
    expect(score.crps).toBeCloseTo(0, 6)
    expect(score.ticksScored).toBe(48)
    // The sentinel at index 0 must NOT leak into the truth grid.
    expect(score.band![0]!.p10).toBeCloseTo(0, 6)
  })

  it('T4: scores one-minute paths at five-minute bar closes, with or without the opening print', () => {
    const path = Array.from({ length: 240 }, (_, t) => (t + 1) / 10_000)
    const truth = Array.from({ length: 48 }, (_, t) => (t + 1) / 2_000)
    for (const sample of [path, [99, ...path]]) {
      const score = scorePathDistribution([sample, sample], truth)!
      expect(score.crps).toBeCloseTo(0, 6)
      expect(score.coverage).toBe(1)
      expect(score.ticksScored).toBe(48)
    }
  })

  it('T5: misaligned lengths degrade honestly to null, never a fabricated score', () => {
    const score = scorePathDistribution([[0, 0.01]], [0, 0.01, 0.02, 0.03])!
    expect(score.crps).toBeNull()
    expect(score.normalizedCrps).toBeNull()
    expect(score.coverage).toBeNull()
    expect(score.ticksScored).toBe(0)
    expect(score.ticksTotal).toBe(4)
    expect(score.lowVariation).toBe(false)
  })

  it('T6: a flat realized path reports lowVariation instead of a huge ratio', () => {
    const score = scorePathDistribution([[0.001, 0.001], [0.002, 0.002]], [0, 0])!
    expect(score.lowVariation).toBe(true)
    expect(score.normalizedCrps).toBeNull()
    expect(score.crps).not.toBeNull()
  })

  it('T7: no paths or no truth returns null so pre-DS-1 scores stay identical', () => {
    expect(scorePathDistribution(undefined, [0.01])).toBeNull()
    expect(scorePathDistribution([[0.01]], undefined)).toBeNull()
    expect(scorePathDistribution([], [])).toBeNull()
  })

  it('T8: scoreForecast fills path when the context carries the realized path', () => {
    const paths = [
      [0.001, 0.002, 0.003],
      [0.0015, 0.0025, 0.0035],
      [0.0005, 0.0015, 0.0025],
    ]
    const scored = scoreForecast(
      makeForecast({
        runId: 'run-1', branchId: 'baseline', asOf: '2026-01-06T15:00:00+08:00',
        returns: [0.003], scenarios: [-0.001, 0, 0.002, 0.004], paths, pathTicks: 3,
        seeds: [1, 2, 3], llmReused: false,
      }),
      0.003,
      true,
      process,
      undefined,
      { realizedPath: [0.001, 0.002, 0.003] },
    )
    expect(scored.scored).toBe(true)
    expect(scored.path).toBeDefined()
    expect(scored.path!.pathsUsed).toBe(3)
    expect(scored.path!.ticksScored).toBe(3)
    // Without the path the score must stay exactly as before (Brier untouched).
    const without = scoreForecast(
      makeForecast({
        runId: 'run-1', branchId: 'baseline', asOf: '2026-01-06T15:00:00+08:00',
        returns: [0.003], scenarios: [-0.001, 0, 0.002, 0.004], seeds: [1, 2, 3], llmReused: false,
      }),
      0.003, true, process,
    )
    expect(without.path).toBeUndefined()
    expect(without.brier).toEqual(scored.brier)
  })
})

})
