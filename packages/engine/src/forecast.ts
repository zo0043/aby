import { Rng, deriveSeed } from './rng.ts'

/**
 * Paths per horizon. Measured on the real 2026-11-06 session, the reported P10/P90
 * moved by up to 190bp between seeds at 12 paths and 50bp at 192, while 384 paths
 * still cost about 2ms — so the band is paid for and the wobble is not.
 */
export const FORECAST_ITERATIONS = 192

export interface ScenarioBandInput {
  /** Five-minute returns of the session being resampled; empty means nothing was observed. */
  intradayReturns: number[]
  /** Per-five-minute volatility, added as an independent shock on top of each resampled tick. */
  tickVol: number
  seedBase: number
  iterations?: number
  /** How many sessions the long band compounds; 1 means no long band. */
  sessions?: number
}

export interface ScenarioBands {
  /** One resampled replay of the session per path. */
  daily: number[]
  /** The same paths carried forward; empty when `sessions` is below 2. */
  fiveDay: number[]
  /**
   * DS-1: the sampled intraday paths behind `daily` — one cumulative-return
   * array per iteration, aligned to the bar grid (the auction gap at index 0
   * is sliced off, so entry t ↔ bar t).
   */
  dailyPaths: number[][]
}

/**
 * Bootstrap of the session's own five-minute returns, with a shock drawn from the
 * market module's volatility estimate on top. The centre of the resulting spread is
 * the session that was simulated, so the band answers 「这种盘面再来一遍会落在哪」
 * rather than pretending to know the next session's drift.
 *
 * Both bands come from one pass, so a weekly path's first leg *is* its daily sample.
 * Sessions after the first are drawn from the pool with its log drift removed, so
 * they add dispersion but no direction: the model keeps today's move and assumes
 * nothing about the following days, instead of turning a down day into a multi-day
 * crash forecast or paying the variance drag of a compounding walk.
 *
 * Returns empty arrays when there is nothing to resample: a forecast then stays a
 * point estimate and says so, instead of inventing dispersion.
 */
export function sampleScenarioBands(input: ScenarioBandInput): ScenarioBands {
  const pool = input.intradayReturns.filter((value) => Number.isFinite(value))
  const iterations = input.iterations ?? FORECAST_ITERATIONS
  const sessions = Math.max(1, input.sessions ?? 1)
  const bands: ScenarioBands = { daily: [], fiveDay: [], dailyPaths: [] }
  if (pool.length === 0 || iterations <= 0) return bands
  const logMean = pool.reduce((sum, value) => sum + Math.log1p(Math.max(value, -0.999)), 0) / pool.length
  const driftless = pool.map((value) => Math.expm1(Math.log1p(Math.max(value, -0.999)) - logMean))
  const rng = new Rng(deriveSeed(input.seedBase, 'forecast-scenario'))
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let acc = 1
    const path: number[] = []
    for (let session = 0; session < sessions; session += 1) {
      const draws = session === 0 ? pool : driftless
      for (let index = 0; index < draws.length; index += 1) {
        acc *= 1 + draws[Math.floor(rng.next() * draws.length)]! + rng.normal() * input.tickVol
        if (session === 0) path.push(round8(acc - 1))
      }
      if (session === 0) {
        bands.daily.push(round8(acc - 1))
        // Index 0 is the auction gap (no corresponding real bar): slice it off
        // so the path lands on the 48-bar grid directly.
        bands.dailyPaths.push(path.slice(1))
      }
    }
    if (sessions > 1) bands.fiveDay.push(round8(acc - 1))
  }
  return bands
}

function round8(value: number): number {
  return Math.round(value * 1e8) / 1e8
}

/** Five-minute returns of a price path, skipping the anchor. */
export function tickReturns(prices: number[]): number[] {
  const returns: number[] = []
  for (let index = 1; index < prices.length; index += 1) {
    const previous = prices[index - 1]!
    if (previous > 0) returns.push(prices[index]! / previous - 1)
  }
  return returns
}
