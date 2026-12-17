/**
 * DS-4: estimate the real four amount-buckets from simulated cohort flows.
 *
 * Model: R_n ≈ P · S_n, where each column of P describes how one cohort's
 * trading is distributed across superLarge/large/medium/small amount tiers.
 * The old one-to-one mapping is M0 (an assertion). M1 fits four diagonal scales;
 * M2 relaxes to a non-negative column-stochastic matrix with projected gradient.
 *
 * Identification boundary: fund-flow buckets are daily, so no intraday mapping
 * is claimed. Too few days, all-null flows, zero simulation days or collinear
 * cohorts degrade honestly instead of producing a fabricated precise matrix.
 */

import type { Cohort } from '@aby/contracts'
import { Rng } from '../rng.ts'

export const COHORT_ORDER: Cohort[] = ['retail', 'hot_money', 'quant', 'institution', 'foreign']
export const BUCKET_ORDER = ['superLarge', 'large', 'medium', 'small'] as const
export type Bucket = typeof BUCKET_ORDER[number]
export type MappingMethod = 'M0_assertion' | 'M1_diagonal' | 'M2_unmixing'

export interface MappingSample {
  date: string
  /** Real bucket net flows in yuan. */
  real: number[]
  /** Simulated cohort net flows in yuan, in COHORT_ORDER. */
  sim: number[]
  /** Real headline net flow in yuan; null when unreadable. */
  mainNetInflow: number | null
}

export interface CohortMappingView {
  date: string
  method: MappingMethod
  windowDays: number
  matrix: Array<{
    cohort: Cohort
    shares: Array<{ bucket: Bucket; value: number; ci: [number, number]; confidence: 'high' | 'medium' | 'low' }>
    columnNote: string | null
  }>
  conditionNumber: number
  diagnostics: {
    identityErrorMax: number | null
    lodoMape: number | null
    residualByBucket: Array<{ bucket: Bucket; mape: number | null }>
    seedSpread: number | null
    /** Median real-gross / simulation-gross; null when scale normalization is off. */
    scaleRatioMedian: number | null
    zeroSimulationDays: number
    nullFlowDays: number
  }
  grade: 'estimation' | 'assertion'
  note: string
  unknowable: string[]
}

export interface MappingOptions {
  /** Cutoff date; samples after it must never enter the fit. */
  asOf?: string
  /** Alternative per-seed matrices, when the caller actually has them. */
  seedMatrices?: number[][][]
  /** Normalize each day's real and simulated gross flows before fitting shares. */
  normalizeScale?: boolean
  bootstrapIterations?: number
  seed?: number
}

const COND_MAX = 50
const BETA_MIN = 0.2
const BETA_MAX = 3
const MAX_ITERS = 1_200
const TOL = 1e-12

function zeros(rows: number, cols: number): number[][] {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => 0))
}

function finiteSample(sample: MappingSample): boolean {
  return sample.real.length === 4 && sample.sim.length === 5
    && sample.real.every(Number.isFinite) && sample.sim.every(Number.isFinite)
    && sample.sim.some((value) => Math.abs(value) > 1e-9)
}

function assertionMatrix(): number[][] {
  const p = zeros(4, 5)
  p[0]![3] = 1 // institution -> superLarge
  p[1]![2] = 1 // quant -> large
  p[2]![1] = 1 // hot_money -> medium
  p[3]![0] = 1 // retail -> small
  return p
}

function diagonalMatrix(samples: MappingSample[]): number[][] {
  const p = zeros(4, 5)
  const pairs: Array<[number, number]> = [[3, 0], [2, 1], [1, 2], [0, 3]]
  for (const [bucket, cohort] of pairs) {
    let numerator = 0
    let denominator = 0
    for (const sample of samples) {
      const s = sample.sim[cohort]!
      numerator += s * sample.real[bucket]!
      denominator += s * s
    }
    const beta = denominator > 0 ? numerator / denominator : 1
    p[bucket]![cohort] = Math.min(BETA_MAX, Math.max(BETA_MIN, beta))
  }
  return p
}

/** Duchi et al. Euclidean projection onto the probability simplex. */
export function projectSimplex(values: number[]): number[] {
  if (values.length === 0) return []
  const sorted = [...values].sort((a, b) => b - a)
  let cumulative = 0
  let rho = -1
  let theta = 0
  for (let index = 0; index < sorted.length; index += 1) {
    cumulative += sorted[index]!
    const candidate = (cumulative - 1) / (index + 1)
    if (sorted[index]! - candidate > 0) {
      rho = index
      theta = candidate
    }
  }
  if (rho < 0) return values.map(() => 1 / values.length)
  return values.map((value) => Math.max(0, value - theta))
}

function normalizeColumns(p: number[][]): number[][] {
  return p.map((row) => [...row]).map((row) => row).map((row, bucket) => row.map((_, cohort) => {
    const sum = p.reduce((total, row) => total + row[cohort]!, 0)
    return sum > 0 ? p[bucket]![cohort]! / sum : 0.25
  }))
}

/** Symmetric eigenvalues via deterministic Jacobi rotations. */
function eigenvalues(matrix: number[][]): number[] {
  const a = matrix.map((row) => [...row])
  const n = a.length
  for (let iteration = 0; iteration < 100; iteration += 1) {
    let p = 0
    let q = 1
    let largest = 0
    for (let row = 0; row < n; row += 1) {
      for (let col = row + 1; col < n; col += 1) {
        const value = Math.abs(a[row]![col]!)
        if (value > largest) {
          largest = value
          p = row
          q = col
        }
      }
    }
    if (largest < 1e-12) break
    const phi = 0.5 * Math.atan2(2 * a[p]![q]!, a[q]![q]! - a[p]![p]!)
    const c = Math.cos(phi)
    const s = Math.sin(phi)
    for (let k = 0; k < n; k += 1) {
      if (k === p || k === q) continue
      const akp = a[k]![p]!
      const akq = a[k]![q]!
      a[k]![p] = a[p]![k] = c * akp - s * akq
      a[k]![q] = a[q]![k] = s * akp + c * akq
    }
    const app = a[p]![p]!
    const aqq = a[q]![q]!
    const apq = a[p]![q]!
    a[p]![p] = c * c * app - 2 * s * c * apq + s * s * aqq
    a[q]![q] = s * s * app + 2 * s * c * apq + c * c * aqq
    a[p]![q] = a[q]![p] = 0
  }
  return a.map((row, index) => row[index]!)
}

export function simulationConditionNumber(samples: MappingSample[]): number {
  if (samples.length === 0) return Number.POSITIVE_INFINITY
  const rows = samples.map((sample) => {
    const norm = Math.sqrt(sample.sim.reduce((sum, value) => sum + value * value, 0))
    return norm > 0 ? sample.sim.map((value) => value / norm) : sample.sim.map(() => 0)
  })
  const gram = zeros(5, 5)
  for (const row of rows) {
    for (let i = 0; i < 5; i += 1) {
      for (let j = 0; j < 5; j += 1) gram[i]![j]! += row[i]! * row[j]!
    }
  }
  const values = eigenvalues(gram).sort((a, b) => a - b)
  const min = values[0]!
  const max = values[values.length - 1]!
  if (!(min > 1e-12) || !(max > 0)) return Number.POSITIVE_INFINITY
  return Math.sqrt(max / min)
}

function objective(p: number[][], samples: MappingSample[]): number {
  let total = 0
  for (const sample of samples) {
    for (let bucket = 0; bucket < 4; bucket += 1) {
      let predicted = 0
      for (let cohort = 0; cohort < 5; cohort += 1) predicted += p[bucket]![cohort]! * sample.sim[cohort]!
      total += (predicted - sample.real[bucket]!) ** 2
    }
  }
  return total
}

/** Projected-gradient M2 fit; returns null when the solve is not finite. */
export function fitUnmixing(samples: MappingSample[], initial?: number[][]): { matrix: number[][]; converged: boolean } | null {
  if (samples.length === 0) return null
  let p = initial ? normalizeColumns(initial) : normalizeColumns(diagonalMatrix(samples))
  const gram = zeros(5, 5)
  for (const sample of samples) {
    for (let i = 0; i < 5; i += 1) {
      for (let j = 0; j < 5; j += 1) gram[i]![j]! += sample.sim[i]! * sample.sim[j]!
    }
  }
  const lipschitz = 2 * Math.max(...eigenvalues(gram))
  if (!(lipschitz > 0) || !Number.isFinite(lipschitz)) return null
  const step = 1 / lipschitz
  let previous = objective(p, samples)
  let stable = 0
  for (let iteration = 0; iteration < MAX_ITERS; iteration += 1) {
    const gradient = zeros(4, 5)
    for (const sample of samples) {
      const error = zeros(1, 4)[0]!
      for (let bucket = 0; bucket < 4; bucket += 1) {
        let predicted = 0
        for (let cohort = 0; cohort < 5; cohort += 1) predicted += p[bucket]![cohort]! * sample.sim[cohort]!
        error[bucket] = predicted - sample.real[bucket]!
      }
      for (let bucket = 0; bucket < 4; bucket += 1) {
        for (let cohort = 0; cohort < 5; cohort += 1) gradient[bucket]![cohort]! += 2 * error[bucket]! * sample.sim[cohort]!
      }
    }
    for (let bucket = 0; bucket < 4; bucket += 1) {
      for (let cohort = 0; cohort < 5; cohort += 1) p[bucket]![cohort]! -= step * gradient[bucket]![cohort]!
    }
    for (let cohort = 0; cohort < 5; cohort += 1) {
      const projected = projectSimplex(p.map((row) => row[cohort]!))
      for (let bucket = 0; bucket < 4; bucket += 1) p[bucket]![cohort] = projected[bucket]!
    }
    const current = objective(p, samples)
    if (Number.isFinite(current) && Math.abs(previous - current) <= TOL * Math.max(1, previous)) stable += 1
    else stable = 0
    previous = current
    if (stable >= 10) return { matrix: p, converged: true }
  }
  return Number.isFinite(previous) ? { matrix: p, converged: false } : null
}

function predict(p: number[][], sim: number[]): number[] {
  return BUCKET_ORDER.map((_, bucket) => p[bucket]!.reduce((sum, value, cohort) => sum + value * sim[cohort]!, 0))
}

function quantile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(1, Math.max(0, p)) * (sorted.length - 1)
  const lower = Math.floor(index)
  const upper = Math.ceil(index)
  const weight = index - lower
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight
}

function mape(predicted: number[], real: number[]): number {
  let total = 0
  let count = 0
  for (let index = 0; index < real.length; index += 1) {
    const denominator = Math.max(1, Math.abs(real[index]!))
    total += Math.abs(predicted[index]! - real[index]!) / denominator
    count += 1
  }
  return count > 0 ? total / count : Number.NaN
}

/** Fit the rolling mapping. Pure and deterministic for a fixed sample order. */
export function fitCohortMapping(inputSamples: MappingSample[], options: MappingOptions = {}): CohortMappingView {
  const cutoff = options.asOf ?? inputSamples.at(-1)?.date ?? ''
  const eligible = inputSamples.filter((sample) => sample.date <= cutoff)
  const nullFlowDays = eligible.filter((sample) => !sample.real.every(Number.isFinite)).length
  const valid = eligible.filter(finiteSample)
  const zeroSimulationDays = eligible.filter((sample) => sample.sim.every(Number.isFinite) && !sample.sim.some((value) => Math.abs(value) > 1e-9)).length
  // The sandbox's absolute turnover is not calibrated to the real ETF. P is a
  // distributional mapping, so the host normalizes each day's gross flows before
  // fitting; pure algorithm callers can keep raw scale for recovery tests.
  const scaleRatios = valid.map((sample) => {
    const realGross = sample.real.reduce((sum, value) => sum + Math.abs(value), 0)
    const simGross = sample.sim.reduce((sum, value) => sum + Math.abs(value), 0)
    return simGross > 0 ? realGross / simGross : Number.NaN
  }).filter(Number.isFinite)
  const fitSamples = options.normalizeScale
    ? valid.map((sample) => {
      const realGross = sample.real.reduce((sum, value) => sum + Math.abs(value), 0) || 1
      const simGross = sample.sim.reduce((sum, value) => sum + Math.abs(value), 0) || 1
      return {
        ...sample,
        real: sample.real.map((value) => value / realGross),
        sim: sample.sim.map((value) => value / simGross),
        mainNetInflow: sample.mainNetInflow === null ? null : sample.mainNetInflow / realGross,
      }
    })
    : valid
  const conditionNumber = simulationConditionNumber(valid)
  let method: MappingMethod = 'M0_assertion'
  if (valid.length >= 5) {
    // Collinearity limits us to diagonal scales; it must not erase the fit
    // entirely (M0 is reserved for insufficient valid samples).
    method = valid.length >= 10 && Number.isFinite(conditionNumber) && conditionNumber <= COND_MAX
      ? 'M2_unmixing'
      : 'M1_diagonal'
  }
  let matrix = assertionMatrix()
  let converged = false
  if (method === 'M1_diagonal') matrix = diagonalMatrix(fitSamples)
  if (method === 'M2_unmixing') {
    const fitted = fitUnmixing(fitSamples)
    if (fitted?.converged) {
      matrix = fitted.matrix
      converged = true
    } else {
      method = 'M1_diagonal'
      matrix = diagonalMatrix(fitSamples)
    }
  }

  // A fit that cannot even explain the in-sample bucket distribution is an
  // assertion with extra steps. Degrade instead of decorating it as estimation.
  if (method !== 'M0_assertion') {
    const inSample = fitSamples.map((sample) => mape(predict(matrix, sample.sim), sample.real)).filter(Number.isFinite)
    const meanError = inSample.length > 0 ? inSample.reduce((sum, value) => sum + value, 0) / inSample.length : Number.POSITIVE_INFINITY
    if (meanError > 0.5) {
      method = 'M0_assertion'
      matrix = assertionMatrix()
    }
  }

  const bootstrapIterations = options.bootstrapIterations ?? 200
  const bootstrap: number[][][] = []
  if (method !== 'M0_assertion' && fitSamples.length > 0) {
    const rng = new Rng(options.seed ?? 42)
    for (let iteration = 0; iteration < bootstrapIterations; iteration += 1) {
      const sample = Array.from({ length: fitSamples.length }, () => fitSamples[rng.int(0, fitSamples.length - 1)]!)
      if (method === 'M1_diagonal') bootstrap.push(diagonalMatrix(sample))
      else {
        const fitted = fitUnmixing(sample, matrix)
        if (fitted) bootstrap.push(fitted.matrix)
      }
    }
  }

  const identityErrors: number[] = []
  const residuals = BUCKET_ORDER.map(() => [] as number[])
  for (const sample of fitSamples) {
    const predicted = predict(matrix, sample.sim)
    if (sample.mainNetInflow !== null && Number.isFinite(sample.mainNetInflow)) {
      identityErrors.push(Math.abs(predicted.reduce((sum, value) => sum + value, 0) - sample.mainNetInflow) / Math.max(1, Math.abs(sample.mainNetInflow)))
    }
    for (let bucket = 0; bucket < 4; bucket += 1) residuals[bucket]!.push(Math.abs(predicted[bucket]! - sample.real[bucket]!) / Math.max(1, Math.abs(sample.real[bucket]!)))
  }

  let lodoMape: number | null = null
  if (fitSamples.length >= 5 && method !== 'M0_assertion') {
    const errors: number[] = []
    for (let heldOut = 0; heldOut < valid.length; heldOut += 1) {
      const training = fitSamples.filter((_, index) => index !== heldOut)
      let p = method === 'M1_diagonal' ? diagonalMatrix(training) : fitUnmixing(training, matrix)?.matrix
      if (!p) p = diagonalMatrix(training)
      const value = mape(predict(p, fitSamples[heldOut]!.sim), fitSamples[heldOut]!.real)
      if (Number.isFinite(value)) errors.push(value)
    }
    if (errors.length > 0) lodoMape = errors.reduce((sum, value) => sum + value, 0) / errors.length
  }

  const seedSpread = options.seedMatrices && options.seedMatrices.length > 1
    ? options.seedMatrices.slice(1).reduce((total, candidate) => total + candidate.reduce((sum, row, bucket) => sum + row.reduce((inner, value, cohort) => inner + (value - matrix[bucket]![cohort]!) ** 2, 0), 0), 0)
      / (options.seedMatrices.length - 1) / 20
    : null

  const matrixView = COHORT_ORDER.map((cohort, cohortIndex) => ({
    cohort,
    shares: BUCKET_ORDER.map((bucket, bucketIndex) => {
      const value = matrix[bucketIndex]![cohortIndex]!
      const samples = bootstrap.map((candidate) => candidate[bucketIndex]![cohortIndex]!).sort((a, b) => a - b)
      const ci: [number, number] = samples.length > 0 ? [quantile(samples, 0.1), quantile(samples, 0.9)] : [value, value]
      const width = ci[1] - ci[0]
      const confidence: 'high' | 'medium' | 'low' = cohort === 'foreign' || width > 0.4 || !Number.isFinite(conditionNumber)
        ? 'low'
        : width > 0.2 ? 'medium' : 'high'
      return { bucket, value, ci, confidence }
    }),
    columnNote: cohort === 'foreign'
      ? 'northboundNet 缺失，foreign 列弱识别'
      : !Number.isFinite(conditionNumber) || conditionNumber > COND_MAX
        ? `cohort 共线（condition=${Number.isFinite(conditionNumber) ? conditionNumber.toFixed(1) : '∞'}），本期不可分`
        : null,
  }))

  return {
    date: cutoff,
    method,
    windowDays: valid.length,
    matrix: matrixView,
    conditionNumber,
    diagnostics: {
      identityErrorMax: identityErrors.length > 0 ? Math.max(...identityErrors) : null,
      lodoMape,
      residualByBucket: BUCKET_ORDER.map((bucket, index) => ({
        bucket,
        mape: residuals[index]!.length > 0 ? residuals[index]!.reduce((sum, value) => sum + value, 0) / residuals[index]!.length : null,
      })),
      seedSpread,
      scaleRatioMedian: options.normalizeScale && scaleRatios.length > 0
        ? [...scaleRatios].sort((a, b) => a - b)[Math.floor(scaleRatios.length / 2)]!
        : null,
      zeroSimulationDays,
      nullFlowDays,
    },
    grade: method === 'M0_assertion' ? 'assertion' : 'estimation',
    note: method === 'M0_assertion'
      ? '映射为断言：有效配对样本不足或拟合质量不达标，未采用估计'
      : method === 'M1_diagonal'
        ? `对角缩放估计（窗口 ${valid.length} 日${options.normalizeScale ? '，按日 gross 归一化' : ''}）；数值是档位活跃度，不是概率份额`
        : `simplex 约束反演（窗口 ${valid.length} 日${options.normalizeScale ? '，按日 gross 归一化' : ''}${converged ? '，已收敛' : ''}）；列和为 1`,
    unknowable: [
      '单一主体身份/意图——公开数据只到资金分档',
      '日内任何时点的桶归属——四档资金流只有日频',
      '桶内拆单污染——只能识别净效应',
      'regime 突变日的映射——当前窗口不足',
    ],
  }
}
