import { blockBootstrapCI, meanStatistic } from '../../engine/src/blockBootstrap.ts'
import type { DayBar } from './study.ts'
import { day, instant, keys, numberBetween, object, window } from './validation.ts'

export interface RangeProtocol {
  schemaVersion: 1
  trainingStart: string
  /** Inclusive decision dates, not target dates. */
  evaluation: { start: string; end: string }
  lambda: number
  sigmaFloor: number
  minHistory: number
  minPaired: number
  minCoverage: number
  /** Smallest practically useful CRPS reduction, in return units. */
  delta: number
  bootstrap: { blockLengths: number[]; replicates: number; seed: number }
}

export function parseRangeProtocol(value: unknown): RangeProtocol {
  const p = object(value, 'range protocol')
  keys(p, ['schemaVersion', 'trainingStart', 'evaluation', 'lambda', 'sigmaFloor', 'minHistory',
    'minPaired', 'minCoverage', 'delta', 'bootstrap'], 'range protocol')
  if (p.schemaVersion !== 1) throw new Error('unsupported range protocol schema')
  const trainingStart = day(p.trainingStart)
  const evaluation = window(p.evaluation, 'evaluation')
  if (trainingStart >= evaluation.start) throw new Error('training start must precede evaluation')
  const bootstrap = object(p.bootstrap, 'bootstrap')
  keys(bootstrap, ['blockLengths', 'replicates', 'seed'], 'bootstrap')
  if (!Array.isArray(bootstrap.blockLengths) || bootstrap.blockLengths.length < 1 || bootstrap.blockLengths.length > 4)
    throw new Error('expected one to four non-IID bootstrap block lengths')
  const blockLengths = Array.from(bootstrap.blockLengths, n => numberBetween(n, 2, 200, 'block length', true))
  if (blockLengths.some((n, i) => i > 0 && blockLengths[i - 1]! >= n)) throw new Error('bootstrap block lengths must increase')
  return { schemaVersion: 1, trainingStart, evaluation,
    lambda: numberBetween(p.lambda, 0.01, 0.9999, 'EWMA lambda'),
    sigmaFloor: numberBetween(p.sigmaFloor, 1e-8, 0.1, 'EWMA sigma floor'),
    minHistory: numberBetween(p.minHistory, 4, 20_000, 'minimum history', true),
    minPaired: numberBetween(p.minPaired, 6, 20_000, 'minimum paired sessions', true),
    minCoverage: numberBetween(p.minCoverage, Number.EPSILON, 1, 'minimum paired coverage'),
    delta: numberBetween(p.delta, Number.EPSILON, 1, 'practical threshold'),
    bootstrap: { blockLengths, replicates: numberBetween(bootstrap.replicates, 100, 5000, 'replicates', true),
      seed: numberBetween(bootstrap.seed, 0, 0xFFFFFFFF, 'bootstrap seed', true) } }
}

interface Target {
  decisionDate: string
  decisionAt: string
  targetDate: string
  targetStart: string
  targetEnd: string
}
type Exclusion = { decisionDate: string; targetDate: string | null; reason:
  'missing-target-session' | 'insufficient-history' | 'missing-outcome' | 'invalid-outcome' }
interface RangePlan extends Target {
  historyCount: number
  innovationCount: number
  ewmaMean: number
  ewmaSigma: number
}
interface FrozenRange {
  plannedCount: number
  plans: RangePlan[]
  /** A plan sees only the stated prefixes, never later observations. */
  historyReturns: number[]
  innovations: number[]
  exclusions: Exclusion[]
}
interface RangeLoss {
  crps: number
  interval: { lower: number; upper: number }
  width: number
  covered: boolean
}
interface Pair extends RangePlan {
  realizedReturn: number
  labelAvailableAt: string
  extreme: boolean
  baseline: RangeLoss
  challenger: RangeLoss
  delta: number
}
interface PairedRange { plannedCount: number; rows: Pair[]; exclusions: Exclusion[] }

const clock = (date: string, time: string) => `${date}T${time}:00+08:00`

function returnOf(row: DayBar | undefined, date: string): { value: number; available: number } | null {
  if (!row || row.tradeDate !== date || row.isTradable !== true ||
    !Number.isFinite(row.open) || row.open <= 0 || !Number.isFinite(row.close) || row.close <= 0) return null
  let available = Number.NaN
  try { available = instant(row.availableAt) } catch { return null }
  const value = row.close / row.open - 1
  // Finite and well inside numeric range even when squared and rescaled.
  return available >= instant(clock(date, '15:00')) && Number.isFinite(value) && Math.abs(value) < 1e70
    ? { value, available } : null
}

/**
 * Forecast the next calendar session using observations only after their close and
 * availability. EWMA updates on arrival order (session order on ties); missing
 * observations do not generate synthetic zero returns or decay steps.
 */
export function forecastRange(raw: RangeProtocol, sessions: readonly string[], bars: readonly DayBar[]): FrozenRange {
  const p = parseRangeProtocol(raw)
  for (const date of sessions) day(date)
  const scope = sessions.filter(date => date >= p.trainingStart && date <= p.evaluation.end)
  const next = sessions.find(date => date > p.evaluation.end)
  if (next) scope.push(next)
  const seen = new Set<string>()
  for (let i = 0; i < sessions.length; i++) {
    const date = sessions[i]!
    if (seen.has(date) || (i > 0 && sessions[i - 1]! >= date)) throw new Error('sessions must be sorted and unique')
    seen.add(date)
  }
  const due = new Set(scope.filter(date => date <= p.evaluation.end))
  const seenBars = new Set<string>()
  const events = bars.flatMap(row => {
    if (!due.has(row.tradeDate)) return []
    if (seenBars.has(row.tradeDate)) throw new Error(`duplicate daily bar: ${row.tradeDate}`)
    seenBars.add(row.tradeDate)
    const entry = returnOf(row, row.tradeDate)
    return entry ? [{ ...entry, date: row.tradeDate }] : []
  }).sort((a, b) => a.available - b.available || a.date.localeCompare(b.date))
  const frozen: FrozenRange = { plannedCount: 0, plans: [], historyReturns: [], innovations: [], exclusions: [] }
  let eventAt = 0, mean = 0, variance = 0
  const sigma = () => Math.max(Math.sqrt(variance), p.sigmaFloor)
  function update(y: number) {
    const past = frozen.historyReturns
    if (past.length === 1) {
      mean = (past[0]! + y) / 2
      variance = ((y - past[0]!) / 2) ** 2
    } else if (past.length >= 2) {
      const error = y - mean
      // Use the previous state's scale; a return must not standardize itself.
      frozen.innovations.push(error / sigma())
      mean += (1 - p.lambda) * error
      variance = p.lambda * variance + (1 - p.lambda) * error ** 2
    }
    past.push(y)
  }

  for (let i = 0; i < scope.length; i++) {
    const decisionDate = scope[i]!
    if (decisionDate < p.evaluation.start || decisionDate > p.evaluation.end) continue
    const decisionAt = clock(decisionDate, '15:30')
    const cutoff = instant(decisionAt)
    while (eventAt < events.length && events[eventAt]!.available <= cutoff) update(events[eventAt++]!.value)
    const targetDate = scope[i + 1]
    frozen.plannedCount++
    if (!targetDate) frozen.exclusions.push({ decisionDate, targetDate: null, reason: 'missing-target-session' })
    else if (frozen.historyReturns.length < p.minHistory)
      frozen.exclusions.push({ decisionDate, targetDate, reason: 'insufficient-history' })
    else frozen.plans.push({ decisionDate, decisionAt, targetDate, targetStart: clock(targetDate, '09:30'), targetEnd: clock(targetDate, '15:00'),
      historyCount: frozen.historyReturns.length, innovationCount: frozen.innovations.length, ewmaMean: mean, ewmaSigma: sigma() })
  }
  return frozen
}

const sorted = (xs: readonly number[]) => [...xs].sort((a, b) => a - b)

function sortedCrps(sample: readonly number[], y: number): number {
  const n = sample.length
  let error = 0
  let spread = 0
  // Anchor deviations to the first atom for a stable sum in the pairwise-distance term.
  for (let i = 0; i < n; i++) {
    const x = sample[i]!
    error += Math.abs(x - y)
    spread += (2 * i - n + 1) * (x - sample[0]!)
  }
  return Math.max(0, error / n - spread / (n * n))
}

/** CRPS of the issued empirical CDF (equal atom weights, not fair-ensemble CRPS). */
export function empiricalCrps(sample: readonly number[], y: number): number {
  if (sample.length === 0 || !Number.isFinite(y) || !sample.every(Number.isFinite)) throw new Error('invalid CRPS input')
  const value = sortedCrps(sorted(sample), y)
  if (!Number.isFinite(value)) throw new Error('invalid CRPS input')
  return value
}

// Generalized inverse of the empirical CDF; no interpolation past sample support.
const quantile = (ordered: readonly number[], p: number) => ordered[Math.ceil(ordered.length * p) - 1]!
function score(ordered: readonly number[], y: number): RangeLoss {
  const lower = quantile(ordered, 0.1)
  const upper = quantile(ordered, 0.9)
  return { crps: sortedCrps(ordered, y), interval: { lower, upper }, width: upper - lower, covered: lower <= y && y <= upper }
}

export function settleRange(frozen: FrozenRange, readOutcome: (tradeDate: string) => DayBar | undefined): PairedRange {
  const rows: Pair[] = []
  const exclusions = [...frozen.exclusions]
  for (const plan of frozen.plans) {
    const bar = readOutcome(plan.targetDate)
    const outcome = returnOf(bar, plan.targetDate)
    if (!bar || !outcome) {
      exclusions.push({ decisionDate: plan.decisionDate, targetDate: plan.targetDate, reason: bar ? 'invalid-outcome' : 'missing-outcome' })
      continue
    }
    const history = frozen.historyReturns.slice(0, plan.historyCount)
    const baseline = score(sorted(history), outcome.value)
    const challenger = score(sorted(frozen.innovations.slice(0, plan.innovationCount)
      .map(z => Math.max(-1, plan.ewmaMean + plan.ewmaSigma * z))), outcome.value)
    const extreme = Math.abs(outcome.value) > quantile(sorted(history.map(Math.abs)), 0.9)
    rows.push({ ...plan, realizedReturn: outcome.value, labelAvailableAt: bar.availableAt,
      extreme, baseline, challenger, delta: challenger.crps - baseline.crps })
  }
  return { plannedCount: frozen.plannedCount, rows, exclusions }
}

const average = (xs: readonly number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length
const sd = (xs: readonly number[]) => {
  const mean = average(xs)
  return Math.sqrt(xs.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (xs.length - 1))
}
function summarize(rows: readonly Pair[], arm: 'baseline' | 'challenger') {
  if (!rows.length) return null
  return {
    crps: average(rows.map(row => row[arm].crps)),
    intervalCoverage: average(rows.map(row => Number(row[arm].covered))),
    meanWidth: average(rows.map(row => row[arm].width)),
  }
}

export function evaluateRange(raw: RangeProtocol, paired: PairedRange) {
  const p = parseRangeProtocol(raw)
  const { rows, plannedCount, exclusions } = paired
  const pairedCount = rows.length
  const coverage = plannedCount > 0 ? pairedCount / plannedCount : 0
  const differences = rows.map(row => row.delta)
  const tail = rows.filter(row => row.extreme)
  const result = { plannedCount, pairedCount, coverage, exclusions, rows, nominalIntervalCoverage: 0.8,
    baseline: summarize(rows, 'baseline'), challenger: summarize(rows, 'challenger'),
    extreme: { count: tail.length, baseline: summarize(tail, 'baseline'), challenger: summarize(tail, 'challenger') },
    delta: pairedCount > 0 ? average(differences) : null, practicalThreshold: p.delta }
  const insufficient = (reason: string) => ({ ...result, verdict: 'insufficient-evidence' as const,
    reason, intervals: [], effectivePairedCount: null })
  if (pairedCount < p.minPaired) return insufficient('insufficient-pairs')
  if (coverage < p.minCoverage) return insufficient('insufficient-coverage')
  if (rows.some((row, i) => i > 0 && (row.decisionDate <= rows[i - 1]!.decisionDate || rows[i - 1]!.targetDate !== row.decisionDate)))
    return insufficient('calendar-gap')
  if (p.bootstrap.blockLengths.at(-1)! * 3 > pairedCount) return insufficient('too-few-blocks')
  // The shared bootstrap materializes the whole replicate-index matrix per block length.
  if (p.bootstrap.replicates * pairedCount > 15_000_000) return insufficient('bootstrap-work-limit')
  const iidSe = sd(differences) / Math.sqrt(pairedCount)
  if (!(iidSe > 0) || !Number.isFinite(iidSe)) return insufficient('degenerate-differences')
  const intervals = p.bootstrap.blockLengths.map(blockLength => {
    const { lower, upper, replicates, samples } = blockBootstrapCI(differences, meanStatistic,
      { method: 'moving', blockMean: blockLength, n: p.bootstrap.replicates, seed: p.bootstrap.seed, level: 0.95 })
    return { blockLength, lower, upper, level: 0.95, replicates, standardError: sd(samples) }
  })
  // A period-matched circular block on an alternating series reproduces one identical
  // block mean, so a zero-width percentile interval reflects the construction, not evidence.
  if (intervals.some(interval => !(interval.upper > interval.lower)))
    return { ...insufficient('collapsed-bootstrap-interval'), intervals }
  const conservativeSe = Math.max(iidSe, ...intervals.map(interval => interval.standardError))
  const effectivePairedCount = Math.min(pairedCount, pairedCount * (iidSe / conservativeSe) ** 2)
  if (effectivePairedCount < p.minPaired)
    return { ...insufficient('insufficient-effective-pairs'), intervals, effectivePairedCount }
  const verdict = intervals.every(i => i.upper < -p.delta) ? 'met'
    : intervals.every(i => i.lower > -p.delta) ? 'not-met' : 'insufficient-evidence'
  return { ...result, intervals, effectivePairedCount, verdict,
    reason: verdict === 'insufficient-evidence' ? 'interval-overlaps-threshold' : null }
}
