import { describe, expect, it } from 'vitest'
import { makeForecast } from './scoring.ts'
import { FORECAST_ITERATIONS, sampleScenarioBands, tickReturns } from './forecast.ts'

/** `count` identical five-minute returns. */
const level = (count: number, ret: number): number[] => Array.from({ length: count }, () => ret)

/** A session that drifts down: the 2026-11-03 shape the audit complained about. */
const falling = level(47, -0.00034)

const compound = (returns: number[]) => returns.reduce((acc, r) => acc * (1 + r), 1) - 1

function bands(over: Partial<Parameters<typeof sampleScenarioBands>[0]> = {}) {
  return sampleScenarioBands({ intradayReturns: falling, tickVol: 0.0008, seedBase: 21, iterations: FORECAST_ITERATIONS, sessions: 5, ...over })
}

function baseInput(over: Partial<Parameters<typeof makeForecast>[0]> = {}) {
  return {
    runId: 'run-1',
    branchId: 'branch-1',
    asOf: '2026-11-03T15:00:00+08:00',
    returns: [compound(falling)],
    seeds: [42],
    llmReused: false,
    ...over,
  }
}

const mean = (values: number[]) => values.reduce((acc, value) => acc + value, 0) / values.length
const width = (values: number[]) => Math.max(...values) - Math.min(...values)

describe('sampleScenarioBands', () => {
  it('draws one daily and one weekly path per iteration', () => {
    const result = bands({ iterations: FORECAST_ITERATIONS })
    expect(result.daily).toHaveLength(FORECAST_ITERATIONS)
    expect(result.fiveDay).toHaveLength(FORECAST_ITERATIONS)
  })

  it('is deterministic for the same seed and varies across seeds', () => {
    expect(bands({ seedBase: 11 })).toEqual(bands({ seedBase: 11 }))
    expect(bands({ seedBase: 12 }).daily).not.toEqual(bands({ seedBase: 11 }).daily)
  })

  it('spreads outcomes instead of repeating the run itself', () => {
    const result = bands({ iterations: 24, seedBase: 3 })
    expect(new Set(result.daily.map((value) => value.toFixed(8))).size).toBe(result.daily.length)
    expect(width(result.daily)).toBeGreaterThan(0.005)
  })

  it('stays centred on the session it resamples', () => {
    const result = bands({ iterations: 64, seedBase: 5 })
    expect(Math.abs(mean(result.daily) - compound(falling))).toBeLessThan(0.004)
  })

  it('widens the weekly band without extrapolating today into five of itself', () => {
    const result = bands({ iterations: 64, seedBase: 9 })
    expect(width(result.fiveDay)).toBeGreaterThan(width(result.daily))
    // Compounding today's drift five times would land near -1.7%; removing the pool's
    // log drift keeps the weekly centre within a hair of one session's worth.
    expect(Math.abs(mean(result.fiveDay) - mean(result.daily))).toBeLessThan(0.002)
  })

  it('carries each weekly path on top of its own daily path', () => {
    const result = bands({ iterations: 32, seedBase: 17 })
    // The weekly path's first leg is the daily sample, so the ratio between them is
    // exactly the four extra driftless sessions — never a re-drawn day one.
    const forward = result.fiveDay.map((weekly, index) => (1 + weekly) / (1 + result.daily[index]!))
    expect(Math.abs(mean(forward) - 1)).toBeLessThan(0.002)
    expect(width(forward)).toBeGreaterThan(0)
  })

  it('keeps a session with no realised ticks unsampled instead of inventing dispersion', () => {
    const result = bands({ intradayReturns: [] })
    expect(result.daily).toEqual([])
    expect(result.fiveDay).toEqual([])
  })

  it('still spreads paths when the realised session was perfectly flat', () => {
    const result = bands({ intradayReturns: level(48, 0), iterations: 24, seedBase: 4 })
    expect(width(result.daily)).toBeGreaterThan(0.003)
  })

  it('returns only the daily band when a single session is asked for', () => {
    const result = bands({ sessions: 1 })
    expect(result.daily).toHaveLength(FORECAST_ITERATIONS)
    expect(result.fiveDay).toEqual([])
  })
})

describe('tickReturns', () => {
  it('drops the anchor and skips non-positive denominators', () => {
    expect(tickReturns([100, 110, 121]).map((value) => value.toFixed(6))).toEqual(['0.100000', '0.100000'])
    expect(tickReturns([0, 1, 1.1]).map((value) => value.toFixed(6))).toEqual(['0.100000'])
  })
})

describe('band stability', () => {
  it('reads nearly the same interval from a different seed at the default path count', () => {
    // The panel shows these three numbers as the forecast, so adjacent seeds must not
    // disagree by more than a few basis points — the reason FORECAST_ITERATIONS is 192.
    // A varied pool, because resampling an identical-tick session adds no dispersion.
    const mixed = Array.from({ length: 47 }, (_, index) => (index % 3 === 0 ? 0.0012 : index % 3 === 1 ? -0.0011 : -0.0002))
    const edges = (seedBase: number) => {
      const sorted = [...sampleScenarioBands({ intradayReturns: mixed, tickVol: 0.0008, seedBase, iterations: FORECAST_ITERATIONS, sessions: 1 }).daily]
        .sort((a, b) => a - b)
      const at = (p: number) => sorted[Math.round(p * (sorted.length - 1))]!
      return [at(0.1), at(0.5), at(0.9)]
    }
    const first = edges(1000)
    const second = edges(777_777)
    for (let index = 0; index < 3; index += 1) {
      expect(Math.abs(first[index]! - second[index]!)).toBeLessThan(0.003)
    }
  })
})

describe('makeForecast with scenario samples', () => {
  it('reports an interval rather than three identical quantiles', () => {
    const result = bands({ iterations: FORECAST_ITERATIONS })
    const forecast = makeForecast(baseInput({ scenarios: result.daily, fiveDayScenarios: result.fiveDay }))
    expect(forecast.daily.sampled).toBe(true)
    expect(forecast.daily.iterations).toBe(result.daily.length)
    expect(forecast.daily.quantiles.p10).toBeLessThan(forecast.daily.quantiles.p90)
    expect(forecast.daily.intervalWidth).toBeGreaterThan(0)
    expect(forecast.daily.samples).toEqual([...result.daily].sort((a, b) => a - b))
  })

  it('marks a lone outcome as a point estimate instead of dressing it as a distribution', () => {
    const forecast = makeForecast(baseInput())
    expect(forecast.daily.sampled).toBe(false)
    expect(forecast.daily.iterations).toBe(1)
    expect(forecast.daily.intervalWidth).toBe(0)
    expect(forecast.daily.quantiles.p10).toBe(forecast.daily.quantiles.p90)
  })

  it('classes probabilities against the shared flat band, not against zero', () => {
    // -1.0% is down, -0.1% and 0% are inside ±0.2%, 0.5% and 2% are up.
    const forecast = makeForecast(baseInput({ returns: [-0.01, -0.001, 0, 0.005, 0.02], scenarios: undefined }))
    expect(forecast.daily.pUp).toBeCloseTo(3 / 8, 10)
    expect(forecast.daily.pDown).toBeCloseTo(2 / 8, 10)
    expect(forecast.daily.pFlat).toBeCloseTo(3 / 8, 10)
    expect(forecast.daily.pUp + forecast.daily.pDown + forecast.daily.pFlat).toBeCloseTo(1, 10)
  })

  it('keeps direction from the runs while the interval comes from the band', () => {
    // A replay band centred on a down session must not be read as the model being
    // certain about tomorrow; the two numbers answer different questions.
    const result = bands({ iterations: 48, seedBase: 6 })
    const forecast = makeForecast(baseInput({
      returns: [-0.01, -0.0005, 0.005],
      scenarios: result.daily,
      fiveDayScenarios: result.fiveDay,
    }))
    expect(forecast.daily.pDown).toBeCloseTo(1 / 3, 10)
    expect(forecast.daily.pUp).toBeCloseTo(1 / 3, 10)
    expect(forecast.daily.pFlat).toBeCloseTo(1 / 3, 10)
    expect(forecast.daily.medianReturn).toBeLessThan(-0.01)
    expect(forecast.daily.sampled).toBe(true)
  })

  it('keeps the median quantile equal to medianReturn', () => {
    const forecast = makeForecast(baseInput({ scenarios: [-0.01, -0.001, 0, 0.005, 0.02] }))
    expect(forecast.daily.medianReturn).toBe(0)
    expect(forecast.daily.quantiles.p50).toBe(0)
    expect(forecast.daily.intervalWidth).toBeCloseTo(0.0204, 6)
  })

  it('describes the five-day band from the compounded paths, not from one outcome', () => {
    const result = bands({ iterations: 12, seedBase: 2 })
    const forecast = makeForecast(baseInput({ scenarios: result.daily, fiveDayScenarios: result.fiveDay }))
    expect(forecast.fiveDay).toBeDefined()
    expect(forecast.fiveDay!.sampled).toBe(true)
    expect(forecast.fiveDay!.samples).toHaveLength(result.fiveDay.length)
    expect(forecast.fiveDay!.p10).toBeLessThan(forecast.fiveDay!.p90)
    expect(forecast.fiveDay!.intervalWidth).toBeGreaterThan(forecast.daily.intervalWidth)
  })

  it('leaves the five-day band out when there are no weekly paths', () => {
    const result = bands({ sessions: 1 })
    const forecast = makeForecast(baseInput({ scenarios: result.daily }))
    expect(forecast.fiveDay).toBeUndefined()
  })
})
