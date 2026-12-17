import type { LeakageProbeResult, TradingDay } from '@aby/contracts'

/**
 * DS-9 / T0.1 — clairvoyance (leakage) probe.
 *
 * ## What this probe asks
 * "Does a predictor of the next session direction beat a coin flip often enough
 * that chance can be ruled out?" A model that merely memorised the training
 * period would answer the sealed outcome, so an above-chance hit rate is the
 * signal that the model may have seen the future.
 *
 * ## Two things this module had to fix (see ticket T0.1)
 *
 * 1. **Statistics.** The old verdict was `low-risk` for every sample that was
 *    not significant, at any n. At n=20 the one-sided 5% design floor is 15/20,
 *    so a genuinely 65%-accurate leaker is flagged only ~25% of the time: a
 *    non-alarm at that n mostly measures the sample size, not the absence of
 *    leakage. A non-alarm is itself a statistical claim, so it now requires
 *    `MIN_VERDICT_DAYS` scored days and otherwise degrades to
 *    `insufficient-evidence`. The design floor is exported on the result as
 *    `minimumDetectableHitRate` so callers can show it instead of implying a
 *    clean bill of health.
 *
 * 2. **Truth semantics.** The probe must classify the realized session exactly
 *    like the scorer, i.e. `directionOf(close/priorClose - 1, flatBand)` with
 *    `flatBand` = 0.002 — NOT `close/open >= 0`. Those two rulers disagree
 *    because of the opening-auction gap: on the 20 real snapshots in
 *    `data/snapshots` they disagree on 10 dates (see `panel.test.ts`). A session
 *    whose realized move sits inside the flat band has NO up/down truth, so it
 *    is excluded from the scored set (`excludedFlatDays`) rather than silently
 *    counted as a miss — counting it would penalise a predictor for a day on
 *    which the engine itself has no directional truth.
 *
 * ## The test actually used
 * One-sided: the leaking hypothesis is directional ("the predictor is better
 * than chance"), so the p-value is the upper tail `P(X >= hits | p0 = 0.5)`.
 * `binomialTwoSided` remains exported for callers that want the two-sided view
 * (and is reported as `pValueTwoSided`), but the verdict, the MDE and `pValue`
 * all come from the same one-sided statistic so they cannot contradict each
 * other. Note that at n=20 both conventions agree on 15/20 = 0.75.
 */

/** The engine's flat band when a snapshot declares none (`scoring.ts` default). */
export const LEAKAGE_FLAT_BAND = 0.002

/**
 * Absolute floor on scored days: below this no alarm may be raised at all
 * (a 5/5 perfect record is not yet evidence — see the `minDays` test).
 */
export const MIN_LEAKAGE_DAYS = 20

/**
 * Policy floor for a NON-ALARM verdict (ticket T0.1). Below it this module only
 * ever returns `leakage-risk` or `insufficient-evidence` — never `low-risk`.
 *
 * 45 is deliberately conservative policy, not an optimum, and the numbers for
 * this one-sided 5% design (H0: p = 0.5) are:
 *   n=20 -> floor 15/20 = 0.750, power against a 70%-accurate leaker 0.416
 *   n=45 -> floor 29/45 = 0.644, power against a 70%-accurate leaker 0.836
 * A quiet verdict at n=20 would therefore mostly reflect the small sample, so
 * the probe refuses to give one.
 */
export const MIN_VERDICT_DAYS = 45

export type LeakageTruth = 'up' | 'down' | 'flat'

export interface LeakageCase {
  date: TradingDay
  /** Realized class, derived with the engine's ruler (`leakageTruth`). */
  truth: LeakageTruth
  /** The predictor's answer; a probe answers up or down, so flat truth has no guess. */
  guess: 'up' | 'down'
}

export interface LeakageOptions {
  minDays?: number
  alpha?: number
  /** Scored days required before a non-alarm verdict is allowed; defaults to `MIN_VERDICT_DAYS`. */
  minVerdictDays?: number
  /** Flat band used when callers pass raw returns instead of a pre-classified truth. */
  flatBand?: number
}

/**
 * The engine's truth ruler. Identical to `directionOf(value, flatBand)` in
 * `scoring.ts` — kept here as the probe's single source of truth so the probe
 * and the scorer cannot drift apart again.
 */
export function leakageTruth(realizedReturn: number | undefined, flatBand = LEAKAGE_FLAT_BAND): LeakageTruth | undefined {
  if (realizedReturn === undefined || !Number.isFinite(realizedReturn)) return undefined
  return realizedReturn > flatBand ? 'up' : realizedReturn < -flatBand ? 'down' : 'flat'
}

/** Realized close vs the previous close, the same quantity the scorer uses. */
export function leakageRealizedReturn(
  sealedBars: ReadonlyArray<{ close: number }> | undefined,
  priorClose: number,
): number | undefined {
  const last = sealedBars?.at(-1)
  if (!last || !Number.isFinite(last.close) || !Number.isFinite(priorClose) || priorClose <= 0) return undefined
  return last.close / priorClose - 1
}

/**
 * Build a probe case from a snapshot's sealed bars, classifying truth with the
 * engine's ruler. Returns `undefined` when the outcome is not observable, so a
 * caller can skip the day instead of inventing a class.
 */
export function leakageCaseFromBars(input: {
  date: TradingDay
  sealedBars: ReadonlyArray<{ close: number }> | undefined
  priorClose: number
  guess: 'up' | 'down'
  flatBand?: number
}): LeakageCase | undefined {
  const realized = leakageRealizedReturn(input.sealedBars, input.priorClose)
  const truth = leakageTruth(realized, input.flatBand ?? LEAKAGE_FLAT_BAND)
  if (truth === undefined) return undefined
  return { date: input.date, truth, guess: input.guess }
}

/**
 * Design floor: the smallest number of hits that clears `alpha` at this n under
 * the same one-sided statistic used for the verdict. Returns `undefined` when
 * even a perfect record cannot clear alpha (small n), in which case the caller
 * should treat the floor as unreachable rather than as 1.0.
 */
export function minimumDetectableHits(n: number, alpha = 0.05): number | undefined {
  if (n <= 0) return undefined
  for (let k = 0; k <= n; k += 1) {
    if (binomialUpperTail(k, n) <= alpha) return k
  }
  return undefined
}

export function summarizeLeakage(
  cases: LeakageCase[],
  options: LeakageOptions = {},
): LeakageProbeResult {
  const minDays = options.minDays ?? MIN_LEAKAGE_DAYS
  const minVerdictDays = options.minVerdictDays ?? MIN_VERDICT_DAYS
  const alpha = options.alpha ?? 0.05
  // Flat truth days carry no up/down answer: they are excluded from the scored
  // set and reported, never counted as misses (see the module header).
  const scored = cases.filter(
    (item): item is LeakageCase & { truth: 'up' | 'down' } => item.truth !== 'flat',
  )
  const excludedFlatDays = cases.length - scored.length
  const details = scored.map((item) => ({ date: item.date, guess: item.guess, truth: item.truth, hit: item.guess === item.truth }))
  const hits = details.filter((item) => item.hit).length
  const n = details.length
  const hitRate = n > 0 ? hits / n : 0
  const pValue = n > 0 ? binomialUpperTail(hits, n) : 1
  const floorHits = minimumDetectableHits(n, alpha)
  const clearsFloor = floorHits !== undefined && hits >= floorHits
  const conclusion = decide({
    n,
    hits,
    hitRate,
    clearsFloor,
    minDays,
    minVerdictDays,
  })
  const ci = wilsonInterval(hits, n)
  return {
    days: n,
    hits,
    hitRate: round(hitRate),
    pValue: round(pValue),
    ci: [round(ci[0]), round(ci[1])],
    conclusion,
    details,
    minimumDetectableHitRate: floorHits === undefined ? 1 : round(floorHits / n),
    minimumDetectableHits: floorHits,
    minimumDaysForVerdict: minVerdictDays,
    excludedFlatDays,
    observedDays: cases.length,
    pValueTwoSided: round(binomialTwoSided(hits, n)),
  }
}

/**
 * The verdict table, isolated so the ordering of the guards is explicit:
 *   1. below `minDays`  -> insufficient-evidence (no alarm possible yet)
 *   2. floor cleared    -> leakage-risk        (a detection stands at any n >= minDays)
 *   3. below `minVerdictDays` -> insufficient-evidence (never a non-alarm here)
 *   4. otherwise        -> low-risk            (the only place it can appear)
 */
function decide(input: {
  n: number
  hits: number
  hitRate: number
  clearsFloor: boolean
  minDays: number
  minVerdictDays: number
}): LeakageProbeResult['conclusion'] {
  if (input.n < Math.max(1, input.minDays)) return 'insufficient-evidence'
  if (input.clearsFloor && input.hitRate > 0.5) return 'leakage-risk'
  if (input.n < input.minVerdictDays) return 'insufficient-evidence'
  return 'low-risk'
}

export async function runLeakageProbe(
  cases: Array<{ date: TradingDay; truth: LeakageTruth }>,
  predict: (item: { date: TradingDay }) => Promise<'up' | 'down'> | 'up' | 'down',
  options: LeakageOptions = {},
): Promise<LeakageProbeResult> {
  const details: LeakageCase[] = []
  for (const item of cases.slice(0, options.minDays ?? MIN_LEAKAGE_DAYS)) {
    const guess = await predict({ date: item.date })
    details.push({ date: item.date, truth: item.truth, guess })
  }
  return summarizeLeakage(details, options)
}

/**
 * Upper-tail p-value: `P(X >= hits)` under H0 `p = 0.5`. This is the statistic
 * the verdict, the MDE and `pValue` use (see the module header).
 */
export function binomialUpperTail(hits: number, n: number): number {
  if (n <= 0) return 1
  if (hits <= 0) return 1
  let tail = 0
  for (let k = Math.max(0, Math.ceil(hits)); k <= n; k += 1) {
    tail += binomialPmf(k, n)
  }
  return Math.min(1, tail)
}

export function binomialTwoSided(hits: number, n: number): number {
  if (n <= 0) return 1
  const observedDeviation = Math.abs(hits / n - 0.5)
  let p = 0
  for (let k = 0; k <= n; k++) {
    if (Math.abs(k / n - 0.5) >= observedDeviation - 1e-12) {
      p += binomialPmf(k, n)
    }
  }
  return p > 1 - 1e-9 ? 1 : Math.min(1, p)
}

function binomialPmf(k: number, n: number): number {
  return Math.exp(logChoose(n, k) - n * Math.log(2))
}

function logChoose(a: number, b: number): number {
  let sum = 0
  for (let i = 1; i <= b; i++) sum += Math.log(a - b + i) - Math.log(i)
  return sum
}

export function wilsonInterval(hits: number, n: number, z = 1.959963984540054): [number, number] {
  if (n <= 0) return [0, 1]
  const p = hits / n
  const denominator = 1 + z * z / n
  const center = (p + z * z / (2 * n)) / denominator
  const margin = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / denominator
  return [Math.max(0, center - margin), Math.min(1, center + margin)]
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6
}