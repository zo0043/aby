import { describe, expect, it } from 'vitest'
import { makeForecast, scoreForecast } from './scoring.ts'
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
    const random = score.baselines.find((item) => item.name === 'random')!
    const hist = score.baselines.find((item) => item.name === 'hist_freq')!
    const persistence = score.baselines.find((item) => item.name === 'persistence')!
    expect(random).toEqual({ name: 'random', brier: 0.666667, hitRate: 0.333333 })
    expect(hist.brier).toBeCloseTo(0.722222, 6)
    expect(hist.hitRate).toBe(0)
    expect(persistence.brier).toBeCloseTo(2, 6)
    expect(persistence.hitRate).toBe(0)
  })

  it('blocks counterfactual and missing-truth scores', () => {
    const counterfactual = scoreForecast(forecast(), 0.01, false, process)
    expect(counterfactual).toMatchObject({ scored: false, blockedReason: 'counterfactual' })
    expect(counterfactual.baselines).toEqual([])
    const missing = scoreForecast(forecast(), undefined, true, process)
    expect(missing).toMatchObject({ scored: false, blockedReason: 'missing_truth' })
  })
})
