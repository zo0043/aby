/**
 * Stylized facts of the 510300 5-minute snapshot bars — READ-ONLY.
 *
 * Reads `data/snapshots/<date>/{baseline,sealed}` and prints a table to stdout.
 * It never opens a write handle: no file under data/ (or anywhere else) is
 * created, modified or deleted by this script. Numbers are fixture/observed
 * snapshot data for local research only — not investment advice.
 *
 * Per day (using the day's OWN sealed outcome bars):
 *   AC1              lag-1 autocorrelation of 5-minute log returns
 *   mean|r|, sd      in bp; the shape ratio mean|r|/sd is the (degenerate)
 *                    legacy DS-3 "coefficient" — printed to show it is a
 *                    distribution constant, not a liquidity measure
 *   gap              overnight gap in bp: log(first open / prior close)
 *   gap share        gap² / (gap² + Σ within-day 5-min r²) — the share of daily
 *                    variance that happens before the open
 *   Amihud           mean(|r|/amount)×1e6, units bps per 1e6 CNY traded
 *   √β, r², n        square-root impact elasticity with day-demeaning (for a
 *                    single day this is that day's own within-day slope)
 *   vol↔|r|          Pearson correlation of (V/V̄)^0.5 with |r|
 *   calib            which path `calibrateImpact` would take for that day
 *
 * Pooled rows aggregate every day: AC1 and the √-elasticity are pooled with the
 * SAME day-demeaning the estimator uses (plus the naive pooled slope alongside,
 * so the difference is visible), Amihud and gap share are n-weighted means.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Bar } from '@aby/contracts'
import { calibrateImpact, estimateAmihud, estimateShape, estimateSqrtImpact } from '../packages/engine/src/impact.ts'

const SNAPSHOT_ROOT = 'data/snapshots'

export interface DayFacts {
  date: string
  bars: number
  /** Lag-1 autocorrelation of 5-minute log returns. NaN when n < 3. */
  ac1: number
  /** Mean |log return| per 5-minute bar, in bp. */
  meanAbsReturnBp: number
  /** Standard deviation of signed 5-minute log returns, in bp. */
  sdReturnBp: number
  /** mean|r|/sd — the retired DS-3 quantity, in its natural units. */
  shape: number
  /** Overnight gap log(firstOpen/priorClose), in bp. */
  overnightGapBp: number
  /** gap² / (gap² + Σ within-day bar r²). */
  gapVarianceShare: number
  /** Amihud illiquidity: bps per 1e6 CNY traded. NaN when refused. */
  amihud: number
  amihudN: number
  /** Within-day √-impact elasticity (|r| per unit sqrt relative volume), ×1e4 (bp). */
  sqrtBetaBp: number
  sqrtSeBp: number
  sqrtR2: number
  sqrtN: number
  /** Pearson correlation of sqrt(V/V̄) with |r|. */
  volumePriceCorr: number
  /** Path `calibrateImpact` takes on this day's bars. */
  calibrationSource: 'sqrt-elasticity' | 'default'
  calibrationCoefficient: number
}

export interface PooledFacts {
  days: number
  observations: number
  ac1: number
  meanAbsReturnBp: number
  sdReturnBp: number
  gapVarianceShare: number
  amihud: number
  sqrtBetaBp: number
  sqrtSeBp: number
  sqrtR2: number
  /** Naive pooled slope (one global volume normalisation, no demeaning), in bp. */
  naivePooledBetaBp: number
  volumePriceCorr: number
  calibratedDays: number
}

// ── reading (read-only) ─────────────────────────────────────────────────────

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf-8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T)
}

/** Snapshot dates that carry both baseline and sealed bars, ascending. */
export function snapshotDates(root = SNAPSHOT_ROOT): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

/**
 * Style facts for one day. `sealedBars` are that day's realised 5-minute bars;
 * `priorClose` is the previous session's close (baseline/daily.jsonl `close`).
 */
export function computeDayFacts(date: string, sealedBars: Bar[], priorClose: number): DayFacts {
  const bars = [...sealedBars].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
  const returns: number[] = []
  for (let index = 1; index < bars.length; index += 1) {
    const previous = bars[index - 1]!.close
    const current = bars[index]!.close
    if (!(previous > 0) || !(current > 0)) continue
    returns.push(Math.log(current / previous))
  }
  const absReturns = returns.map((value) => Math.abs(value))
  const meanAbs = absReturns.length > 0 ? absReturns.reduce((sum, value) => sum + value, 0) / absReturns.length : Number.NaN
  const mean = returns.length > 0 ? returns.reduce((sum, value) => sum + value, 0) / returns.length : Number.NaN
  const sd = returns.length > 1
    ? Math.sqrt(returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / returns.length)
    : Number.NaN

  // AC1: lag-1 Pearson autocorrelation of the 5-minute log returns.
  let ac1 = Number.NaN
  if (returns.length > 2) {
    const numerator = returns.slice(1).reduce((sum, value, index) => sum + (value - mean) * (returns[index]! - mean), 0)
    const denominator = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0)
    ac1 = denominator > 0 ? numerator / denominator : Number.NaN
  }

  const firstOpen = bars[0]?.open ?? Number.NaN
  const gap = priorClose > 0 && firstOpen > 0 ? Math.log(firstOpen / priorClose) : Number.NaN
  const withinDaySumSquares = returns.reduce((sum, value) => sum + value * value, 0)
  const gapSquares = Number.isFinite(gap) ? gap * gap : 0
  const gapVarianceShare = gapSquares + withinDaySumSquares > 0 ? gapSquares / (gapSquares + withinDaySumSquares) : Number.NaN

  const amihudResult = estimateAmihud(bars, date)
  const amihud = 'refused' in amihudResult ? Number.NaN : amihudResult.value
  const amihudN = 'refused' in amihudResult ? 0 : amihudResult.n

  const elasticity = estimateSqrtImpact({ days: [bars], asOf: date })
  const sqrtBeta = 'refused' in elasticity ? Number.NaN : elasticity.beta
  const sqrtSe = 'refused' in elasticity ? Number.NaN : elasticity.se
  const sqrtR2 = 'refused' in elasticity ? Number.NaN : elasticity.r2
  const sqrtN = 'refused' in elasticity ? elasticity.n : elasticity.n

  const shapeEstimate = estimateShape(bars, date)

  // Pearson correlation of sqrt(V/V̄) with |r| — per-day normalised.
  const volumePriceCorr = (() => {
    const x: number[] = []
    const y: number[] = []
    const regressed = bars.slice(1)
    const meanVolume = regressed.length > 0 ? regressed.reduce((sum, bar) => sum + bar.volume, 0) / regressed.length : 0
    if (!(meanVolume > 0)) return Number.NaN
    for (let index = 1; index < bars.length; index += 1) {
      const logReturn = Math.log(bars[index]!.close / bars[index - 1]!.close)
      if (!Number.isFinite(logReturn)) continue
      x.push(Math.sqrt(bars[index]!.volume / meanVolume))
      y.push(Math.abs(logReturn))
    }
    if (x.length < 3) return Number.NaN
    const mx = x.reduce((sum, value) => sum + value, 0) / x.length
    const my = y.reduce((sum, value) => sum + value, 0) / y.length
    const sxx = x.reduce((sum, value) => sum + (value - mx) ** 2, 0)
    const syy = y.reduce((sum, value) => sum + (value - my) ** 2, 0)
    if (!(sxx > 0) || !(syy > 0)) return Number.NaN
    const sxy = x.reduce((sum, value, index) => sum + (value - mx) * (y[index]! - my), 0)
    return sxy / Math.sqrt(sxx * syy)
  })()

  const calibration = calibrateImpact(bars, date)

  return {
    date,
    bars: bars.length,
    ac1,
    meanAbsReturnBp: meanAbs * 1e4,
    sdReturnBp: sd * 1e4,
    shape: shapeEstimate?.shape ?? Number.NaN,
    overnightGapBp: gap * 1e4,
    gapVarianceShare,
    amihud,
    amihudN,
    sqrtBetaBp: sqrtBeta * 1e4,
    sqrtSeBp: sqrtSe * 1e4,
    sqrtR2,
    sqrtN,
    volumePriceCorr,
    calibrationSource: calibration.source === 'sqrt-elasticity' ? 'sqrt-elasticity' : 'default',
    calibrationCoefficient: calibration.coefficient,
  }
}

/** Aggregate the per-day rows into the pooled rows the table ends with. */
export function computePooled(days: DayFacts[], daysBars: Bar[][]): PooledFacts {
  const usable = days.filter((day) => Number.isFinite(day.meanAbsReturnBp))
  const observations = usable.reduce((sum, day) => sum + Math.max(0, day.bars - 1), 0)
  const weight = (day: DayFacts) => Math.max(0, day.bars - 1)
  const weighted = (pick: (day: DayFacts) => number) => {
    const total = usable.reduce((sum, day) => sum + weight(day), 0)
    if (total === 0) return Number.NaN
    return usable.reduce((sum, day) => sum + (Number.isFinite(pick(day)) ? pick(day) * weight(day) : 0), 0) / total
  }
  const elasticity = estimateSqrtImpact({ days: daysBars, asOf: 'pooled' })
  const demeaned = 'refused' in elasticity ? Number.NaN : elasticity.beta
  const naive = 'refused' in elasticity ? Number.NaN : elasticity.pooledBeta
  const ac1s = usable.map((day) => day.ac1).filter((value) => Number.isFinite(value))
  return {
    days: usable.length,
    observations,
    // Pooled AC1 = mean of the per-day estimates, weighted by that day's pairs.
    ac1: weighted((day) => day.ac1),
    meanAbsReturnBp: weighted((day) => day.meanAbsReturnBp),
    sdReturnBp: weighted((day) => day.sdReturnBp),
    gapVarianceShare: weighted((day) => day.gapVarianceShare),
    amihud: weighted((day) => day.amihud),
    sqrtBetaBp: demeaned * 1e4,
    sqrtSeBp: ('refused' in elasticity ? Number.NaN : elasticity.se) * 1e4,
    sqrtR2: 'refused' in elasticity ? Number.NaN : elasticity.r2,
    naivePooledBetaBp: naive * 1e4,
    volumePriceCorr: weighted((day) => day.volumePriceCorr),
    calibratedDays: usable.filter((day) => day.calibrationSource === 'sqrt-elasticity').length,
  }
}

// ── rendering ───────────────────────────────────────────────────────────────

function format(value: number, digits = 2, width = 9): string {
  if (!Number.isFinite(value)) return '—'.padStart(width)
  return value.toFixed(digits).padStart(width)
}

export function renderTable(days: DayFacts[], pooled: PooledFacts): string {
  const header = [
    'date'.padEnd(12),
    'bars'.padStart(5),
    'AC1'.padStart(9),
    'mean|r|bp'.padStart(10),
    'sd bp'.padStart(9),
    'shape'.padStart(7),
    'gap bp'.padStart(9),
    'gap%var'.padStart(8),
    'amihud'.padStart(11),
    'amihud n'.padStart(9),
    'sqrt b*'.padStart(9),
    'se*'.padStart(7),
    'r²'.padStart(6),
    'n'.padStart(4),
    'vol↔|r|'.padStart(9),
    'calib'.padStart(13),
    'coef'.padStart(7),
  ].join(' ')
  const rows = days.map((day) => [
    day.date.padEnd(12),
    String(day.bars).padStart(5),
    format(day.ac1, 3),
    format(day.meanAbsReturnBp, 2, 10),
    format(day.sdReturnBp, 2),
    format(day.shape, 3, 7),
    format(day.overnightGapBp, 1),
    Number.isFinite(day.gapVarianceShare) ? `${(day.gapVarianceShare * 100).toFixed(1)}%`.padStart(8) : '—'.padStart(8),
    format(day.amihud, 3, 11),
    String(day.amihudN).padStart(9),
    format(day.sqrtBetaBp, 2),
    format(day.sqrtSeBp, 2, 7),
    format(day.sqrtR2, 3, 6),
    String(day.sqrtN).padStart(4),
    format(day.volumePriceCorr, 3),
    day.calibrationSource.padStart(13),
    format(day.calibrationCoefficient, 3, 7),
  ].join(' '))
  const pooledRow = [
    'POOLED'.padEnd(12),
    String(pooled.observations).padStart(5),
    format(pooled.ac1, 3),
    format(pooled.meanAbsReturnBp, 2, 10),
    format(pooled.sdReturnBp, 2),
    '—'.padStart(7),
    '—'.padStart(9),
    `${(pooled.gapVarianceShare * 100).toFixed(1)}%`.padStart(8),
    format(pooled.amihud, 3, 11),
    '—'.padStart(9),
    format(pooled.sqrtBetaBp, 2),
    format(pooled.sqrtSeBp, 2, 7),
    format(pooled.sqrtR2, 3, 6),
    String(pooled.observations).padStart(4),
    format(pooled.volumePriceCorr, 3),
    `calib ${pooled.calibratedDays}/${pooled.days}`.padStart(13),
    '—'.padStart(7),
  ].join(' ')
  const naiveRow = [
    'NAIVE POOL'.padEnd(12),
    '—'.padStart(5),
    '—'.padStart(9),
    '—'.padStart(10),
    '—'.padStart(9),
    '—'.padStart(7),
    '—'.padStart(9),
    '—'.padStart(8),
    '—'.padStart(11),
    '—'.padStart(9),
    format(pooled.naivePooledBetaBp, 2),
    '—'.padStart(7),
    '—'.padStart(6),
    String(pooled.observations).padStart(4),
    '—'.padStart(9),
    'no demeaning'.padStart(13),
    '—'.padStart(7),
  ].join(' ')
  return [header, ...rows, pooledRow, naiveRow].join('\n')
}

// ── main ────────────────────────────────────────────────────────────────────

export interface StylizedFactsReport {
  days: DayFacts[]
  pooled: PooledFacts
  skipped: Array<{ date: string; reason: string }>
}

/** Read every snapshot under `root` and compute the facts. Read-only. */
export function buildReport(root = SNAPSHOT_ROOT): StylizedFactsReport {
  const days: DayFacts[] = []
  const skipped: Array<{ date: string; reason: string }> = []
  const barsByDate: Array<{ date: string; bars: Bar[] }> = []
  for (const date of snapshotDates(root)) {
    const snapshotDir = join(root, date)
    const sealed = readJsonl<Bar>(join(snapshotDir, 'sealed/outcome_bars_5m.jsonl'))
    const daily = readJsonl<{ tradeDate: string; close: number }>(join(snapshotDir, 'baseline/daily.jsonl'))
    if (sealed.length < 2) {
      skipped.push({ date, reason: 'sealed/outcome_bars_5m.jsonl missing or too short' })
      continue
    }
    if (daily.length === 0 || !(daily[daily.length - 1]!.close > 0)) {
      skipped.push({ date, reason: 'baseline/daily.jsonl missing prior close' })
      continue
    }
    days.push(computeDayFacts(date, sealed, daily[daily.length - 1]!.close))
    barsByDate.push({ date, bars: sealed })
  }
  return { days, pooled: computePooled(days, barsByDate.map((entry) => entry.bars)), skipped }
}

function main(): void {
  const report = buildReport()
  const out: string[] = []
  out.push('510300 5-minute stylized facts — READ-ONLY (writes nothing; stdout only)')
  out.push(`source: ${SNAPSHOT_ROOT}/*/sealed/outcome_bars_5m.jsonl + baseline/daily.jsonl  |  snapshot data (fixture/observed), not investment advice`)
  out.push(`days: ${report.days.length}  observations: ${report.pooled.observations}`)
  for (const skip of report.skipped) out.push(`skipped ${skip.date}: ${skip.reason}`)
  out.push('')
  out.push(renderTable(report.days, report.pooled))
  out.push('')
  out.push('legend: AC1 = lag-1 autocorr of 5m log returns (5m AC1 ≈ -0.12 is the microstructure signature,')
  out.push('        NOT an inefficiency). gap%var = overnight gap² share of daily variance (gap²+Σr²).')
  out.push('        amihud = mean(|r|/amount)×1e12, units bps of |return| per 1e8 CNY (亿元) traded; "amihud n" = pairs used.')
  out.push('        sqrt b* = within-day-demeaned sqrt-impact elasticity ×1e4 (bp per unit sqrt(V/V̄)); se* = its OLS se.')
  out.push('        shape = mean|r|/sd(signed r): the RETIRED DS-3 "coefficient". ~0.798 ≈ √(2/π) for near-normal')
  out.push('        returns, so it measures the return DISTRIBUTION, not liquidity — that is why it was retired.')
  out.push('        calib = path calibrateImpact takes for that day (sqrt-elasticity = honest, in-band; default = 1.5 fallback).')
  out.push('        NAIVE POOL = pooled slope with one global volume normalisation and NO day-demeaning (the trap).')
  console.log(out.join('\n'))
}

const invokedDirectly = process.argv[1] !== undefined && /stylized-facts\.(ts|js|mts|cts)$/.test(process.argv[1])
if (invokedDirectly) main()