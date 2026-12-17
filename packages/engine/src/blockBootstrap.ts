/**
 * Block bootstrap: confidence intervals that survive serial dependence.
 *
 * WHY THIS EXISTS
 * ---------------
 * The evidence ledger's verdict was an exact one-sided binomial over daily hits. That is
 * exact **given iid days**. Two independent reasons that assumption fails here, and one of
 * them is measured, not assumed:
 *
 *  1. Within a session, the 48 per-tick losses are strongly dependent. Measured over the real
 *     snapshots (`data/snapshots/<date>/sealed/outcome_bars_5m.jsonl`), the AC1 of the
 *     per-tick loss series is **+0.82 mean, positive on every session**, and the block
 *     bootstrap's own variance ratio puts a 48-tick day at roughly **11 effective independent
 *     observations**. Treating ticks as iid understates the interval by a **median 2.1x** on
 *     that data. This is the module's primary justification and it is reproducible; see
 *     `blockBootstrap.test.ts` (which re-derives it from the snapshots when present).
 *  2. Across days the dependence is weak and *mixed in sign* on the same data: daily return
 *     AC1 = +0.06, daily |return| AC1 = -0.22, hit-indicator AC1 ~ +0.03. At n = 23 the
 *     standard error of an AC1 estimate is about 1/sqrt(23) = 0.21, so none of those is
 *     distinguishable from zero. The consequence is stated plainly rather than glossed: on
 *     the daily series the block interval comes out **slightly narrower** than the iid one
 *     (ratio ~0.85-1.00), because the measured dependence there is mildly negative. The
 *     honest reading is "no detectable day-level dependence", which is exactly why the ledger
 *     correctly aggregates to days rather than treating ticks as evidence.
 *
 * Because the day-level correction is a no-op-to-slightly-narrowing on today's data, this
 * module deliberately **floors the effective sample size at the nominal n**
 * ({@link effectiveSampleSize} clamps the inflation factor up to 1). Negative autocorrelation
 * can therefore never buy the verdict extra credit — a 23-point estimate of rho is far too
 * noisy to license an optimistic claim. The raw measured factor is still reported alongside
 * so the conservatism is visible rather than hidden.
 *
 * Everything is seeded through the repo `Rng`/`deriveSeed`; no `Math.random` anywhere, so a
 * verdict is reproducible bit-for-bit from (series, blockMean, n, seed).
 */

import { Rng, deriveSeed } from './rng.ts'

/** Mean block length in observations. 1 means unit blocks, i.e. the iid bootstrap. */
export interface BlockBootstrapOptions {
  blockMean: number
  /** Number of bootstrap replicates. Named `n` to match the task contract; NOT the series length. */
  n: number
  seed: number
}

export interface BlockBootstrapCI {
  /** The statistic evaluated on the observed series. */
  statistic: number
  /** Percentile interval. */
  lower: number
  upper: number
  level: number
  blockMean: number
  replicates: number
  /** Sorted replicate statistics, kept for diagnostics and for max-statistic machinery. */
  samples: number[]
}

export interface PairedBlockBootstrapDiff {
  /** Mean of the observed paired difference. */
  mean: number
  lower: number
  upper: number
  level: number
  blockMean: number
  replicates: number
  /** Number of paired observations actually used. */
  n: number
  samples: number[]
}

export interface EffectiveSampleSize {
  /** Nominal observation count. */
  n: number
  /**
   * Effective independent observations, **capped at n**. The cap is the anti-optimism guard:
   * a short sample's rho estimate cannot be trusted to *increase* the claimed information.
   */
  nEff: number
  /** Reported inflation factor actually applied, i.e. n / nEff (>= 1 by construction). */
  inflation: number
  /** Measured variance ratio (block / iid). Can be below 1 on negatively autocorrelated data. */
  rawInflation: number
  /** Lag-1..maxLag sample autocorrelations of the series. */
  acf: number[]
  /** True when the raw measurement suggested more information than nominal (ignored by design). */
  clampsAtNominal: boolean
}

/** Sample autocorrelation of `series` at `lag` (lag 1 = adjacent pairs). */
export function autocorrelation(series: readonly number[], lag = 1): number {
  const n = series.length
  if (n < lag + 2) return 0
  const mean = series.reduce((sum, value) => sum + value, 0) / n
  let numerator = 0
  let denominator = 0
  for (let index = 0; index < n; index += 1) {
    const deviation = series[index]! - mean
    denominator += deviation * deviation
    if (index >= lag) numerator += deviation * (series[index - lag]! - mean)
  }
  return denominator > 0 ? numerator / denominator : 0
}

/**
 * Mean block length by the AR(1)-matched rule of thumb.
 *
 * For a stationary AR(1) with autocorrelation rho, the block length that minimises the
 * bootstrap variance of a sample mean scales as (2 rho / (1 - rho)^2)^(1/3) * n^(1/3)
 * (Hall, Horowitz & Jing 1995). We clamp to [1, n/3]: a block longer than a third of the
 * sample leaves too few distinct blocks to resample from. For rho <= 0 there is nothing to
 * capture, so it falls back to n^(1/3) — the standard non-parametric default — and never to
 * 1, because a zero *point estimate* of rho at small n does not prove independence.
 */
export function suggestBlockMean(series: readonly number[]): number {
  const n = series.length
  if (n < 3) return 1
  const cap = Math.max(1, Math.floor(n / 3))
  const rho = Math.min(0.99, Math.max(-0.99, autocorrelation(series, 1)))
  const cubeRoot = Math.cbrt(n)
  if (!(rho > 0)) return Math.min(cap, Math.max(1, Math.round(cubeRoot)))
  const optimal = Math.cbrt((2 * rho) / ((1 - rho) ** 2)) * cubeRoot
  return Math.min(cap, Math.max(1, Math.round(optimal)))
}

/**
 * Politis-Romano (1994) stationary bootstrap index draws.
 *
 * Block lengths are geometric with mean `blockMean` (p = 1/blockMean), starts are uniform,
 * and the series is treated as circular so every observation is equally likely to appear.
 * Geometric blocks make the resampled series *stationary*, which is what licenses using the
 * same draw for every statistic in a replicate (e.g. paired comparisons).
 */
export function stationaryBootstrapIndices(length: number, options: BlockBootstrapOptions): number[][] {
  if (length <= 0) return []
  const p = 1 / Math.max(1, options.blockMean)
  const rng = new Rng(deriveSeed(options.seed, 'stationary-bootstrap', length, options.blockMean))
  const draws: number[][] = []
  for (let replicate = 0; replicate < options.n; replicate += 1) {
    const indices = new Array<number>(length)
    let index = rng.int(0, length - 1)
    for (let position = 0; position < length; position += 1) {
      indices[position] = index
      index = rng.next() < p ? rng.int(0, length - 1) : (index + 1) % length
    }
    draws.push(indices)
  }
  return draws
}

/** Circular moving-block bootstrap index draws: equal blocks of `blockMean` observations. */
export function movingBlockBootstrapIndices(length: number, options: BlockBootstrapOptions): number[][] {
  if (length <= 0) return []
  const blockLength = Math.max(1, Math.min(length, Math.round(options.blockMean)))
  const rng = new Rng(deriveSeed(options.seed, 'moving-block-bootstrap', length, blockLength))
  const draws: number[][] = []
  for (let replicate = 0; replicate < options.n; replicate += 1) {
    const indices: number[] = []
    while (indices.length < length) {
      const start = rng.int(0, length - 1)
      for (let offset = 0; offset < blockLength && indices.length < length; offset += 1) {
        indices.push((start + offset) % length)
      }
    }
    draws.push(indices)
  }
  return draws
}

/** Resampled copies of `series` under the stationary bootstrap. */
export function stationaryBootstrap(series: readonly number[], options: BlockBootstrapOptions): number[][] {
  return stationaryBootstrapIndices(series.length, options)
    .map((indices) => indices.map((index) => series[index]!))
}

/** Resampled copies of `series` under the circular moving-block bootstrap. */
export function movingBlockBootstrap(series: readonly number[], options: BlockBootstrapOptions): number[][] {
  return movingBlockBootstrapIndices(series.length, options)
    .map((indices) => indices.map((index) => series[index]!))
}

export type Statistic = (sample: number[]) => number

export const meanStatistic: Statistic = (sample) =>
  sample.length === 0 ? Number.NaN : sample.reduce((sum, value) => sum + value, 0) / sample.length

export interface BlockBootstrapCIOptions extends BlockBootstrapOptions {
  level?: number
  method?: 'stationary' | 'moving'
}

/**
 * Percentile interval for an arbitrary statistic under the block bootstrap.
 *
 * Percentile (not BCa) on purpose: BCa needs a variance-stabilising transform and a
 * bias-correction term, and both are badly estimated at n = 23. A percentile interval is
 * transparent, and for the accept-gate's purpose (does the interval exclude the null?) its
 * mild under-coverage is the safer failure direction than a mid-life correction we cannot
 * verify.
 */
export function blockBootstrapCI(
  series: readonly number[],
  statistic: Statistic = meanStatistic,
  options: BlockBootstrapCIOptions,
): BlockBootstrapCI {
  const level = options.level ?? 0.95
  const observed = statistic([...series])
  const draws = options.method === 'moving'
    ? movingBlockBootstrapIndices(series.length, options)
    : stationaryBootstrapIndices(series.length, options)
  const samples = draws.map((indices) => statistic(indices.map((index) => series[index]!)))
  const sorted = [...samples].sort((a, b) => a - b)
  const tail = (1 - level) / 2
  return {
    statistic: observed,
    lower: quantileSorted(sorted, tail),
    upper: quantileSorted(sorted, 1 - tail),
    level,
    blockMean: options.blockMean,
    replicates: samples.length,
    samples: sorted,
  }
}

/**
 * Paired block bootstrap for incumbent-vs-candidate.
 *
 * The SAME index draw is applied to both arms, so the pairing survives the resampling: this
 * is a CI for the mean of the per-period differences, not a difference of two independent
 * means (which would be needlessly wide and, worse, would let a shared regime shift cancel
 * unpredictably). Blocks are drawn on the time index, so a period where both arms were hard
 * stays a hard period in every replicate.
 */
export function pairedBlockBootstrapDiff(
  incumbent: readonly number[],
  candidate: readonly number[],
  options: BlockBootstrapCIOptions,
): PairedBlockBootstrapDiff {
  const n = Math.min(incumbent.length, candidate.length)
  const level = options.level ?? 0.95
  if (n === 0) {
    return { mean: Number.NaN, lower: Number.NaN, upper: Number.NaN, level, blockMean: options.blockMean, replicates: 0, n: 0, samples: [] }
  }
  const differences: number[] = []
  for (let index = 0; index < n; index += 1) differences.push(incumbent[index]! - candidate[index]!)
  const observed = differences.reduce((sum, value) => sum + value, 0) / n
  const draws = options.method === 'moving'
    ? movingBlockBootstrapIndices(n, options)
    : stationaryBootstrapIndices(n, options)
  const samples = draws.map((indices) => {
    let sum = 0
    for (const index of indices) sum += differences[index]!
    return sum / indices.length
  })
  const sorted = [...samples].sort((a, b) => a - b)
  const tail = (1 - level) / 2
  return {
    mean: observed,
    lower: quantileSorted(sorted, tail),
    upper: quantileSorted(sorted, 1 - tail),
    level,
    blockMean: options.blockMean,
    replicates: samples.length,
    n,
    samples: sorted,
  }
}

export interface EffectiveSampleSizeOptions {
  blockMean?: number
  n?: number
  seed?: number
  /** Number of ACF lags to report. */
  maxLag?: number
}

/**
 * Effective independent observations, via the bootstrap variance ratio.
 *
 *   IF  = Var(block bootstrap mean) / Var(iid bootstrap mean)
 *   nEff = n / IF
 *
 * The variance ratio is a direct, statistic-level measurement of how much independent
 * information the sample carries: with `blockMean = 1` the two resamples coincide and IF = 1
 * exactly, which is the built-in null check. IF is clamped up to 1, so **nEff <= n always**.
 *
 * The clamp is a deliberate decision, not an accident: on the current 23 days the measurement
 * sometimes comes out below 1 (negative autocorrelation), and honouring it would let a
 * 23-point sample claim the power of a 29-point one. We report `rawInflation` so the reader
 * can see the measurement was made and deliberately not spent.
 */
export function effectiveSampleSize(
  series: readonly number[],
  options: EffectiveSampleSizeOptions = {},
): EffectiveSampleSize {
  const n = series.length
  const blockMean = options.blockMean ?? suggestBlockMean(series)
  const replicates = options.n ?? 2000
  const seed = options.seed ?? 0x5eed
  const maxLag = Math.min(options.maxLag ?? 5, Math.max(0, n - 2))
  const acf: number[] = []
  for (let lag = 1; lag <= maxLag; lag += 1) acf.push(round(autocorrelation(series, lag), 6))
  if (n < 3) {
    return { n, nEff: n, inflation: 1, rawInflation: 1, acf, clampsAtNominal: false }
  }
  const varianceOf = (mean: number): number => {
    const draws = stationaryBootstrapIndices(n, { blockMean: mean, n: replicates, seed })
    const means = draws.map((indices) => {
      let sum = 0
      for (const index of indices) sum += series[index]!
      return sum / n
    })
    const centre = means.reduce((sum, value) => sum + value, 0) / means.length
    return means.reduce((sum, value) => sum + (value - centre) ** 2, 0) / Math.max(1, means.length - 1)
  }
  const iidVariance = varianceOf(1)
  const blockVariance = varianceOf(blockMean)
  const rawInflation = iidVariance > 0 ? blockVariance / iidVariance : 1
  const inflation = Math.max(1, rawInflation)
  return {
    n,
    nEff: n / inflation,
    inflation: round(inflation, 6),
    rawInflation: round(rawInflation, 6),
    acf,
    clampsAtNominal: rawInflation < 1,
  }
}

/** Linear-interpolation quantile of an already-sorted sample (same convention as scoring.ts). */
export function quantileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN
  if (sorted.length === 1) return sorted[0]!
  const clamped = Math.min(1, Math.max(0, p))
  const position = clamped * (sorted.length - 1)
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  const weight = position - lower
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}
