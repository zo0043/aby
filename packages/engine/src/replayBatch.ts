import type { CalibrationBin, RunResult, Score, TradingDay } from '@aby/contracts'

export type SplitName = 'train' | 'validation' | 'test'

export interface SplitRatios {
  train: number
  validation: number
  test: number
}

export interface ReplayDay {
  date: TradingDay
  run: () => Promise<RunResult>
}

export interface ReplayDaySummary {
  date: TradingDay
  split: SplitName
  scored: boolean
  predicted: 'up' | 'down' | 'flat' | 'none'
  realizedReturn: number | null
  realizedFiveDayReturn: number | null
  hit: boolean | null
  brier: number | null
  ece: number | null
  blockedReason: string | null
  pUp: number | null
  up: boolean | null
}

export interface ReplayBatchResult {
  days: ReplayDaySummary[]
  split: { train: TradingDay[]; validation: TradingDay[]; test: TradingDay[] }
  aggregate: {
    scoredDays: number
    hitRate: number | null
    meanBrier: number | null
    meanEce: number | null
    bySplit: Record<SplitName, { days: number; hitRate: number | null; meanBrier: number | null }>
    pooledEce: number | null
    calibrationBins: CalibrationBin[]
  }
}

export function splitDates(dates: TradingDay[], ratios: SplitRatios = { train: 0.6, validation: 0.2, test: 0.2 }): { train: TradingDay[]; validation: TradingDay[]; test: TradingDay[] } {
  const sorted = [...dates].sort()
  const trainCount = Math.max(1, Math.floor(sorted.length * ratios.train))
  const validationCount = Math.max(1, Math.floor(sorted.length * ratios.validation))
  const train = sorted.slice(0, trainCount)
  const validation = sorted.slice(trainCount, trainCount + validationCount)
  const test = sorted.slice(trainCount + validationCount)
  if (test.length === 0 && sorted.length > 2) test.push(validation.pop() ?? sorted[sorted.length - 1]!)
  return { train, validation, test }
}

export async function runReplayBatch(days: ReplayDay[], ratios?: SplitRatios): Promise<ReplayBatchResult> {
  const split = splitDates(days.map((day) => day.date), ratios)
  const splitOf = new Map<TradingDay, SplitName>()
  for (const date of split.train) splitOf.set(date, 'train')
  for (const date of split.validation) splitOf.set(date, 'validation')
  for (const date of split.test) splitOf.set(date, 'test')
  const summaries: ReplayDaySummary[] = []
  for (const day of days) {
    const result = await day.run()
    summaries.push(summarizeDay(day.date, splitOf.get(day.date) ?? 'test', result))
  }
  return { days: summaries, split, aggregate: aggregate(summaries, split) }
}

export function summarizeDay(date: TradingDay, split: SplitName, result: RunResult): ReplayDaySummary {
  const score = result.score
  const scored = Boolean(score?.scored)
  const realized = score?.realized?.returnT ?? null
  const flatBand = result.forecast?.daily?.flatBand ?? 0.002
  return {
    date,
    split,
    scored,
    predicted: score?.direction.predicted ?? 'none',
    realizedReturn: realized,
    realizedFiveDayReturn: score?.realized?.return5d ?? null,
    hit: score?.scored ? score.direction.hit : null,
    brier: score?.scored ? score.brier.multiclass : null,
    ece: score?.scored ? score.calibration.ece : null,
    blockedReason: score?.blockedReason ?? (score ? null : 'missing_score'),
    pUp: score?.scored ? result.forecast?.daily?.pUp ?? null : null,
    up: score?.scored && realized !== null ? realized > flatBand : null,
  }
}

export function aggregate(
  days: ReplayDaySummary[],
  split: ReplayBatchResult['split'],
): ReplayBatchResult['aggregate'] {
  const scored = days.filter((day) => day.scored && day.brier !== null)
  const bySplit = {} as ReplayBatchResult['aggregate']['bySplit']
  for (const name of ['train', 'validation', 'test'] as const) {
    const subset = scored.filter((day) => day.split === name)
    bySplit[name] = {
      days: subset.length,
      hitRate: subset.length > 0 ? subset.filter((day) => day.hit).length / subset.length : null,
      meanBrier: subset.length > 0 ? mean(subset.map((day) => day.brier!)) : null,
    }
  }
  const calibratable = scored.filter((day) => day.pUp !== null && day.up !== null)
  const bins: CalibrationBin[] = Array.from({ length: 10 }, (_, index) => ({
    lower: index / 10,
    upper: (index + 1) / 10,
    count: 0,
    predicted: 0,
    observed: 0,
  }))
  for (const day of calibratable) {
    const index = Math.min(9, Math.max(0, Math.floor(day.pUp! * 10)))
    bins[index]!.count++
    bins[index]!.predicted += day.pUp!
    bins[index]!.observed += day.up ? 1 : 0
  }
  let pooledEce: number | null = null
  if (calibratable.length > 0) {
    let ece = 0
    for (const bin of bins) {
      if (bin.count === 0) {
        bin.predicted = 0
        bin.observed = 0
        continue
      }
      bin.predicted = Math.round((bin.predicted / bin.count) * 1e6) / 1e6
      bin.observed = Math.round((bin.observed / bin.count) * 1e6) / 1e6
      ece += (bin.count / calibratable.length) * Math.abs(bin.predicted - bin.observed)
    }
    pooledEce = Math.round(ece * 1e6) / 1e6
  }
  return {
    scoredDays: scored.length,
    hitRate: scored.length > 0 ? scored.filter((day) => day.hit).length / scored.length : null,
    meanBrier: scored.length > 0 ? mean(scored.map((day) => day.brier!)) : null,
    meanEce: scored.length > 0 ? mean(scored.map((day) => day.ece!)) : null,
    bySplit,
    pooledEce,
    calibrationBins: bins,
  }
}

export function fiveDayQuantiles(returns: number[]): { p10: number; p50: number; p90: number; samples: number[] } {
  const sorted = [...returns].sort((a, b) => a - b)
  if (sorted.length === 0) return { p10: 0, p50: 0, p90: 0, samples: [] }
  const quantile = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * q)))]!
  return { p10: quantile(0.1), p50: quantile(0.5), p90: quantile(0.9), samples: sorted }
}

export function cumulativeReturns(dailyReturns: number[]): number[] {
  const cumulative: number[] = []
  let value = 1
  for (const dayReturn of dailyReturns) {
    value *= 1 + dayReturn
    cumulative.push(Math.round((value - 1) * 1e8) / 1e8)
  }
  return cumulative
}

/** T..T+4 cumulative truth built from per-day realized returns; undefined when the window is incomplete. */
export function fiveDayTruthWindows(realizedReturns: Array<number | null>): Array<number | undefined> {
  return realizedReturns.map((_, index) => {
    const window = realizedReturns.slice(index, index + 5)
    if (window.length < 5 || window.some((value) => value === null || !Number.isFinite(value))) return undefined
    return (window as number[]).reduce((value, dayReturn) => value * (1 + dayReturn), 1) - 1
  })
}

export function scoreBrier(score: Score | undefined): number | null {
  return score?.scored ? score.brier.multiclass : null
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length)
}
