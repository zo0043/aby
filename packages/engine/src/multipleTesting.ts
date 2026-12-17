/**
 * Multiple-testing control for the accept gate.
 *
 * WHY THIS EXISTS
 * ---------------
 * The loop does not test one candidate; it tests many (one per parameter set the proposer
 * invents). Taking the maximum of m scores and quoting its single-test p-value is the exact
 * specification-gaming failure mode: with m = 20 candidates, roughly one clears p < .05 by
 * chance alone whenever none of them is real. That is not a subtle statistical nicety — it is
 * the mechanism by which an automated proposer manufactures "wins" without improving anything.
 *
 * WHAT IS IMPLEMENTED, AND WHY THESE TWO
 * -------------------------------------
 * 1. {@link holm} — step-down Bonferroni. Exact, distribution-free, valid under *arbitrary*
 *    dependence. This is the always-available fallback and the documented "simpler defensible
 *    equivalent": when no bootstrap null exists, we still refuse to quote a raw p-value.
 * 2. {@link romanoWolf} — step-down max-T adjusted p-values using a supplied bootstrap null
 *    (B x m matrix of null statistics). Genuinely Romano-Wolf, not a rebadged Holm: it uses
 *    the *joint* dependence across candidates, which is the whole point here — candidates in
 *    this workbench are parameter variants of the same engine evaluated on the same days, so
 *    their test statistics are strongly correlated and Holm is needlessly conservative.
 * 3. {@link spaTest} — Hansen (2005) superior predictive ability, **with consistent
 *    recentering**. SPA was chosen over the simpler White (2000) reality check because the
 *    reality check is dominated by irrelevant (terrible) candidates: one hopeless proposal in
 *    the pool inflates the null max-statistic distribution and masks a real winner. Hansen's
 *    recentering drops those, which is the difference between "we can detect a real
 *    improvement" and "we cannot". This matters because proposers emit duds by construction.
 *    (White's reality check is available as {@link realityCheck} for the case where a caller
 *    wants the strictly more conservative ancestor.)
 *
 * UNDER-POWERING IS A FIRST-CLASS OUTPUT
 * --------------------------------------
 * At n = 23, a Bonferroni-corrected one-sided test over m = 5 candidates has **27% power**
 * against a true hit rate of 0.70 (computed: critical 18/23 at alpha=0.01). 80% power needs
 * n = 64. Every result therefore carries `underpowered` and the numbers that justify it, so a
 * caller can never mistake "we found nothing" for "there is nothing".
 */

import { suggestBlockMean, stationaryBootstrapIndices } from './blockBootstrap.ts'

/** Minimal bootstrap grid used to quote the smallest attainable p-value honestly. */
export const DEFAULT_REPLICATES = 2000
export const DEFAULT_ALPHA = 0.05

/**
 * Periods required for 80% power at a true hit rate of 0.70 under m = 5 candidates
 * (Bonferroni alpha = .01, one-sided, 50% null): critical 42/64, power 0.80. Computed, not
 * asserted; see `multipleTesting.test.ts` which re-derives it.
 */
export const PERIODS_FOR_80_POWER_M5 = 64
/**
 * Floor below which no multiple-testing correction can certify anything at all: at n = 45 and
 * m = 5 the power is only 0.635, so even a "significant" result there is closer to a coin
 * flip than to evidence. Kept as a separate, weaker floor than {@link PERIODS_FOR_80_POWER_M5}
 * so the two claims ("cannot certify" vs "adequately powered") never get conflated.
 */
export const MIN_PERIODS_FOR_MULTIPLE_TESTING = 45

export interface AdjustedPValue {
  /** Position in the caller's input vector. */
  index: number
  /** The p-value as supplied (or derived). */
  raw: number
  /** Corrected p-value controlling the family-wise error rate. */
  adjusted: number
  /** adjusted <= alpha */
  rejected: boolean
}

export interface MultipleTestingResult {
  method: 'holm' | 'romano-wolf'
  alpha: number
  /** Number of hypotheses in the family. */
  m: number
  /** Adjusted p-values, in the caller's original order. */
  adjusted: AdjustedPValue[]
  rejectedCount: number
  /** Smallest p-value the bootstrap grid can express: 1 / (B + 1). Null when not bootstrapped. */
  minimumAchievableP: number | null
  /** Number of periods, when known. */
  periods: number | null
  /** True when this design cannot certifying anything at alpha: quoted verdicts stay conservative. */
  underpowered: boolean
  note: string
}

export interface RomanoWolfOptions {
  alpha?: number
  /** Number of observations behind the statistics; drives the under-powering statement. */
  periods?: number
}

/**
 * Holm step-down adjusted p-values.
 *
 * Adjusted p for the k-th (ascending) hypothesis is max over j <= k of (m - j + 1) * p_(j),
 * capped at 1. Valid under any dependence structure, which is why it is the fallback rather
 * than a convenience.
 */
export function holm(pValues: readonly number[], options: RomanoWolfOptions = {}): MultipleTestingResult {
  const alpha = options.alpha ?? DEFAULT_ALPHA
  const m = pValues.length
  const order = pValues
    .map((raw, index) => ({ raw: clampProbability(raw), index }))
    .sort((a, b) => a.raw - b.raw || a.index - b.index)
  const adjusted = new Array<number>(m)
  let running = 0
  order.forEach((entry, position) => {
    const scaled = (m - position) * entry.raw
    running = Math.min(1, Math.max(running, scaled))
    adjusted[entry.index] = running
  })
  const entries: AdjustedPValue[] = pValues.map((raw, index) => ({
    index,
    raw: clampProbability(raw),
    adjusted: round(adjusted[index]!),
    rejected: adjusted[index]! <= alpha,
  }))
  return {
    method: 'holm',
    alpha,
    m,
    adjusted: entries,
    rejectedCount: entries.filter((entry) => entry.rejected).length,
    // Holm is exact arithmetic, not a Monte-Carlo grid, so there is no attainable-p floor to
    // quote. Reporting one would imply a resolution the method does not have.
    minimumAchievableP: null,
    periods: options.periods ?? null,
    underpowered: isUnderpowered(options.periods, m),
    note: holmNote(entries, m, alpha, options.periods),
  }
}

export interface RomanoWolfInput {
  /** Observed test statistics, one per hypothesis. Larger = more evidence against the null. */
  observed: readonly number[]
  /**
   * Bootstrap null statistics, `bootstrapStatistics[replicate][hypothesis]`. Every row must
   * have the same length as `observed`. Rows are draws from the *null* (recentered) joint
   * distribution, which is what makes the max-statistic argument valid.
   */
  bootstrapStatistics: readonly (readonly number[])[]
  alpha?: number
  periods?: number
}

/**
 * Romano-Wolf (2005) step-down max-T adjusted p-values.
 *
 * For the ordered hypotheses k = 1..m (ascending observed statistic), the adjusted p-value of
 * step k is the bootstrap probability that the maximum null statistic over the *remaining*
 * family {k..m} is at least the observed statistic of step k. The running maximum across steps
 * gives monotonicity, which step-down requires.
 *
 * Rejecting step k stops the walk; every later hypothesis keeps its unadjusted 1. That is the
 * step-down contract and it is why the result must not be read as "m independent tests".
 */
export function romanoWolf(input: RomanoWolfInput): MultipleTestingResult {
  const alpha = input.alpha ?? DEFAULT_ALPHA
  const m = input.observed.length
  const replicates = input.bootstrapStatistics.length
  const observed = input.observed.map((value) => (Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY))
  const grid = Math.min(...input.bootstrapStatistics.map((row) => row.length), m)
  if (m === 0 || replicates === 0) {
    return {
      method: 'romano-wolf',
      alpha,
      m,
      adjusted: [],
      rejectedCount: 0,
      minimumAchievableP: replicates > 0 ? round(1 / (replicates + 1)) : null,
      periods: input.periods ?? null,
      underpowered: isUnderpowered(input.periods, m),
      note: 'romano-wolf：空输入，未做任何拒绝',
    }
  }
  // Ascending order by observed statistic; ties keep the caller's order so the result is stable.
  const order = observed
    .map((value, index) => ({ value, index }))
    .sort((a, b) => a.value - b.value || a.index - b.index)

  const adjusted = new Array<number>(m).fill(1)
  // Step k considers only hypotheses k..m (the ones not yet rejected).
  for (let step = 0; step < m; step += 1) {
    const surviving = order.slice(step)
    const threshold = surviving[0]!.value
    let exceed = 0
    for (let replicate = 0; replicate < replicates; replicate += 1) {
      const row = input.bootstrapStatistics[replicate]!
      let rowMax = Number.NEGATIVE_INFINITY
      for (const entry of surviving) rowMax = Math.max(rowMax, row[entry.index] ?? Number.NEGATIVE_INFINITY)
      if (rowMax >= threshold) exceed += 1
    }
    const raw = exceed / replicates
    // Monotone in the step-down sequence.
    const previous = step === 0 ? 0 : adjusted[order[step - 1]!.index]!
    adjusted[order[step]!.index] = Math.min(1, Math.max(previous, raw))
  }
  const entries: AdjustedPValue[] = observed.map((value, index) => ({
    index,
    raw: bootstrapPFor(input.bootstrapStatistics, index, value),
    adjusted: round(adjusted[index]!),
    rejected: adjusted[index]! <= alpha,
  }))
  const rejectedCount = entries.filter((entry) => entry.rejected).length
  return {
    method: 'romano-wolf',
    alpha,
    m,
    adjusted: entries,
    rejectedCount,
    minimumAchievableP: round(1 / (replicates + 1)),
    periods: input.periods ?? null,
    underpowered: isUnderpowered(input.periods, m),
    note: rejectedCount === 0
      ? `romano-wolf：${m} 个候选、B=${replicates}，校正后无一项通过 α=${alpha}；最小可达 p=${(1 / (replicates + 1)).toFixed(5)}`
      : `romano-wolf：${m} 个候选、B=${replicates}，校正后 ${rejectedCount} 项通过 α=${alpha}`,
  }
}

/** Marginal bootstrap p-value of hypothesis `index` under its null distribution. */
function bootstrapPFor(bootstrapStatistics: readonly (readonly number[])[], index: number, observed: number): number {
  let exceed = 0
  for (const row of bootstrapStatistics) {
    if ((row[index] ?? Number.NEGATIVE_INFINITY) >= observed) exceed += 1
  }
  return round(exceed / Math.max(1, bootstrapStatistics.length))
}

export interface SpaOptions {
  alpha?: number
  blockMean?: number
  replicates?: number
  seed?: number
  /** Override the automatic recentering threshold (diagnostics / tests). */
  recenterThreshold?: number
}

export interface SpaResult {
  /** Hansen's consistent SPA statistic: max studentised mean differential. */
  statistic: number
  /** Bootstrap p-value: P(T* >= T) under the recentered null. */
  pValue: number
  /** Number of candidates. */
  m: number
  /** Observations per candidate. */
  periods: number
  /** Indices the consistent recentering kept as "relevant" (plausibly competitive). */
  relevant: number[]
  /** Indices dropped as too poor to matter; they cannot inflate the null distribution. */
  excluded: number[]
  /** Whether the benchmark was rejected: p <= alpha. */
  beatsBenchmark: boolean
  /**
   * Report ONLY. Being underpowered never changes the p-value, but it must change how the p
   * is read; a caller that ignores this flag is choosing to over-claim.
   */
  underpowered: boolean
  minimumAchievableP: number
  alpha: number
  method: 'hansen-spa-consistent' | 'white-reality-check'
  note: string
}

/**
 * Hansen's SPA test with consistent recentering, via a stationary bootstrap over time.
 *
 * Input `differentials[t][k]` is the performance of candidate k minus the benchmark at period
 * t, oriented so that **positive means the candidate is better**. Studentisation uses the
 * bootstrap long-run standard error, so serial dependence in the differentials is handled by
 * the same block machinery the CI uses.
 *
 * Consistent recentering (Hansen 2005, eq. 12): candidate k is kept in the "relevant" set when
 * sqrt(n) * dbar_k / omega_k >= -sqrt(2 log log n); others are recentered at their own mean,
 * which pins their bootstrap statistic at (near) zero and stops a hopeless candidate from
 * widening the null max distribution.
 */
export function spaTest(differentials: readonly (readonly number[])[], options: SpaOptions = {}): SpaResult {
  const alpha = options.alpha ?? DEFAULT_ALPHA
  const periods = differentials.length
  const m = periods > 0 ? Math.min(...differentials.map((row) => row.length)) : 0
  const replicates = options.replicates ?? DEFAULT_REPLICATES
  if (periods === 0 || m === 0) {
    return {
      statistic: Number.NaN,
      pValue: 1,
      m,
      periods,
      relevant: [],
      excluded: [],
      beatsBenchmark: false,
      underpowered: true,
      minimumAchievableP: round(1 / (replicates + 1)),
      alpha,
      method: 'hansen-spa-consistent',
      note: 'spa：无数据，p=1（不得据此采纳任何候选）',
    }
  }
  const columns: number[][] = []
  for (let k = 0; k < m; k += 1) columns.push(differentials.map((row) => row[k]!))
  const means = columns.map((column) => column.reduce((sum, value) => sum + value, 0) / periods)
  const blockMean = options.blockMean ?? suggestBlockMean(differentials.map((row) => row[0]!))
  const draws = stationaryBootstrapIndices(periods, { blockMean, n: replicates, seed: options.seed ?? 0x590a })

  // Bootstrap long-run standard deviations of the mean, from the same block draws.
  const sdOfMean: number[] = []
  for (let k = 0; k < m; k += 1) {
    const column = columns[k]!
    const means_k = draws.map((indices) => {
      let sum = 0
      for (const index of indices) sum += column[index]!
      return sum / indices.length
    })
    const centre = means_k.reduce((sum, value) => sum + value, 0) / means_k.length
    const variance = means_k.reduce((sum, value) => sum + (value - centre) ** 2, 0) / Math.max(1, means_k.length - 1)
    sdOfMean.push(Math.sqrt(variance))
  }
  // Studentised observed statistics; a zero-variance column contributes no evidence.
  const studentised = means.map((mean, k) => {
    const sd = sdOfMean[k]!
    return sd > 0 ? mean / sd : mean > 0 ? Number.POSITIVE_INFINITY : 0
  })
  const statistic = Math.max(...studentised.map((value) => (Number.isFinite(value) ? value : 1e9)))

  const threshold = options.recenterThreshold ?? Math.sqrt((2 * Math.log(Math.max(2, Math.log(periods)))) / 1)
  const relevant: number[] = []
  const excluded: number[] = []
  studentised.forEach((value, k) => (value >= -threshold ? relevant.push(k) : excluded.push(k)))
  // Recentring decides what each column is resampled *from*:
  //  - relevant (plausibly competitive): draw under the null μ_k = 0, so the resampled mean
  //    must be centred at zero — subtract the observed mean.
  //  - excluded (hopeless): leave the column at its own (very negative) mean, so its bootstrap
  //    statistic stays far below the max and cannot inflate the null distribution.
  // Getting this backwards is the classic SPA implementation error: subtracting 0 for a
  // relevant column resamples around the *observed* mean and the test never rejects.
  const centres = means.map((mean, k) => (relevant.includes(k) ? mean : 0))

  let exceed = 0
  for (const indices of draws) {
    let rowMax = Number.NEGATIVE_INFINITY
    for (let k = 0; k < m; k += 1) {
      const column = columns[k]!
      let sum = 0
      for (const index of indices) sum += column[index]!
      const bootMean = sum / indices.length
      const sd = sdOfMean[k]!
      const value = sd > 0 ? (bootMean - centres[k]!) / sd : 0
      if (value > rowMax) rowMax = value
    }
    if (rowMax >= statistic) exceed += 1
  }
  const pValue = round(Math.max(1 / (replicates + 1), exceed / replicates))
  return {
    statistic: round(statistic),
    pValue,
    m,
    periods,
    relevant,
    excluded,
    beatsBenchmark: pValue <= alpha,
    underpowered: isUnderpowered(periods, m),
    minimumAchievableP: round(1 / (replicates + 1)),
    alpha,
    method: 'hansen-spa-consistent',
    note: underpowerNote(pValue, periods, m, alpha, exceed === 0 ? 1 / (replicates + 1) : pValue),
  }
}

/**
 * White's (2000) reality check: the conservative ancestor of SPA, kept because a gate that
 * must not be optimistic can legitimately prefer the stricter test when a proposer's duds
 * should be allowed to inflate the null. Same machinery, no recentering.
 */
export function realityCheck(differentials: readonly (readonly number[])[], options: SpaOptions = {}): SpaResult {
  const periods = differentials.length
  // No recentering: every candidate is treated as relevant and resampled under the null, so
  // duds inflate the null max distribution and the test can only become more conservative.
  // `+Infinity` makes the keep-condition `stat >= -threshold` true for every candidate.
  const result = spaTest(differentials, { ...options, recenterThreshold: Number.POSITIVE_INFINITY })
  return {
    ...result,
    method: 'white-reality-check',
    note: `reality-check（无 recentering，严格保守）：m=${result.m}，n=${periods}，p=${result.pValue}`,
  }
}

/**
 * Bootstrap null statistics for a Romano-Wolf family.
 *
 * Each column is a per-period series; the returned `B x m` rows are stationary-bootstrap
 * resamples of the column means **recentred at zero**, i.e. draws from the null that the
 * candidates are no better than the benchmark. Feeding observed (non-recentred) means instead
 * would produce a test that rejects everything.
 */
export function bootstrapNullStatistics(
  columns: readonly (readonly number[])[],
  options: { blockMean: number; replicates: number; seed: number },
): number[][] {
  const periods = columns.length > 0 ? Math.min(...columns.map((column) => column.length)) : 0
  if (periods === 0) return []
  const means = columns.map((column) => column.reduce((sum, value) => sum + value, 0) / periods)
  const draws = stationaryBootstrapIndices(periods, { blockMean: options.blockMean, n: options.replicates, seed: options.seed })
  const rows: number[][] = []
  for (const indices of draws) {
    const row: number[] = []
    for (let k = 0; k < columns.length; k += 1) {
      const column = columns[k]!
      let sum = 0
      for (const index of indices) sum += column[index]!
      row.push(sum / indices.length - means[k]!)
    }
    rows.push(row)
  }
  return rows
}

/**
 * Whether this design can certify anything at all. Deliberately independent of `alpha`:
 * the reasons here are structural (too few periods, or too many candidates per period), and
 * they hold whatever threshold the caller picks.
 */
function isUnderpowered(periods: number | undefined, m: number): boolean {
  // Unknown n is never treated as powered.
  if (periods === undefined) return true
  if (periods < MIN_PERIODS_FOR_MULTIPLE_TESTING) return true
  // A family wider than one candidate per 5 periods spreads the data too thin to certify.
  if (m > 0 && periods / m < 5) return true
  return false
}

function holmNote(entries: readonly AdjustedPValue[], m: number, alpha: number, periods: number | undefined): string {
  const rejected = entries.filter((entry) => entry.rejected).length
  const power = periods === undefined
    ? '样本量未知，无法陈述功效'
    : `n=${periods}、m=${m} 下 Bonferroni（α/m=${(alpha / Math.max(1, m)).toFixed(3)}）的功效远低于 0.8（m=5 时需 n≈${PERIODS_FOR_80_POWER_M5}）`
  return rejected === 0
    ? `holm：${m} 个假设校正后无一项通过 α=${alpha}；${power}`
    : `holm：${m} 个假设校正后 ${rejected} 项通过 α=${alpha}；${power}`
}

function underpowerNote(pValue: number, periods: number, m: number, alpha: number, floor: number): string {
  // Check the grid floor FIRST: "passed because it saturated the bootstrap grid" and "passed
  // with a resolved p-value" are different epistemic states, even when both clear alpha.
  const saturates = pValue <= floor * 1.0000001
  const head = `spa：p=${pValue}（n=${periods}，m=${m}，bootstrap 网格下限 ${floor.toFixed(5)}）`
  if (saturates && pValue <= alpha) {
    return `${head} 通过 α=${alpha}，但 p 已触到网格下限：该设计无法再区分「更好」与「更好很多」`
  }
  if (pValue <= alpha) return `${head} 通过 α=${alpha}；仍需注意该样本量下的功效`
  if (saturates) return `${head} 未通过 α=${alpha}，且 p 触到下限：该设计无法区分强候选与噪声`
  return `${head} 未通过 α=${alpha}`
}

function clampProbability(value: number): number {
  if (!Number.isFinite(value)) return value > 0 ? 1 : 0
  return Math.min(1, Math.max(0, value))
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6
}
