import type { Bar, CalibrationBin, Forecast, ProcessMetrics, Score } from '@aby/contracts'
import { clamp } from '@aby/contracts'
import { hashString } from './rng.ts'

export interface ForecastInput {
  runId: string
  branchId: string
  asOf: string
  /** Point outcomes of the runs that were actually executed, one per seed. */
  returns: number[]
  /**
   * Resampled next-session returns. When present they carry the distribution: one run
   * is a point estimate, and a handful of seeds is not a sample of the market either.
   */
  scenarios?: number[]
  /** Resampled five-session returns, for the weekly band. */
  fiveDayScenarios?: number[]
  seeds: number[]
  llmReused: boolean
  llmModel?: string
  flatBand?: number
}

export type Direction = 'up' | 'down' | 'flat'

export interface ScoreContext {
  priorReturn?: number
  historyReturns?: number[]
  /** Realized T..T+4 return; supplied only by truth-aware evaluators (batch/replay), never by the live engine. */
  fiveDayReturn?: number
}

export function makeForecast(input: ForecastInput): Forecast {
  const flatBand = input.flatBand ?? 0.002
  const scenarios = input.scenarios ?? []
  const sampled = scenarios.length > 1
  const distribution = sampled ? scenarios : input.returns
  const sorted = [...distribution].sort((a, b) => a - b)
  const quantiles = bandOf(sorted, flatBand)
  const fiveDay = (input.fiveDayScenarios ?? []).length > 1
    ? bandOf([...input.fiveDayScenarios!].sort((a, b) => a - b), flatBand)
    : undefined
  // Probabilities are the model's own belief, read off the runs it executed. The
  // resampled band says where a replay of this session would land, so borrowing it
  // here would turn 「今天跌了」 into a near-certain call for tomorrow.
  const n = input.returns.length
  const up = input.returns.filter((ret) => ret > flatBand).length
  const down = input.returns.filter((ret) => ret < -flatBand).length
  const flat = n - up - down
  const alpha = 1
  const denom = n + alpha * 3
  return {
    forecastId: `fc-${hashString(`${input.runId}-${input.branchId}-${input.seeds.join(',')}`).toString(16)}`,
    runId: input.runId,
    branchId: input.branchId,
    horizon: 1,
    asOf: input.asOf,
    daily: {
      pUp: (up + alpha) / denom,
      pDown: (down + alpha) / denom,
      pFlat: (flat + alpha) / denom,
      flatBand,
      quantiles: { p10: quantiles.p10, p50: quantiles.p50, p90: quantiles.p90 },
      samples: sorted,
      iterations: distribution.length,
      sampled,
      intervalWidth: quantiles.intervalWidth,
      medianReturn: quantiles.medianReturn,
    },
    fiveDay,
    seeds: input.seeds,
    llmReusedAcrossSeeds: input.llmReused,
    model: { engineVersion: '0.1.0', paramsVersion: 'psy-2026.02', llmModel: input.llmModel },
  }
}

/** Percentiles of a sorted sample plus the summary fields the panel reads directly. */
function bandOf(sorted: number[], flatBand: number): {
  p10: number; p50: number; p90: number; intervalWidth: number; medianReturn: number; sampled: boolean; samples: number[]
} {
  const p10 = quantile(sorted, 0.1)
  const p50 = quantile(sorted, 0.5)
  const p90 = quantile(sorted, 0.9)
  return {
    p10, p50, p90,
    intervalWidth: Math.round((p90 - p10) * 1e8) / 1e8,
    medianReturn: p50,
    sampled: sorted.length > 1,
    samples: sorted,
  }
}

export function realizedReturn(sealedBars: Bar[] | undefined, priorClose: number): number | undefined {
  if (!sealedBars || sealedBars.length === 0 || priorClose <= 0) return undefined
  return sealedBars[sealedBars.length - 1]!.close / priorClose - 1
}

export function realizedFiveDayReturn(sealedBars: Bar[] | undefined, priorClose: number): number | undefined {
  if (!sealedBars || sealedBars.length < 5 || priorClose <= 0) return undefined
  return sealedBars[4]!.close / priorClose - 1
}

export function scoreForecast(
  forecast: Forecast,
  realized: number | undefined,
  branchScored: boolean,
  process: ProcessMetrics,
  flatBand = forecast.daily.flatBand,
  context: ScoreContext = {},
): Score {
  if (!branchScored) {
    return blockedScore(forecast, 'counterfactual', process)
  }
  if (realized === undefined) {
    return blockedScore(forecast, 'missing_truth', process)
  }
  const truth = directionOf(realized, flatBand)
  const probabilities = { up: forecast.daily.pUp, down: forecast.daily.pDown, flat: forecast.daily.pFlat }
  const predicted = (Object.keys(probabilities) as Array<Direction>)
    .sort((a, b) => probabilities[b] - probabilities[a])[0]!
  const oneHot = { up: truth === 'up' ? 1 : 0, down: truth === 'down' ? 1 : 0, flat: truth === 'flat' ? 1 : 0 }
  const multiclass = (Object.keys(probabilities) as Array<Direction>)
    .reduce((sum, key) => sum + (probabilities[key] - oneHot[key]) ** 2, 0)
  const upTarget = truth === 'up' ? 1 : truth === 'flat' ? 0.5 : 0
  const binary = (forecast.daily.pUp - upTarget) ** 2
  const bins = calibration(forecast.daily.pUp, truth === 'up')
  return {
    scoreId: `sc-${forecast.forecastId}`,
    forecastId: forecast.forecastId,
    scored: true,
    realized: context.fiveDayReturn === undefined
      ? { returnT: realized }
      : { returnT: realized, return5d: round(context.fiveDayReturn) },
    direction: { hit: predicted === truth, predicted },
    brier: { multiclass: round(multiclass), binary: round(binary) },
    calibration: bins,
    baselines: baselines(truth, flatBand, context),
    process,
  }
}

function directionOf(value: number, flatBand: number): Direction {
  return value > flatBand ? 'up' : value < -flatBand ? 'down' : 'flat'
}

function baselines(
  truth: Direction,
  flatBand: number,
  context: ScoreContext,
): Score['baselines'] {
  const history = (context.historyReturns ?? [])
    .filter((value) => Number.isFinite(value))
    .map((value) => directionOf(value, flatBand))
  const up = history.filter((value) => value === 'up').length
  const down = history.filter((value) => value === 'down').length
  const flat = history.length - up - down
  const histProbs = {
    up: (up + 1) / (history.length + 3),
    down: (down + 1) / (history.length + 3),
    flat: (flat + 1) / (history.length + 3),
  }
  const histDirection = topDirection(histProbs)
  const prior = context.priorReturn === undefined ? undefined : directionOf(context.priorReturn, flatBand)
  const persistenceProbs = prior
    ? { up: prior === 'up' ? 1 : 0, down: prior === 'down' ? 1 : 0, flat: prior === 'flat' ? 1 : 0 }
    : { up: 1 / 3, down: 1 / 3, flat: 1 / 3 }
  return [
    { name: 'random', brier: round(2 / 3), hitRate: round(1 / 3) },
    { name: 'hist_freq', brier: multiclassBrier(histProbs, truth), hitRate: histDirection === truth ? 1 : 0 },
    { name: 'persistence', brier: multiclassBrier(persistenceProbs, truth), hitRate: prior !== undefined && prior === truth ? 1 : 0 },
  ]
}

function topDirection(probabilities: Record<Direction, number>): Direction {
  return (['up', 'down', 'flat'] as Direction[]).sort((a, b) => probabilities[b] - probabilities[a])[0]!
}

function multiclassBrier(probabilities: Record<Direction, number>, truth: Direction): number {
  return round((['up', 'down', 'flat'] as Direction[])
    .reduce((sum, key) => sum + (probabilities[key] - (key === truth ? 1 : 0)) ** 2, 0))
}

function blockedScore(forecast: Forecast, reason: Score['blockedReason'], process: ProcessMetrics): Score {
  return {
    scoreId: `sc-${forecast.forecastId}`,
    forecastId: forecast.forecastId,
    scored: false,
    blockedReason: reason,
    direction: { hit: false, predicted: 'flat' },
    brier: { multiclass: 0, binary: 0 },
    calibration: { bins: [], ece: 0 },
    baselines: [],
    process,
  }
}

function calibration(pUp: number, up: boolean): { bins: CalibrationBin[]; ece: number } {
  const edges = Array.from({ length: 11 }, (_, index) => index / 10)
  const index = Math.min(9, Math.max(0, Math.floor(pUp * 10)))
  const bins: CalibrationBin[] = edges.slice(0, -1).map((lower, i) => ({
    lower,
    upper: edges[i + 1]!,
    count: i === index ? 1 : 0,
    predicted: i === index ? pUp : 0,
    observed: i === index ? (up ? 1 : 0) : 0,
  }))
  const ece = Math.abs(pUp - (up ? 1 : 0))
  return { bins, ece: round(ece) }
}

function quantile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  if (sorted.length === 1) return sorted[0]!
  const index = clamp(p, 0, 1) * (sorted.length - 1)
  const lower = Math.floor(index)
  const upper = Math.ceil(index)
  const weight = index - lower
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6
}
