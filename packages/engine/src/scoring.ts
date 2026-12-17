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
  /** DS-1: sampled intraday paths (cumulative returns per tick), bar-grid aligned. */
  paths?: number[][]
  pathTicks?: number
  seeds: number[]
  llmReused: boolean
  llmModel?: string
  flatBand?: number
}

export type Direction = 'up' | 'down' | 'flat'

export const DIRECTIONS: readonly Direction[] = ['up', 'down', 'flat']

/**
 * Brier score of a *null-information* predictor over the full three-class alphabet:
 * uniform p = (1/3, 1/3, 1/3) scores (1 − 1/3)² + 2·(1/3)² = 2/3 against **every**
 * truth label, which is exactly why the number used to be safe to hard-code. It is kept
 * only as the documented value of this one explicit case — the `random` baseline now
 * derives its support from the supplied truth sample, so it is 0.5 (support 2) or 1.5
 * (truth outside a two-class support) whenever the sample does not show all three classes.
 */
export const UNIFORM_3CLASS_BRIER = 2 / 3
/** Expected hit rate of a null predictor that guesses uniformly over three classes. */
export const UNIFORM_3CLASS_HIT_RATE = 1 / 3

/**
 * Every baseline is a first-class object now: `degraded` says the baseline had no usable
 * (or not enough) history and fell back to a documented prior, and `sampleSize` says how
 * many as-of-safe one-session returns it was actually fitted on. A panel must be able to
 * print "history n=0 (degraded)" instead of passing a uniform prior off as a result.
 */
export type BaselineName = 'random' | 'hist_freq' | 'persistence' | 'empiricalFreq'

export interface BaselineEntry {
  name: BaselineName
  brier: number
  hitRate: number
  /** True when this entry is a documented fallback prior, not a fitted baseline. */
  degraded: boolean
  /** As-of-safe history returns the entry was fitted on (0 for a fallback prior). */
  sampleSize: number
  /** Direction classes the entry's prior actually spans (3 for the uniform fallback). */
  supportSize: number
}

/** Sample-size diagnostics for the baseline history that fed this score. */
export interface HistoryDiagnostics {
  /** Number of as-of-safe one-session returns the host composed (0 ⇒ degraded). */
  n: number
  degraded: boolean
  up: number
  down: number
  flat: number
  /** Most recent visible session return; the input of the persistence baseline. */
  priorReturn?: number
  flatBand: number
}

export interface ScoreContext {
  priorReturn?: number
  /**
   * As-of-safe one-session returns composed by the host from every *prior* session's daily
   * bar that was already available at the run's as-of instant — never the replay day, never
   * a bar stamped after it. The length is surfaced as `history.n`; an empty array is a
   * degraded (not a "zero skill") statement.
   */
  historyReturns?: number[]
  /** Realized T..T+4 return; supplied only by truth-aware evaluators (batch/replay), never by the live engine. */
  fiveDayReturn?: number
  /**
   * DS-1: the realized intraday path (cumulative returns vs priorClose, one
   * entry per bar). Its last element equals `realized`; supplying it enables
   * the distributional path score.
   */
  realizedPath?: number[]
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
  // DS-1: paths ride along only when every entry has the same length — a ragged
  // set would silently score garbage, so it is dropped whole (degrade, don't lie).
  const rawPaths = input.paths ?? []
  const pathTicks = input.pathTicks
  const uniformPaths = pathTicks !== undefined && rawPaths.length > 0 && rawPaths.every((p) => p.length === pathTicks)
    ? rawPaths
    : undefined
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
      ...(uniformPaths ? { paths: uniformPaths, pathTicks } : {}),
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

/** DS-1: the realized intraday path as cumulative returns vs priorClose. */
export function realizedPath(sealedBars: Bar[] | undefined, priorClose: number): number[] | undefined {
  if (!sealedBars || sealedBars.length === 0 || priorClose <= 0) return undefined
  return sealedBars.map((bar) => (bar.close > 0 ? bar.close / priorClose - 1 : Number.NaN))
}

/**
 * DS-1: distributional path score.
 *
 * For every tick t where both the predictive paths and the realized path have a
 * value, compute the empirical-CDF CRPS of the realized value under the tick's
 * sample, then aggregate: mean CRPS, per-tick p10–p90 coverage, the per-tick
 * band series, and the cross-day-comparable normalizedCrps (CRPS ÷ the
 * realized path's mean absolute tick move).
 *
 * Alignment: the predictive path is sliced/shifted to the realized bar grid —
 * offset ∈ {0,1} (0 = already aligned, 1 = auction gap present) × stride for
 * minute replays. The truth is never downsampled. When nothing lines up the
 * score is null — never a fabricated number.
 */
export function scorePathDistribution(
  paths: number[][] | undefined,
  realized: number[] | undefined,
): NonNullable<Score['path']> | null {
  const ticksTotal = realized?.length ?? 0
  // Nothing to score (no paths at all, or no truth): the caller leaves the
  // Score untouched, so pre-DS-1 scores are byte-identical.
  if (!paths || paths.length === 0 || !realized || realized.length === 0) return null
  const empty = { ticksScored: 0, ticksTotal, pathsUsed: 0, lowVariation: false } as const
  const length = paths[0]!.length
  if (!paths.every((path) => path.length === length)) {
    return { crps: null, crpsScale: null, normalizedCrps: null, coverage: null, ticksScored: 0, ticksTotal, pathsUsed: 0, lowVariation: false }
  }
  // Offset/stride pairing — offset 0 first so the common case is unambiguous.
  let offset = 0
  let stride = 1
  if (length === realized.length) {
    offset = 0
    stride = 1
  } else if (length === realized.length + 1) {
    offset = 1
    stride = 1
  } else if (length > realized.length && length % realized.length === 0) {
    offset = 0
    stride = length / realized.length
  } else if (length > realized.length + 1 && (length - 1) % realized.length === 0) {
    offset = 1
    stride = (length - 1) / realized.length
  } else {
    return { crps: null, crpsScale: null, normalizedCrps: null, coverage: null, ...empty }
  }

  const crpsValues: number[] = []
  const scaleValues: number[] = []
  let inBand = 0
  const band: Array<{ tick: number; p10: number; p50: number; p90: number }> = []
  for (let t = 0; t < realized.length; t += 1) {
    const y = realized[t]!
    if (!Number.isFinite(y)) continue
    const sample: number[] = []
    for (const path of paths) {
      // Both paths are end-of-bar values: use the last fine tick in each truth bar.
      const value = path[offset + (t + 1) * stride - 1]!
      if (Number.isFinite(value)) sample.push(value)
    }
    if (sample.length === 0) continue
    const sorted = [...sample].sort((a, b) => a - b)
    crpsValues.push(crpsEmpirical(sorted, y))
    // Scale: mean absolute tick move of the realized path (y_{t-1}, y_{-1} := 0).
    const previous = t === 0 ? 0 : realized[t - 1]!
    scaleValues.push(Number.isFinite(previous) ? Math.abs(y - previous) : 0)
    const q10 = quantile(sorted, 0.1)
    const q90 = quantile(sorted, 0.9)
    // Floating-point tolerance: interpolated quantiles can land a few ULP above
    // an identical sample value, which would otherwise fail `y >= q10`.
    const EPS = 1e-12
    if (y >= q10 - EPS && y <= q90 + EPS) inBand += 1
    band.push({ tick: t, p10: round(q10), p50: round(quantile(sorted, 0.5)), p90: round(q90) })
  }

  const ticksScored = crpsValues.length
  if (ticksScored === 0) {
    return { crps: null, crpsScale: null, normalizedCrps: null, coverage: null, ...empty, ticksTotal }
  }
  const crps = crpsValues.reduce((sum, value) => sum + value, 0) / ticksScored
  const crpsScale = scaleValues.reduce((sum, value) => sum + value, 0) / ticksScored
  const EPSILON = 1e-4
  const lowVariation = crpsScale < EPSILON
  const normalizedCrps = lowVariation ? null : crps / Math.max(crpsScale, EPSILON)
  return {
    crps: round(crps),
    crpsScale: round(crpsScale),
    normalizedCrps: normalizedCrps === null ? null : round(normalizedCrps),
    coverage: round(inBand / ticksScored),
    band,
    ticksScored,
    ticksTotal,
    pathsUsed: paths.length,
    lowVariation,
  }
}

/**
 * CRPS of an empirical CDF (biased/"fair" form) via the O(M log M) identity:
 *   CRPS ≈ mean|X − y| − ½·mean|X − X′|, and ΣΣ|x−x′| = 2·Σ(2i−M−1)·x₍ᵢ₎.
 * Degenerate (single-point) samples give |c−y| exactly, so the estimator is
 * hand-verifiable at the edges.
 */
function crpsEmpirical(sorted: number[], y: number): number {
  const m = sorted.length
  const mae = sorted.reduce((sum, x) => sum + Math.abs(x - y), 0) / m
  let weighted = 0
  for (let i = 0; i < m; i += 1) {
    weighted += (2 * (i + 1) - m - 1) * sorted[i]!
  }
  const spread = (2 * weighted) / (m * m)
  return Math.max(0, mae - 0.5 * spread)
}

export function realizedReturn(sealedBars: Bar[] | undefined, priorClose: number): number | undefined {
  if (!sealedBars || sealedBars.length === 0 || priorClose <= 0) return undefined
  return sealedBars[sealedBars.length - 1]!.close / priorClose - 1
}

export function realizedFiveDayReturn(sealedBars: Bar[] | undefined, priorClose: number): number | undefined {
  if (!sealedBars || sealedBars.length < 5 || priorClose <= 0) return undefined
  return sealedBars[4]!.close / priorClose - 1
}

/** One prior session's daily bar, reduced to the fields a return needs. */
export interface HistoryBar {
  tradeDate: string
  close: number
  availableAt: string
}

export interface HistoryComposition {
  returns: number[]
  priorReturn?: number
  /** Distinct trade dates that survived the as-of and gap filters. */
  barsUsed: number
  /** Pairs dropped because they span a data-series discontinuity, not one session. */
  skippedGaps: number
  asOf: string
  degraded: boolean
}

/**
 * A return needs two consecutive sessions. Beyond a week the pair is a data-series
 * discontinuity (e.g. the 2026-01-05 fixture bar stitched to the 2026-11-02 real series,
 * 301 calendar days apart) and its 1.69% "return" is an artefact of the stitch, not a
 * one-session move. Those pairs are excluded and counted instead of silently labelling a
 * direction that never happened in one session.
 */
export const DEFAULT_HISTORY_MAX_GAP_DAYS = 7

/**
 * Compose the baseline history explicitly, as-of safe.
 *
 * Two filters, both necessary and both documented:
 *  - `availableAt <= asOf`: the bar must have been knowable at the run's as-of instant.
 *  - `tradeDate < replayDate`: the replay day's own bar can never contribute, even if a
 *    snapshot were to stamp it as available early.
 *
 * Duplicate trade dates across snapshots collapse to the earliest-stamped copy (the first
 * time that bar became knowable). The result carries its own sample size so callers can
 * print `history n=0 (degraded)` rather than pretending an empty history is evidence.
 */
export function composeHistoryReturns(input: {
  bars: readonly HistoryBar[]
  replayDate: string
  asOf: string
  maxGapDays?: number
}): HistoryComposition {
  const maxGapDays = input.maxGapDays ?? DEFAULT_HISTORY_MAX_GAP_DAYS
  const byDate = new Map<string, HistoryBar>()
  for (const bar of input.bars) {
    if (!bar || typeof bar.tradeDate !== 'string' || typeof bar.availableAt !== 'string') continue
    if (!Number.isFinite(bar.close) || bar.close <= 0) continue
    if (!(bar.tradeDate < input.replayDate)) continue
    if (!(bar.availableAt <= input.asOf)) continue
    const existing = byDate.get(bar.tradeDate)
    if (!existing || bar.availableAt < existing.availableAt) byDate.set(bar.tradeDate, bar)
  }
  const ordered = [...byDate.values()].sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : 0))
  const returns: number[] = []
  let skippedGaps = 0
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1]!
    const current = ordered[index]!
    if (calendarDaysBetween(previous.tradeDate, current.tradeDate) > maxGapDays) {
      skippedGaps += 1
      continue
    }
    const value = current.close / previous.close - 1
    if (Number.isFinite(value)) returns.push(value)
  }
  const composition: HistoryComposition = {
    returns,
    barsUsed: ordered.length,
    skippedGaps,
    asOf: input.asOf,
    degraded: returns.length === 0,
  }
  if (returns.length > 0) composition.priorReturn = returns[returns.length - 1]!
  return composition
}

function calendarDaysBetween(left: string, right: string): number {
  const from = Date.parse(`${left}T00:00:00Z`)
  const to = Date.parse(`${right}T00:00:00Z`)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return Number.POSITIVE_INFINITY
  return Math.round((to - from) / 86_400_000)
}

/**
 * `Score` plus the additive diagnostics this module ships. Assignable to `Score`, so every
 * existing consumer (the panel, replay batch, App.tsx) keeps compiling; `baselines` stays the
 * narrowed contract type and the fourth entry is read through `baselineEntry()`.
 */
export type ScoreWithHistory = Omit<Score, 'baselines'> & {
  baselines: Score['baselines']
  history: HistoryDiagnostics
}

export function scoreForecast(
  forecast: Forecast,
  realized: number | undefined,
  branchScored: boolean,
  process: ProcessMetrics,
  flatBand = forecast.daily.flatBand,
  context: ScoreContext = {},
): ScoreWithHistory {
  if (!branchScored) {
    return blockedScore(forecast, 'counterfactual', process, flatBand, context)
  }
  if (realized === undefined) {
    return blockedScore(forecast, 'missing_truth', process, flatBand, context)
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
  // DS-1: distributional path score — the realized path comes through the
  // context (its last element is `realized`, so nothing else changes).
  const pathScore = scorePathDistribution(forecast.daily.paths, context.realizedPath) ?? undefined
  const payload: ScoreWithHistory = {
    scoreId: `sc-${forecast.forecastId}`,
    forecastId: forecast.forecastId,
    scored: true,
    realized: context.fiveDayReturn === undefined
      ? { returnT: realized }
      : { returnT: realized, return5d: round(context.fiveDayReturn) },
    direction: { hit: predicted === truth, predicted },
    brier: { multiclass: round(multiclass), binary: round(binary) },
    calibration: bins,
    // The contract narrows baseline names to the legacy three (packages/contracts is not
    // in this change's write scope); the widening happens in exactly one documented place.
    baselines: toContractBaselines(baselines(truth, flatBand, context)),
    history: historyDiagnostics(flatBand, context),
    process,
    ...(pathScore ? { path: pathScore } : {}),
  }
  return payload
}

export function directionOf(value: number, flatBand: number): Direction {
  return value > flatBand ? 'up' : value < -flatBand ? 'down' : 'flat'
}

function countLabels(sample: readonly number[], flatBand: number): Record<Direction, number> {
  const counts: Record<Direction, number> = { up: 0, down: 0, flat: 0 }
  for (const value of sample) counts[directionOf(value, flatBand)] += 1
  return counts
}

function uniformProbs(support: readonly Direction[]): Record<Direction, number> {
  const share = support.length === 0 ? 0 : 1 / support.length
  return {
    up: support.includes('up') ? share : 0,
    down: support.includes('down') ? share : 0,
    flat: support.includes('flat') ? share : 0,
  }
}

function frequencies(counts: Record<Direction, number>, total: number): Record<Direction, number> {
  if (total <= 0) return uniformProbs(DIRECTIONS)
  return { up: counts.up / total, down: counts.down / total, flat: counts.flat / total }
}

/**
 * The baselines a score is compared against, computed — not asserted.
 *
 * `random` is the null-information predictor: uniform over the direction classes the
 * supplied truth sample actually shows. With all three classes seen it is 1/3 each and its
 * Brier is the documented {@link UNIFORM_3CLASS_BRIER} (2/3) against any truth, which is the
 * only case where that constant is legitimate. With two classes seen it is 1/2 each, so it
 * scores 0.5 against a truth inside that support and 1.5 against a truth it declared
 * impossible — the value now depends on the label distribution, which the old literal could
 * not express. An empty sample, or a sample with a single class, cannot fix the alphabet:
 * the null predictor keeps the full three-class support and is flagged `degraded`.
 *
 * `hist_freq` keeps its Laplace (n+1)/(N+3) smoothing — it is the regularised sibling of
 * `empiricalFreq`, which reports the raw empirical frequencies (and is the zero-information
 * predictor an honest "beat the historical frequency" claim has to clear).
 *
 * `persistence` repeats the prior session's direction; with no prior it is uniform and
 * flagged `degraded`.
 */
function baselines(
  truth: Direction,
  flatBand: number,
  context: ScoreContext,
): BaselineEntry[] {
  const sample = (context.historyReturns ?? []).filter((value) => Number.isFinite(value))
  const n = sample.length
  const counts = countLabels(sample, flatBand)
  const observed = DIRECTIONS.filter((direction) => counts[direction] > 0)
  // A single observed class is not enough to fix the alphabet (it would make the "null"
  // predictor a maximum-likelihood point estimator), so the null keeps the full support.
  const nullSupport: readonly Direction[] = n === 0 || observed.length < 2 ? DIRECTIONS : observed
  const randomProbs = uniformProbs(nullSupport)
  const randomDegraded = n === 0 || observed.length < 2

  const laplaceProbs = {
    up: (counts.up + 1) / (n + 3),
    down: (counts.down + 1) / (n + 3),
    flat: (counts.flat + 1) / (n + 3),
  }
  const empiricalProbs = frequencies(counts, n)

  const prior = context.priorReturn === undefined ? undefined : directionOf(context.priorReturn, flatBand)
  const persistenceProbs = prior ? uniformProbs([prior]) : uniformProbs(DIRECTIONS)

  return [
    {
      name: 'random',
      brier: multiclassBrier(randomProbs, truth),
      // Expected hit for a random draw, including zero outside its support.
      hitRate: round(randomProbs[truth]),
      degraded: randomDegraded,
      sampleSize: n,
      supportSize: nullSupport.length,
    },
    {
      name: 'hist_freq',
      brier: multiclassBrier(laplaceProbs, truth),
      hitRate: n === 0 ? UNIFORM_3CLASS_HIT_RATE : topDirection(laplaceProbs) === truth ? 1 : 0,
      degraded: n === 0,
      sampleSize: n,
      supportSize: DIRECTIONS.length, // Laplace smoothing gives each class positive mass.
    },
    {
      name: 'persistence',
      brier: multiclassBrier(persistenceProbs, truth),
      hitRate: prior === undefined ? UNIFORM_3CLASS_HIT_RATE : prior === truth ? 1 : 0,
      degraded: prior === undefined,
      sampleSize: prior === undefined ? 0 : 1,
      supportSize: prior === undefined ? DIRECTIONS.length : 1,
    },
    {
      name: 'empiricalFreq',
      brier: multiclassBrier(empiricalProbs, truth),
      hitRate: n === 0 ? UNIFORM_3CLASS_HIT_RATE : topDirection(empiricalProbs) === truth ? 1 : 0,
      degraded: n === 0,
      sampleSize: n,
      supportSize: n === 0 ? DIRECTIONS.length : observed.length,
    },
  ]
}

function historyDiagnostics(flatBand: number, context: ScoreContext): HistoryDiagnostics {
  const sample = (context.historyReturns ?? []).filter((value) => Number.isFinite(value))
  const counts = countLabels(sample, flatBand)
  const diagnostics: HistoryDiagnostics = {
    n: sample.length,
    degraded: sample.length === 0,
    up: counts.up,
    down: counts.down,
    flat: counts.flat,
    flatBand,
  }
  if (context.priorReturn !== undefined) diagnostics.priorReturn = context.priorReturn
  return diagnostics
}

/**
 * `Score.baselines` narrows the name union to the legacy three and lives in
 * packages/contracts, which this change does not own. The fourth (`empiricalFreq`) entry and
 * the per-entry diagnostics ride along additively at runtime; read them back through
 * {@link baselineEntry} / {@link listBaselines} so no consumer writes its own cast.
 */
function toContractBaselines(entries: BaselineEntry[]): Score['baselines'] {
  return entries as unknown as Score['baselines']
}

/** Typed access to every baseline entry, including the additive `empiricalFreq` one. */
export function listBaselines(score: Score): BaselineEntry[] {
  return score.baselines as unknown as BaselineEntry[]
}

export function baselineEntry(score: Score, name: BaselineName): BaselineEntry | undefined {
  return listBaselines(score).find((entry) => entry.name === name)
}

/** The history diagnostics a score carries, when it was produced by {@link scoreForecast}. */
export function historyOf(score: Score): HistoryDiagnostics | undefined {
  return (score as Score & { history?: HistoryDiagnostics }).history
}

function topDirection(probabilities: Record<Direction, number>): Direction {
  return [...DIRECTIONS].sort((a, b) => probabilities[b] - probabilities[a])[0]!
}

/** Multiclass Brier of a probability vector against one realised label (6 dp). */
export function multiclassBrier(probabilities: Record<Direction, number>, truth: Direction): number {
  return round(DIRECTIONS.reduce((sum, key) => sum + (probabilities[key] - (key === truth ? 1 : 0)) ** 2, 0))
}

function blockedScore(
  forecast: Forecast,
  reason: Score['blockedReason'],
  process: ProcessMetrics,
  flatBand: number,
  context: ScoreContext,
): ScoreWithHistory {
  return {
    scoreId: `sc-${forecast.forecastId}`,
    forecastId: forecast.forecastId,
    scored: false,
    blockedReason: reason,
    direction: { hit: false, predicted: 'flat' },
    brier: { multiclass: 0, binary: 0 },
    calibration: { bins: [], ece: 0 },
    baselines: [],
    // A blocked score still reports the history it saw: "no score" must not hide n=0.
    history: historyDiagnostics(flatBand, context),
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
