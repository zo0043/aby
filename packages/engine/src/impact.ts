/**
 * Price-impact estimators over 5-minute snapshot bars — and the algebra that
 * RETIRED the old "Kyle's lambda" calibration (DS-3 / T0.4).
 *
 * ───────────────────────────────────────────────────────────────────────────
 * THE DEGENERACY PROOF (read this before trusting any "calibrated coefficient")
 * ───────────────────────────────────────────────────────────────────────────
 * The previous estimator fitted, by ordinary least squares with an intercept,
 *
 *     |r_t| = intercept + λ · (V_t / V̄)                                    (1)
 *
 * on ONE snapshot's bars, where V̄ is the mean volume of the *regressed* bars
 * (bars 2..n of the window), so the regressor is centred at 1 BY CONSTRUCTION
 * (mean(V_t / V̄) ≡ 1 exactly). For any OLS fit with an intercept on that
 * sample,
 *
 *     intercept + λ · mean(x) = mean(y)          (normal equation)
 *     ⇒ intercept + λ · 1     = mean|r|          (because mean(x) ≡ 1)
 *     ⇒ intercept + λ         = mean|r|   IDENTICALLY.                       (2)
 *
 * The old mapping then mapped the coefficient as
 *
 *     coef = (intercept + λ) / σ_5m = mean|r| / σ_5m                          (3)
 *
 * where σ is the standard deviation of the SIGNED returns of the same window
 * (what `estimateBaselineVol` returns). By (2) this does not depend on volume
 * at all. For an approximately normal return series E|r| / σ = √(2/π) =
 * 0.79788 — a mathematical constant, not a measurement. (Careful: the ratio of
 * mean|r| to the sd of |r| is 1.323, not 0.798; the degenerate constant is
 * defined against the SIGNED sd, and `shape` below uses exactly that.)
 * Empirically on 23 real 510300 snapshots (3) reproduces 0.75 ± 0.05 on
 * near-normal windows — every day inside [0.62, 0.86] — while genuinely
 * fat-tailed windows move it to ~1.2. That variation tracks the return
 * DISTRIBUTION, never liquidity. The `R² < 0.05` gate flipped the coefficient
 * discontinuously to the 1.5 fallback and back (0.75 → 1.50, a 1.9× jump)
 * depending on whether volume happened to correlate with |r| that day.
 *
 * Honest boundary: intraday bars carry volume but NOT signed order flow, so
 * volume is a proxy for "at least one side is acting decisively". None of the
 * estimands below is Kyle's λ (which needs signed flow); they are labelled
 * with what they actually are.
 *
 * ───────────────────────────────────────────────────────────────────────────
 * WHAT REPLACES IT
 * ───────────────────────────────────────────────────────────────────────────
 * 1. `estimateShape` (the former estimator) — kept ONLY as a documented pin
 *    for the degeneracy above and for the volume↔|r| correlation diagnostic.
 *    It now reports mean|r|/σ_signed as `shape` instead of pretending a λ
 *    regression produced a coefficient. It is NOT a calibration input.
 * 2. `estimateAmihud` — Amihud illiquidity: mean(|r_t| / amount_t) with
 *    amount = close × volume (CNY). Reported in A-share-readable units as
 *    bps of |return| per 1e8 CNY (亿元) traded: value = mean(|r|/amount)×1e12.
 *    Real input; varies with liquidity by construction.
 * 3. `estimateSqrtImpact` — square-root impact elasticity. Regresses |r_t| on
 *    (V_t / V̄)^0.5 WITH day-demeaning: both sides are centred on their own
 *    day's means, then the centred pairs are pooled. Day-level shifts (a busy
 *    day is also a volatile day — on the real snapshots corr(day volume,
 *    day |r|) = 0.63) would otherwise be read as elasticity. `pooledBeta`
 *    reports the naive comparator (one global volume normalisation, no
 *    demeaning) so the difference is visible rather than asserted:
 *    on the 23 real snapshots the demeaned slope is 8.3e-4 and the naive
 *    pooled slope 8.1e-4 — nearly equal THERE, because 510300's day-level
 *    clustering is modest once the √ compression is applied. The synthetic
 *    two-day fixture in impact.test.ts shows the failure mode at full strength
 *    (naive slope ≈ 8× the true elasticity), which is why demeaning is
 *    unconditional here rather than data-dependent.
 *    Returns β + OLS se (homoskedasticity assumed, stated plainly) + r2 + n and
 *    refuses on small samples or sxx ≤ 0.
 *
 * The engine coefficient is derived from an honest estimate only when one is
 * valid, and otherwise keeps the documented default; `calibrateImpact` records
 * which path ran so run artifacts can say so (`impactSource`).
 */

import type { Bar } from '@aby/contracts'
import type { StructuralParameters } from '@aby/contracts'

// ── legacy estimator (retired from calibration; kept as a documentation pin) ──

/** Minimum bars for a trustworthy estimate (below this the signal is noise). */
export const IMPACT_MIN_BARS = 20
/** Threshold of the RETIRED `R² < 0.05` gate. NO LONGER APPLIED anywhere in this
 * module: it is kept only so tests and docs can name the historical value that
 * produced the 0.75 → 1.50 discontinuity on 9 of 23 real days. */
export const IMPACT_MIN_R2 = 0.05

/**
 * Legacy DS-3 shape estimate. MATHEMATICALLY DEGENERATE as a λ estimate — see
 * the file-top proof: `shape` ≡ mean|r|/σ ≡ √(2/π) for near-normal returns and
 * `intercept + lambda` ≡ mean|r| regardless of volume. Kept only so the
 * degeneracy is pinned by a test and so the volume↔|r| correlation is still
 * reported as a diagnostic.
 */
export interface ImpactShapeEstimate {
  /** Kept for API compatibility = intercept + lambda ≡ mean|r| (proof eq. 2). */
  lambda: number
  /** On the legacy scale: the volume-independent part reported by the old fit. */
  intercept: number
  /** mean|r|/σ — the quantity the old coefficient actually was (eq. 3). */
  shape: number
  /** R² of the (meaningless-for-λ) legacy fit. */
  r2: number
  /** Number of bars used. */
  bars: number
  /** Pearson correlation between (V/V̄)^0.5 and |Δlog price|. */
  volumePriceCorr: number
  /** Method identifier — surfaced in the UI verbatim. */
  method: 'volume-proxy-ols'
  /** Snapshot date the estimate was computed from. */
  asOf: string
}

/**
 * Estimate the legacy DS-3 shape. Do NOT interpret `lambda` as Kyle's λ: the
 * file-top proof shows intercept + λ ≡ mean|r| for the fit used here.
 *
 * Returns null when the sample is insufficient (kept for behavioural parity
 * with the old code path).
 */
export function estimateShape(bars: Bar[], asOf: string): ImpactShapeEstimate | null {
  const { absReturns, signedReturns, relVolumes } = pairedBars(bars)
  if (absReturns.length < IMPACT_MIN_BARS) return null

  const meanReturn = mean(absReturns)
  const meanRelVolume = mean(relVolumes)
  const sVV = sum(relVolumes.map((value) => (value - meanRelVolume) ** 2))
  if (sVV <= 0) return null
  const sVR = sum(relVolumes.map((value, index) => (value - meanRelVolume) * (absReturns[index]! - meanReturn)))
  const lambda = sVR / sVV
  const intercept = meanReturn - lambda * meanRelVolume
  const ssTot = sum(absReturns.map((value) => (value - meanReturn) ** 2))
  const r2 = ssTot > 0 ? Math.max(0, (sVR * sVR) / (sVV * ssTot)) : 0
  const sdV = Math.sqrt(sVV / absReturns.length)
  const sdR = Math.sqrt(ssTot / absReturns.length)
  const volumePriceCorr = sdV > 0 && sdR > 0 ? sVR / absReturns.length / (sdV * sdR) : 0
  // σ is the sd of SIGNED returns — the denominator the retired coefficient used
  // (estimateBaselineVol). Dividing by sd(|r|) instead would inflate the ratio
  // to 1.323 and break the √(2/π) reading, which is the whole point of this pin.
  const signedSd = populationSd(signedReturns)

  return {
    // By eq. (2) intercept + lambda ≡ mean|r|; exposed under the legacy names so
    // existing consumers keep seeing exactly the same numbers.
    lambda,
    intercept,
    shape: signedSd > 0 ? meanReturn / signedSd : 0,
    r2,
    bars: absReturns.length,
    volumePriceCorr,
    method: 'volume-proxy-ols',
    asOf,
  }
}

/**
 * The old mapping (eq. 3): coef = (intercept + λ) / σ. Kept ONLY so a test can
 * run the exact retired formula and show it returns ~√(2/π) on any near-normal
 * series. Not used by the engine any more.
 */
export function legacyImpactCoefficientFrom(
  estimate: ImpactShapeEstimate | null,
  baselineVol: number,
): number {
  if (!estimate || !(baselineVol > 0)) return DEFAULT_IMPACT_COEFFICIENT
  const raw = (estimate.intercept + estimate.lambda) / baselineVol
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_IMPACT_COEFFICIENT
  return Math.min(3, Math.max(0.5, raw))
}

// ── honest estimand 1: Amihud illiquidity ───────────────────────────────────

/** Minimum usable bars for an Amihud estimate; below this we refuse. */
export const AMIHUD_MIN_BARS = 10

export interface AmihudEstimate {
  /** mean(|r_t| / amount_t) × 1e12 — bps of |return| per 1e8 CNY (亿元) traded. */
  value: number
  /** Number of (return, amount) pairs used. */
  n: number
  /** The scale factor baked into `value`, stated explicitly for readers. */
  scale: 1e12
  /** Human-readable unit string, surfaced verbatim. */
  units: 'bps per 1e8 CNY'
  method: 'amihud'
  /** Snapshot date the estimate was computed from ('' when pooled across days). */
  asOf: string
}

export type RefusalReason =
  | 'insufficient-bars'
  | 'no-positive-amount'
  | 'zero-volume-dispersion'
  | 'non-finite'

export interface Refused {
  refused: true
  reason: RefusalReason
  /** Number of usable observations; 0 when the sample never formed. */
  n: number
}

export type AmihudResult = AmihudEstimate | Refused

/**
 * Amihud (2002) illiquidity: the absolute return per unit of traded value,
 * mean(|r_t| / amount_t), where amount_t = close_t × volume_t (CNY), reported
 * as bps of |return| per 1e8 CNY of turnover (a 亿元-sized trade).
 *
 * amount is recomputed from close × volume rather than trusting bar.amount so
 * the estimator is reproducible from the two fields the engine also uses.
 * Returns `{refused:true, reason}` — never a fabricated number — when fewer
 * than AMIHUD_MIN_BARS usable pairs exist or no positive amount is present.
 */
export function estimateAmihud(bars: Bar[], asOf = ''): AmihudResult {
  const usable = usableBars(bars)
  if (usable.length < AMIHUD_MIN_BARS + 1) return { refused: true, reason: 'insufficient-bars', n: Math.max(0, usable.length - 1) }
  const samples: number[] = []
  for (let index = 1; index < usable.length; index += 1) {
    const previous = usable[index - 1]!
    const current = usable[index]!
    const amount = current.close * current.volume
    if (!(amount > 0)) continue
    if (!(previous.close > 0)) continue
    const logReturn = Math.log(current.close / previous.close)
    if (!Number.isFinite(logReturn)) continue
    samples.push(Math.abs(logReturn) / amount)
  }
  if (samples.length === 0) return { refused: true, reason: 'no-positive-amount', n: 0 }
  if (samples.length < AMIHUD_MIN_BARS) return { refused: true, reason: 'insufficient-bars', n: samples.length }
  // ×1e12 turns (return per CNY) into bps per 1e8 CNY: ×1e4 for bps, ×1e8 for 亿元.
  const value = mean(samples) * 1e12
  if (!Number.isFinite(value)) return { refused: true, reason: 'non-finite', n: samples.length }
  return { value, n: samples.length, scale: 1e12, units: 'bps per 1e8 CNY', method: 'amihud', asOf }
}

// ── honest estimand 2: square-root impact elasticity, day-demeaned ──────────

/** Minimum observations per regression before we refuse to report a slope. */
export const SQRT_IMPACT_MIN_N = 12

export interface SqrtImpactEstimate {
  /** Slope of |r| on (V/V̄)^0.5 within day-demeaned space: units |r| per unit regressor. */
  beta: number
  /** OLS standard error of beta (homoskedasticity-assuming, stated plainly). */
  se: number
  /** R² of the within-day-demeaned regression (0..1). */
  r2: number
  /** Pooled observation count across all contributing days. */
  n: number
  /** Days that contributed at least one demeaned pair. */
  days: number
  /** Diagnostics: pooled (NOT demeaned) slope, to show how misleading it is. */
  pooledBeta: number
  method: 'sqrt-elasticity-within-day'
  /** Snapshot date; multiple dates when pooled. */
  asOf: string
}

export type SqrtImpactResult = SqrtImpactEstimate | Refused

export interface SqrtImpactOptions {
  /** Bars grouped by day; must each be one trading day. At least 1 group. */
  days: Bar[][]
  asOf?: string
}

/**
 * Square-root impact elasticity with DAY-DEMEANING.
 *
 * Within each day d, both sides are centred on that day's own means:
 *   |r_t| - mean_d|r|  =  β · ( (V_t/V̄_d)^0.5 - mean_d(V/V̄)^0.5 ) + ε
 * and then the centred pairs from all days are pooled into one OLS slope.
 * This is the fixed-effects estimator: it removes the day-level variation
 * (volatility regimes, volume regimes) that otherwise dominates a pooled fit.
 * `pooledBeta` is reported alongside purely as the contrast.
 *
 * Refuses (never fabricates) when: pooled n < SQRT_IMPACT_MIN_N, fewer than
 * one complete day, sxx ≤ 0 (no volume dispersion), or a non-finite slope.
 */
export function estimateSqrtImpact(options: SqrtImpactOptions): SqrtImpactResult {
  const asOf = options.asOf ?? (options.days.flat()[0]?.tradeDate ?? '')
  const xs: number[] = []
  const ys: number[] = []
  let days = 0
  for (const day of options.days) {
    const usable = usableBars(day)
    if (usable.length < 2) continue
    // V̄ over the regressed bars, same convention as pairedBars.
    const meanVolume = mean(usable.slice(1).map((bar) => bar.volume))
    if (!(meanVolume > 0)) continue
    const dayX: number[] = []
    const dayY: number[] = []
    for (let index = 1; index < usable.length; index += 1) {
      const previous = usable[index - 1]!
      const current = usable[index]!
      if (!(previous.close > 0) || !(current.close > 0)) continue
      const logReturn = Math.log(current.close / previous.close)
      if (!Number.isFinite(logReturn)) continue
      dayX.push(Math.sqrt(Math.max(0, current.volume / meanVolume)))
      dayY.push(Math.abs(logReturn))
    }
    if (dayX.length < 2) continue
    const mx = mean(dayX)
    const my = mean(dayY)
    for (let index = 0; index < dayX.length; index += 1) {
      xs.push(dayX[index]! - mx)
      ys.push(dayY[index]! - my)
    }
    days += 1
  }
  const n = xs.length
  if (days === 0 || n < SQRT_IMPACT_MIN_N) return { refused: true, reason: 'insufficient-bars', n }
  const sxx = sum(xs.map((value) => value * value))
  if (!(sxx > 0)) return { refused: true, reason: 'zero-volume-dispersion', n }
  const sxy = sum(xs.map((value, index) => value * ys[index]!))
  const beta = sxy / sxx
  const syy = sum(ys.map((value) => value * value))
  const residuals = xs.map((value, index) => ys[index]! - beta * value)
  const rss = sum(residuals.map((value) => value * value))
  const r2 = syy > 0 ? Math.max(0, Math.min(1, 1 - rss / syy)) : 0
  const se = n > 2 ? Math.sqrt((rss / (n - 2)) / sxx) : Number.NaN
  const pooledBeta = pooledSlope(options.days)
  if (!Number.isFinite(beta) || !Number.isFinite(se)) return { refused: true, reason: 'non-finite', n }
  return {
    beta,
    se,
    r2,
    n,
    days,
    pooledBeta,
    method: 'sqrt-elasticity-within-day',
    asOf,
  }
}

/**
 * The NAIVE comparator reported alongside beta: one global volume
 * normalisation, no day-demeaning. This is what a pooled fit does when it
 * ignores the day structure, and it is what the audit warns about: busy days
 * are also volatile days (corr 0.63 on the real snapshots), so their
 * day-level difference is read as elasticity. Diagnostic only — never used by
 * the engine.
 */
function pooledSlope(daysBars: Bar[][]): number {
  const perDay: Array<{ volume: number[]; absReturns: number[] }> = []
  for (const day of daysBars) {
    const usable = usableBars(day)
    if (usable.length < 2) continue
    const volume: number[] = []
    const absReturns: number[] = []
    for (let index = 1; index < usable.length; index += 1) {
      const previous = usable[index - 1]!
      const current = usable[index]!
      if (!(previous.close > 0) || !(current.close > 0)) continue
      const logReturn = Math.log(current.close / previous.close)
      if (!Number.isFinite(logReturn)) continue
      volume.push(current.volume)
      absReturns.push(Math.abs(logReturn))
    }
    if (volume.length > 0) perDay.push({ volume, absReturns })
  }
  const globalVolume = mean(perDay.flatMap((day) => day.volume))
  if (!(globalVolume > 0)) return Number.NaN
  const xs = perDay.flatMap((day) => day.volume.map((value) => Math.sqrt(Math.max(0, value / globalVolume))))
  const ys = perDay.flatMap((day) => day.absReturns)
  const n = xs.length
  if (n < 2) return Number.NaN
  const mx = mean(xs)
  const my = mean(ys)
  const sxx = sum(xs.map((value) => (value - mx) ** 2))
  if (!(sxx > 0)) return Number.NaN
  const sxy = sum(xs.map((value, index) => (value - mx) * (ys[index]! - my)))
  return sxy / sxx
}

// ── engine coefficient: honest path first, documented default otherwise ─────

/**
 * Documented fallback used by advanceMarket whenever no honest estimate is
 * valid. This is a DESIGN PARAMETER (matches DEFAULT_STRUCTURAL_PARAMETERS),
 * not a measurement — the run artifacts record `impactSource:'default'` so no
 * reader can mistake it for calibration.
 */
export const DEFAULT_IMPACT_COEFFICIENT = 1.5
/** Sane band for a calibrated coefficient (mirrors STRUCTURAL_RANGES). */
export const IMPACT_COEFFICIENT_BAND: readonly [number, number] = [0.5, 3]

/** Which path produced the engine's impact coefficient, recorded in artifacts. */
export type ImpactSource = 'amihud' | 'sqrt-elasticity' | 'shape-degenerate' | 'default'

export interface ImpactCalibration {
  /** Coefficient actually fed into the engine's structural parameters. */
  coefficient: number
  /** Which path produced it. */
  source: ImpactSource
  /** Unclamped honest estimate (NaN when the honest path is unavailable). */
  rawCoefficient: number
  /** True when the honest estimate had to be clamped into the sane band. */
  clamped: boolean
  /** Tick volatility used to normalise the elasticity (return units). */
  baselineVol: number
  /** The honest estimates (null when refused), always reported. */
  amihud: AmihudResult
  sqrtImpact: SqrtImpactResult
  /** Legacy shape (degenerate) — diagnostic only, never a calibration input. */
  shape: ImpactShapeEstimate | null
  /** Documented constant kept available in the artifact. */
  default: number
  /** Bars usable per day and how many days were supplied. */
  barsPerDay: number
  days: number
  /** Why the default was used ('' when a calibrated path was taken). */
  reason: string
}

/**
 * Depth-to-bar-volume ratio implied by pricing.estimateDepth: the engine's book
 * depth is 3× a typical bar's volume. Used by the coefficient mapping below.
 */
export const DEPTH_TO_BAR_VOLUME = 3

/**
 * Refuse thresholds for the coefficient itself: a NON-POSITIVE elasticity
 * contradicts the square-root-impact model (a bigger participation must not
 * predict a smaller absolute move) and is noise, not a measurement.
 */

/**
 * Map a valid within-day √-impact elasticity onto the engine coefficient.
 *
 * DIMENSIONALITY. β is measured in RETURN units:
 *     |r_t| ≈ a + β · (V_t/V̄)^0.5                        [β: return per √ratio]
 * The engine coefficient is DIMENSIONLESS:
 *     Δlog p = coef · vol · √|imb| ,   imb = netImbalance / depth
 * so it must be `coef = Δlog p / vol` at full depth. The two are identified as
 * follows, and the identification is the honest part of this mapping:
 *
 *   • the engine's book depth is DEPTH_TO_BAR_VOLUME × V̄ (pricing.estimateDepth),
 *     so a full-depth order (imb = 1) is √3 ≈ 1.732× a typical bar's volume;
 *   • a full-depth order therefore corresponds to the measured regime at
 *     √(V/V̄) = √3;
 *   • matching the engine's full-depth move `coef · vol` to the measured
 *     `β · √3` gives
 *
 *         coef = √3 · β / vol                                    [dimensionless]
 *
 * `vol` is the same tick volatility the engine passes to advanceMarket
 * (estimateBaselineVol), so the division is between two return quantities.
 * Dropping the /vol would compare a return to a dimensionless number (the
 * earlier draft did exactly that and produced coefficients 1e-3× too small);
 * dropping √3 would understate the depth by 41%.
 *
 * Returns null (→ documented default) when the elasticity is refused,
 * non-positive, or non-finite. A POSITIVE estimate outside the structural band
 * is clamped and flagged `clamped`, matching how the engine treats every other
 * structural parameter (STRUCTURAL_RANGES) rather than silently substituting a
 * 12×-larger default.
 */
export function impactCoefficientFromSqrt(
  estimate: SqrtImpactResult,
  baselineVol: number,
): { coefficient: number; rawCoefficient: number; clamped: boolean } | null {
  if ('refused' in estimate) return null
  if (!(baselineVol > 0) || !Number.isFinite(baselineVol)) return null
  const beta = estimate.beta
  if (!Number.isFinite(beta) || beta <= 0) return null
  const raw = (Math.sqrt(DEPTH_TO_BAR_VOLUME) * beta) / baselineVol
  if (!Number.isFinite(raw) || raw <= 0) return null
  const [min, max] = IMPACT_COEFFICIENT_BAND
  const coefficient = Math.min(max, Math.max(min, raw))
  return {
    coefficient: Math.round(coefficient * 1e6) / 1e6,
    rawCoefficient: raw,
    clamped: raw < min || raw > max,
  }
}

/**
 * Tick volatility of a bar series, mirroring pricing.estimateBaselineVol
 * (sample sd of close-to-close simple returns, clamped to [3e-4, 3e-2]).
 *
 * Duplicated instead of imported because pricing.ts imports this module; the
 * engine always passes its own already-computed value, so this local copy only
 * serves callers that hand over raw bars.
 */
export function baselineVolOf(bars: Bar[]): number {
  if (bars.length < 3) return 0.0012
  const usable = usableBars(bars)
  const returns: number[] = []
  for (let index = 1; index < usable.length; index += 1) returns.push(usable[index]!.close / usable[index - 1]!.close - 1)
  if (returns.length < 2) return 0.0012
  const center = mean(returns)
  const variance = sum(returns.map((value) => (value - center) ** 2)) / (returns.length - 1)
  return Math.min(0.03, Math.max(0.0003, Math.sqrt(variance)))
}

/**
 * Calibrate the engine's impact coefficient from one snapshot's bars.
 *
 * Precedence: sqrt-elasticity (honest, positive, banded) → DEFAULT. Amihud is
 * reported in the artifact as a liquidity diagnostic but is deliberately NOT
 * a coefficient input: it measures return-per-notional, which needs the book
 * depth to become an impact, and its real-data values (2.4–7.3 raw) put it at
 * or beyond the top of the structural band on most days. `source` therefore
 * never says 'amihud' for the coefficient today; the union member keeps the
 * artifact schema stable if that changes.
 *
 * Deterministic: pure function of the bars, no RNG, no clock.
 */
export function calibrateImpact(bars: Bar[], asOf: string, baselineVol?: number): ImpactCalibration {
  const shape = estimateShape(bars, asOf)
  const amihud = estimateAmihud(bars, asOf)
  const sqrtImpact = estimateSqrtImpact({ days: [bars], asOf })
  const usable = usableBars(bars)
  const vol = baselineVol !== undefined && Number.isFinite(baselineVol) && baselineVol > 0
    ? baselineVol
    : baselineVolOf(bars)
  const base = {
    amihud,
    sqrtImpact,
    shape,
    default: DEFAULT_IMPACT_COEFFICIENT,
    baselineVol: vol,
    rawCoefficient: Number.NaN,
    clamped: false,
    barsPerDay: Math.max(0, usable.length - 1),
    days: 1,
  }
  if ('refused' in sqrtImpact) {
    return {
      ...base,
      coefficient: DEFAULT_IMPACT_COEFFICIENT,
      source: 'default',
      reason: `sqrt-elasticity refused: ${sqrtImpact.reason} (n=${sqrtImpact.n})`,
    }
  }
  const mapped = impactCoefficientFromSqrt(sqrtImpact, vol)
  if (mapped === null) {
    const why = sqrtImpact.beta <= 0
      ? `sqrt-elasticity beta ${sqrtImpact.beta.toFixed(6)} ≤ 0 (contradicts the √-impact model)`
      : `no usable tick volatility (baselineVol=${vol})`
    return { ...base, coefficient: DEFAULT_IMPACT_COEFFICIENT, source: 'default', reason: why }
  }
  return {
    ...base,
    coefficient: mapped.coefficient,
    rawCoefficient: mapped.rawCoefficient,
    clamped: mapped.clamped,
    source: 'sqrt-elasticity',
    reason: mapped.clamped
      ? `honest coefficient ${mapped.rawCoefficient.toFixed(3)} clamped into structural band [${IMPACT_COEFFICIENT_BAND[0]}, ${IMPACT_COEFFICIENT_BAND[1]}]`
      : '',
  }
}

/**
 * What `estimateImpact` hands back: the legacy shape fields plus the honest
 * estimates and the resulting calibration, so a caller can render the number
 * AND the provenance that produced it.
 */
export interface ImpactEstimate extends ImpactShapeEstimate {
  amihud: AmihudResult
  sqrtImpact: SqrtImpactResult
  calibration: ImpactCalibration
}

/**
 * Backwards-compatible estimator entry point, kept because
 * `runtime.ts#getImpactCalibration` (and the panel it feeds) is outside this
 * ticket's write scope. Same signature and same null behaviour as before.
 *
 * The legacy fields are returned unchanged so the existing panel keeps
 * rendering, but they are NOT a calibration input any more: the honest
 * estimands and the resulting calibration ride alongside, and the panel's
 * coefficient now comes from `.calibration`.
 */
export function estimateImpact(bars: Bar[], asOf: string): ImpactEstimate | null {
  const shape = estimateShape(bars, asOf)
  if (!shape) return null
  const baselineVol = baselineVolOf(bars)
  return {
    ...shape,
    amihud: estimateAmihud(bars, asOf),
    sqrtImpact: estimateSqrtImpact({ days: [bars], asOf }),
    calibration: calibrateImpact(bars, asOf, baselineVol),
  }
}

/**
 * Backwards-compatible coefficient shim for the host panel.
 *
 * Returns the honest calibrated coefficient when the estimate carries one, so
 * the panel and the engine can never disagree; a null estimate (or a bare
 * legacy shape with no calibration attached) gets the documented default.
 *
 * `baselineVol` is accepted for signature compatibility and IGNORED: the
 * caller's value is already inside `estimate.calibration.baselineVol`, and
 * dividing the legacy mean|r| by it is exactly the degenerate √(2/π) mapping
 * this ticket retired.
 */
export function impactCoefficientFrom(
  estimate: ImpactShapeEstimate | null | undefined,
  baselineVol: number,
): number {
  void baselineVol
  const calibration = estimate && 'calibration' in estimate ? (estimate as ImpactEstimate).calibration : undefined
  if (!calibration) return DEFAULT_IMPACT_COEFFICIENT
  if (!Number.isFinite(calibration.coefficient) || calibration.coefficient <= 0) return DEFAULT_IMPACT_COEFFICIENT
  return calibration.coefficient
}

/**
 * Structural parameters tagged with the calibration provenance, so a persisted
 * run artifact records which impact path ran instead of only the number.
 *
 * `StructuralParameters` is a shared contract owned elsewhere and does not yet
 * carry this field, so the tag rides along as an extra JSON key: the single
 * cast below is the only widening in this module, and it is deliberate.
 */
export function structuralWithImpactSource(
  structural: StructuralParameters,
  calibration: Pick<ImpactCalibration, 'coefficient' | 'source'>,
): StructuralParameters {
  const tagged = {
    ...structural,
    impactCoefficient: calibration.coefficient,
    impactSource: calibration.source,
  }
  return tagged as unknown as StructuralParameters
}

// ── small numeric helpers (deterministic, no RNG) ───────────────────────────

function usableBars(bars: Bar[]): Bar[] {
  return bars
    .filter((bar) => Number.isFinite(bar.close) && bar.close > 0 && Number.isFinite(bar.volume) && bar.volume >= 0)
    .slice()
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
}

/**
 * Return/volume pairs for the legacy fit.
 *
 * V̄ is the mean volume over the REGRESSED bars (bars 2..n), not over the whole
 * window, so mean(V_t / V̄) ≡ 1 exactly and the identity intercept + λ ≡ mean|r|
 * holds to machine precision (proof eq. 2). `signedReturns` is carried so the
 * shape ratio can use the sd of SIGNED returns — the quantity the retired
 * coefficient actually divided by.
 */
function pairedBars(bars: Bar[]): { absReturns: number[]; signedReturns: number[]; relVolumes: number[] } {
  const usable = usableBars(bars)
  const empty = { absReturns: [], signedReturns: [], relVolumes: [] }
  if (usable.length < IMPACT_MIN_BARS + 1) return empty
  const regressed = usable.slice(1)
  const meanVolume = mean(regressed.map((bar) => bar.volume))
  if (!(meanVolume > 0)) return empty
  const absReturns: number[] = []
  const signedReturns: number[] = []
  const relVolumes: number[] = []
  for (let index = 1; index < usable.length; index += 1) {
    const previous = usable[index - 1]!.close
    const current = usable[index]!.close
    if (!(previous > 0) || !(current > 0)) continue
    const logReturn = Math.log(current / previous)
    absReturns.push(Math.abs(logReturn))
    signedReturns.push(logReturn)
    relVolumes.push(usable[index]!.volume / meanVolume)
  }
  return { absReturns, signedReturns, relVolumes }
}

function populationSd(values: number[]): number {
  if (values.length === 0) return 0
  const center = mean(values)
  return Math.sqrt(sum(values.map((value) => (value - center) ** 2)) / values.length)
}

function mean(values: number[]): number {
  if (values.length === 0) return 0
  return sum(values) / values.length
}

function sum(values: number[]): number {
  let total = 0
  for (const value of values) total += value
  return total
}
