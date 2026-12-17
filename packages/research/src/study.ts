import { canonicalJson } from '../../contracts/src/index.ts'
import { blockBootstrapCI, meanStatistic } from '../../engine/src/blockBootstrap.ts'
import { day, instant, sha256 } from './validation.ts'

/** One instrument, one predeclared endpoint and one candidate; v1 is development only. */
export interface StudyProtocol {
  schemaVersion: 1
  trainingStart: string // inclusive earliest training feature date
  evaluation: { start: string; end: string } // inclusive decision dates
  minTrain: number
  ridge: number
  delta: number
  bootstrap: { blockLengths: number[]; replicates: number; seed: number }
  minPaired: number
  minCoverage: number
  /** Practical design alternative, in absolute Brier improvement (> delta). */
  designAlternative: number
}
export interface DayBar {
  tradeDate: string
  open: number
  close: number
  availableAt: string
  isTradable: boolean | null
}
interface Target {
  decisionDate: string
  decisionAt: string
  targetDate: string
  targetStart: string
  targetEnd: string
  calendarId: 'SSE'
}
interface Label {
  outcome: 0 | 1
  labelAvailableAt: number
}
interface TrainingExample extends Target, Label {
  x: number
  featureAvailableAt: number
}
interface PredictionInput extends Target {
  x: number
  featureAvailableAt: number
  training: readonly TrainingExample[]
}
export interface FrozenPrediction extends Target {
  trainCount: number
  baseline: number
  candidate: number
  inputHash: string
  fallback: 'insufficient-training' | 'degenerate-training' | 'fit-failed' | null
}
type Reason = 'missing-target-session' | 'unavailable-decision-bar' | 'missing-outcome' | 'invalid-outcome'
interface Exclusion { decisionDate: string; targetDate: string | null; reason: Reason }
interface FrozenStudy { plannedCount: number; predictions: FrozenPrediction[]; exclusions: Exclusion[] }
interface Pair extends FrozenPrediction { label: 0 | 1; labelAvailableAt: string }
interface PairedStudy { plannedCount: number; rows: Pair[]; exclusions: Exclusion[] }

const MODEL = '510300-oc-ridge-logit-1'
const clock = (date: string, hhmm: string) => `${date}T${hhmm}:00+08:00`
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x))
const hasPrice = (bar: DayBar | undefined): bar is DayBar => !!bar && bar.isTradable === true &&
  bar.open > 0 && bar.close > 0 && Number.isFinite(bar.open) && Number.isFinite(bar.close)
const logReturn = (bar: DayBar) => Math.log(bar.close) - Math.log(bar.open)

function featureAt(bar: DayBar | undefined, decisionAt: string) {
  if (!hasPrice(bar)) return null
  const available = instant(bar.availableAt)
  if (available < instant(clock(bar.tradeDate, '15:00')) || available > instant(decisionAt)) return null
  return { x: logReturn(bar), featureAvailableAt: available }
}

function labelAt(bar: DayBar | undefined, target: Target): Label | null {
  if (!hasPrice(bar) || bar.tradeDate !== target.targetDate) return null
  const labelAvailableAt = instant(bar.availableAt)
  if (labelAvailableAt < instant(target.targetEnd)) return null
  return { outcome: bar.close > bar.open ? 1 : 0, labelAvailableAt }
}

function targetAt(decisionDate: string, targetDate: string): Target {
  return {
    decisionDate, decisionAt: clock(decisionDate, '15:30'),
    targetDate, targetStart: clock(targetDate, '09:30'), targetEnd: clock(targetDate, '15:00'), calendarId: 'SSE',
  }
}

/** Fixed, damped Newton fit for a single standardized feature + unpenalized intercept. */
function ridgeLogistic(training: readonly TrainingExample[], mean: number, sd: number,
  baseline: number, ridge: number, predictionX: number): number | null {
  const rows = training.map(row => [(row.x - mean) / sd, row.outcome] as const)
  const z = (predictionX - mean) / sd
  let a = Math.log(baseline / (1 - baseline))
  let b = 0
  const n = rows.length
  const objective = (intercept: number, slope: number) =>
    rows.reduce((sum, [x, y]) => {
      const v = intercept + slope * x
      return sum + Math.max(v, 0) - y * v + Math.log1p(Math.exp(-Math.abs(v)))
    }, 0) / n + ridge * slope ** 2 / 2
  for (let iter = 0; iter < 50; iter++) {
    let g0 = 0, g1 = ridge * b, h00 = 0, h01 = 0, h11 = ridge
    for (const [x, y] of rows) {
      const p = sigmoid(a + b * x)
      const err = (p - y) / n
      const w = p * (1 - p) / n
      g0 += err; g1 += err * x; h00 += w; h01 += w * x; h11 += w * x * x
    }
    if (Math.max(Math.abs(g0), Math.abs(g1)) < 1e-9) return sigmoid(a + b * z)
    const det = h00 * h11 - h01 ** 2
    if (!(det > 0)) return null
    const da = (h11 * g0 - h01 * g1) / det
    const db = (h00 * g1 - h01 * g0) / det
    const loss = objective(a, b)
    let step = 1
    while (step >= 2 ** -24 && !(objective(a - step * da, b - step * db) < loss)) step /= 2
    if (step < 2 ** -24) return Math.max(Math.abs(g0), Math.abs(g1)) < 1e-7 ? sigmoid(a + b * z) : null
    a -= step * da
    b -= step * db
  }
  return null
}

function predict(input: PredictionInput, protocol: StudyProtocol): FrozenPrediction {
  const { training, x, featureAvailableAt, ...target } = input
  const trainCount = training.length
  const up = training.reduce((sum, row) => sum + row.outcome, 0)
  const baseline = (up + 1) / (trainCount + 2)
  const mean = trainCount > 0 ? training.reduce((sum, row) => sum + row.x, 0) / trainCount : 0
  const sd = trainCount > 0 ? Math.sqrt(training.reduce((sum, row) => sum + (row.x - mean) ** 2, 0) / trainCount) : 0
  let fallback: FrozenPrediction['fallback'] = null
  let candidate = baseline
  if (trainCount < protocol.minTrain) fallback = 'insufficient-training'
  else if (up === 0 || up === trainCount || !(sd > 1e-12)) fallback = 'degenerate-training'
  else {
    const fit = ridgeLogistic(training, mean, sd, baseline, protocol.ridge, x)
    if (fit === null || !Number.isFinite(fit)) fallback = 'fit-failed'
    else candidate = fit
  }
  const inputHash = sha256(canonicalJson({
    model: MODEL, ridge: protocol.ridge, minTrain: protocol.minTrain, ...target, x, featureAvailableAt, training,
  }))
  return { ...target, trainCount, baseline, candidate, inputHash, fallback }
}

/** Project verified, sorted history for both the forecast input and its cache identity. */
export function forecastView(protocol: StudyProtocol, sessions: readonly string[], bars: readonly DayBar[]) {
  const { trainingStart, evaluation } = protocol
  const inWindow = (date: string) => date >= trainingStart && date <= evaluation.end
  const visibleSessions = sessions.filter(inWindow)
  const nextSession = sessions.find(date => date > evaluation.end)
  if (nextSession) visibleSessions.push(nextSession)
  return { sessions: visibleSessions, bars: bars.filter(row => inWindow(row.tradeDate)) }
}

/** Issue one walk-forward forecast per decision. The predictor receives only per-cutoff projections. */
export function forecast(protocol: StudyProtocol, sessions: readonly string[], bars: readonly DayBar[]): FrozenStudy {
  const byDate = new Map<string, DayBar>()
  for (const bar of bars) {
    if (byDate.has(bar.tradeDate)) throw new Error(`duplicate bar: ${bar.tradeDate}`)
    byDate.set(bar.tradeDate, bar)
  }
  const result: FrozenStudy = { plannedCount: 0, predictions: [], exclusions: [] }
  const past: TrainingExample[] = []
  let previous: Target | undefined
  let previousFeature: ReturnType<typeof featureAt> = null
  for (let i = 0; i < sessions.length; i++) {
    const decisionDate = sessions[i]!
    day(decisionDate)
    if (i > 0 && decisionDate <= sessions[i - 1]!) throw new Error('sessions must be sorted and unique')
    if (decisionDate > protocol.evaluation.end) break
    if (decisionDate < protocol.trainingStart) continue
    const targetDate = sessions[i + 1]
    const enabled = decisionDate >= protocol.evaluation.start
    // The current day may serve as a label for the *previous* feature row. A
    // later target is never read here; immature labels are filtered by each cutoff.
    if (previous && previousFeature) {
      const label = labelAt(byDate.get(decisionDate), previous)
      if (label) past.push({ ...previous, ...previousFeature, ...label })
    }
    const feature = featureAt(byDate.get(decisionDate), clock(decisionDate, '15:30'))
    const target = targetDate ? targetAt(decisionDate, targetDate) : undefined
    if (enabled) {
      result.plannedCount++
      if (!target) result.exclusions.push({ decisionDate, targetDate: null, reason: 'missing-target-session' })
      else if (!feature) result.exclusions.push({ decisionDate, targetDate: target.targetDate, reason: 'unavailable-decision-bar' })
      else {
        const cutoff = instant(target.decisionAt)
        const training = past.filter(row => row.labelAvailableAt <= cutoff && instant(row.targetEnd) <= cutoff)
        result.predictions.push(predict({ ...target, ...feature, training }, protocol))
      }
    }
    previous = target
    previousFeature = feature
  }
  return result
}

export function settle(frozen: FrozenStudy, readOutcome: (tradeDate: string) => DayBar | undefined): PairedStudy {
  const rows: Pair[] = []
  const exclusions = [...frozen.exclusions]
  for (const prediction of frozen.predictions) {
    const row = readOutcome(prediction.targetDate)
    const label = labelAt(row, prediction)
    if (!label) exclusions.push({ decisionDate: prediction.decisionDate, targetDate: prediction.targetDate,
      reason: row ? 'invalid-outcome' : 'missing-outcome' })
    else rows.push({ ...prediction, label: label.outcome, labelAvailableAt: row!.availableAt })
  }
  return { plannedCount: frozen.plannedCount, rows, exclusions }
}

function sd(values: readonly number[]): number {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, values.length - 1))
}

export function evaluate(protocol: StudyProtocol, study: PairedStudy) {
  const seen = new Set<string>()
  const rows = study.rows.map(row => {
    if (seen.has(row.targetDate) || ![row.baseline, row.candidate].every(p => Number.isFinite(p) && p >= 0 && p <= 1))
      throw new Error('invalid or duplicate paired observation')
    seen.add(row.targetDate)
    const baselineLoss = (row.baseline - row.label) ** 2
    const candidateLoss = (row.candidate - row.label) ** 2
    return { ...row, baselineLoss, candidateLoss, delta: candidateLoss - baselineLoss }
  })
  const pairedCount = rows.length
  const coverage = study.plannedCount > 0 ? pairedCount / study.plannedCount : 0
  const differences = rows.map(row => row.delta)
  const pairedMean = (xs: number[]) => xs.length > 0 ? meanStatistic(xs) : null
  const report = {
    plannedCount: study.plannedCount, pairedCount, coverage, rows, exclusions: study.exclusions,
    baselineBrier: pairedMean(rows.map(row => row.baselineLoss)),
    candidateBrier: pairedMean(rows.map(row => row.candidateLoss)),
    delta: pairedMean(differences), practicalThreshold: protocol.delta,
    fallbackCount: rows.filter(row => row.fallback !== null).length,
  }
  const unavailable = (reason: string) => ({ ...report, reason, intervals: [], uncertainty: null, mde: null,
    mdeReason: reason, powerQualified: false, verdict: 'insufficient-evidence' as const })
  const { blockLengths, replicates, seed } = protocol.bootstrap
  if (!Array.isArray(blockLengths) || blockLengths.length === 0 || blockLengths.length > 8 ||
      !Array.from(blockLengths).every((length, i) => Number.isSafeInteger(length) && length >= 1 && length <= 200 &&
        (i === 0 || length > blockLengths[i - 1]!)) ||
      !Number.isSafeInteger(replicates) || replicates < 100 || replicates > 5_000 ||
      !Number.isSafeInteger(seed) || seed < 0 || seed > 0xFFFFFFFF) return unavailable('invalid-bootstrap')
  if (pairedCount < protocol.minPaired) return unavailable('insufficient-pairs')
  if (coverage < protocol.minCoverage) return unavailable('insufficient-coverage')
  if (rows.some((row, i) => i > 0 && rows[i - 1]!.targetDate !== row.decisionDate)) return unavailable('calendar-gap')
  if (report.fallbackCount > 0) return unavailable('candidate-fallback')
  if (Math.max(...blockLengths) * 3 > pairedCount) return unavailable('too-few-blocks')
  // Match the range study's limit for the materialized replicate-index matrix.
  if (replicates * pairedCount > 15_000_000) return unavailable('bootstrap-work-limit')
  const iidStandardError = sd(differences) / Math.sqrt(pairedCount)
  if (!(iidStandardError > 0)) return unavailable('degenerate-differences')

  const intervals = blockLengths.map(blockMean => {
    const { lower, upper, level, replicates: draws, samples } = blockBootstrapCI(differences, meanStatistic,
      { blockMean, method: 'moving', n: replicates, level: 0.95, seed })
    return { lower, upper, level, blockLength: blockMean, replicates: draws, standardError: sd(samples) }
  })
  const dependent = intervals.filter(ci => ci.blockLength > 1)
  if (dependent.length === 0) return { ...unavailable('iid-only'), intervals }
  // A period-matched circular block can collapse every replicate to the same
  // mean even when individual differences vary. That is not a decisive CI.
  if (dependent.some(ci => !(ci.upper > ci.lower))) return { ...unavailable('collapsed-bootstrap-interval'), intervals }
  // Guard against buying effective observations from a noisy negative-correlation estimate.
  const standardError = Math.max(iidStandardError, ...dependent.map(ci => ci.standardError))
  const effectivePairedCount = Math.min(pairedCount, pairedCount * (iidStandardError / standardError) ** 2)
  const uncertainty = { iidStandardError, standardError, effectivePairedCount }
  // Approximate 80% power resolution only (normal approximation at the practical threshold).
  const mde = protocol.delta + 2.802 * standardError
  if (effectivePairedCount < protocol.minPaired) return { ...unavailable('insufficient-effective-pairs'),
    intervals, uncertainty, mde, mdeReason: null }

  const verdict = dependent.every(ci => ci.upper < -protocol.delta) ? 'met'
    : dependent.every(ci => ci.lower > -protocol.delta) ? 'not-met' : 'insufficient-evidence'
  return { ...report, intervals, uncertainty, mde, mdeReason: null, powerQualified: mde <= protocol.designAlternative,
    reason: verdict === 'insufficient-evidence' ? 'interval-overlaps-threshold' : null, verdict }
}
