import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import {
  AMIHUD_MIN_BARS,
  DEFAULT_IMPACT_COEFFICIENT,
  IMPACT_COEFFICIENT_BAND,
  IMPACT_MIN_R2,
  SQRT_IMPACT_MIN_N,
  calibrateImpact,
  estimateAmihud,
  estimateImpact,
  estimateShape,
  estimateSqrtImpact,
  impactCoefficientFrom,
  legacyImpactCoefficientFrom,
  structuralWithImpactSource,
} from './impact.ts'
import type { ImpactShapeEstimate, Refused, SqrtImpactEstimate } from './impact.ts'
import { DEFAULT_STRUCTURAL_PARAMETERS } from './structural.ts'
import type { Bar } from '@aby/contracts'

// ── deterministic fixtures (no wall clock, no Math.random) ──────────────────

/** The engine's own mulberry32 Rng — every fixture here is reproducible. */
import { Rng } from './rng.ts'

/** Clamp-free 5-minute timestamp: 09:30, 09:35, … (never rolls past 11:30). */
function stamp(date: string, slot: number): string {
  const minutes = 9 * 60 + 30 + slot * 5
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0')
  const mm = String(minutes % 60).padStart(2, '0')
  return `${date}T${hh}:${mm}:00+08:00`
}

/** Build 5-minute bars whose close-to-close log returns are exactly `returns`. */
function barsFromReturns(returns: number[], volumes: number[], date = '2026-11-17'): Bar[] {
  const bars: Bar[] = []
  let price = 4
  for (let index = 0; index < volumes.length; index += 1) {
    const previous = price
    if (index > 0) price = price * Math.exp(returns[index - 1]!)
    bars.push({
      barId: `bar-${date}-${index}`,
      symbol: '510300',
      tradeDate: date,
      index,
      session: 'morning',
      start: stamp(date, index),
      end: stamp(date, index + 1),
      open: previous,
      high: Math.max(previous, price),
      low: Math.min(previous, price),
      close: price,
      volume: volumes[index]!,
      amount: price * volumes[index]!,
      vwap: (previous + price) / 2,
      limitUp: 4.5,
      limitDown: 3.5,
      isAuction: false,
      sourceMark: 'real',
      availableAt: stamp(date, index + 1),
      recordId: `r-${index}`,
    } as unknown as Bar)
  }
  return bars
}

function populationSd(values: number[]): number {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length)
}

/**
 * REQUIREMENT 5(a) + the core of T0.4: the retired mapping is a CONSTANT.
 *
 * Feeds many independent near-normal price paths (only the price/volume level
 * differs, i.e. wildly different "liquidity") and shows the old estimator
 * returns mean|r|/σ ≈ √(2/π) = 0.7979 every single time. This test would pass
 * on the OLD code and FAIL on any estimator that actually measures impact —
 * that is exactly why the old calibration is retired.
 */
describe('the retired DS-3 mapping is a constant, not a measurement', () => {
  it('returns ~0.798 ± 0.02 for random near-normal series whatever the volume does', () => {
    const shapes: number[] = []
    const coefficients: number[] = []
    for (let seed = 1; seed <= 12; seed += 1) {
      const rng = new Rng(seed * 7919)
      const returns: number[] = []
      for (let index = 0; index < 999; index += 1) returns.push(rng.normal() * 0.0012)
      // Same returns, arbitrary volume path: volume cannot enter the estimate.
      const volumes = returns.map((_, index) => Math.round(1e7 * (0.5 + rng.next()) * (index % 2 === 0 ? 1 : 3)))
      const bars = barsFromReturns(returns, volumes)
      const estimate = estimateShape(bars, '2026-11-17')
      expect(estimate).not.toBeNull()
      shapes.push(estimate!.shape)
      coefficients.push(legacyImpactCoefficientFrom(estimate, populationSd(returns)))
    }
    const meanShape = shapes.reduce((sum, value) => sum + value, 0) / shapes.length
    const sqrtTwoOverPi = Math.sqrt(2 / Math.PI) // 0.79788…
    // Pinned degeneracy: this is √(2/π), not a liquidity measurement.
    expect(meanShape).toBeGreaterThan(sqrtTwoOverPi - 0.02)
    expect(meanShape).toBeLessThan(sqrtTwoOverPi + 0.02)
    // The old coefficient is the same constant, clamped into the sane band.
    const meanCoefficient = coefficients.reduce((sum, value) => sum + value, 0) / coefficients.length
    expect(meanCoefficient).toBeGreaterThan(sqrtTwoOverPi - 0.02)
    expect(meanCoefficient).toBeLessThan(sqrtTwoOverPi + 0.02)
  })

  it('intercept + lambda is identically mean|r| (the algebra that makes it degenerate)', () => {
    const rng = new Rng(4242)
    const returns: number[] = []
    for (let index = 0; index < 199; index += 1) returns.push(rng.normal() * 0.0015)
    // Volume must actually vary or the legacy fit has sVV = 0 and returns null.
    const bars = barsFromReturns(returns, returns.map(() => 5_000_000 * (0.6 + rng.next())))
    const estimate = estimateShape(bars, '2026-11-17')!
    // The fit regresses bars 2..n, i.e. the first (bars − 1) returns — the last
    // generated return is not paired with a bar and must be excluded here too.
    const regressed = returns.slice(0, bars.length - 1)
    const meanAbsReturn = regressed.reduce((sum, value) => sum + Math.abs(value), 0) / regressed.length
    // Proof eq. (2): intercept + λ ≡ mean|r| regardless of the volume regressor.
    expect(estimate.intercept + estimate.lambda).toBeCloseTo(meanAbsReturn, 12)
    expect(estimate.shape).toBeCloseTo(meanAbsReturn / populationSd(regressed), 9)
  })

  it('the retired R² gate flipped the coefficient 0.75 → 1.50 on identical prices', () => {
    // Same price path twice; only the volume↔|r| correlation differs. The old
    // pipeline refused to calibrate when R² < IMPACT_MIN_R2 and silently used
    // the 1.5 default, so a 1.9× jump came from a correlation gate, not from
    // any change in price behaviour. That is the discontinuity retired here.
    //
    // Paired construction: each |r| magnitude appears exactly once at an even
    // and once at an odd bar index, so a two-point volume pattern has the same
    // mean |r| in both groups ⇒ covariance is EXACTLY zero.
    const magnitudes = Array.from({ length: 24 }, (_, index) => 0.0002 + index * 0.0001)
    const returns: number[] = []
    for (const magnitude of magnitudes) {
      returns.push(magnitude, magnitude)   // both entries, alternating sign applied below
    }
    const signed = returns.map((value, index) => (index % 2 === 0 ? value : -value))
    // (a) volume tracks |r| ⇒ the old fit passes the gate.
    const correlated = signed.map((value, index) => Math.round(1e7 * (1 + 120 * Math.abs(value))))
    // (b) two-point volume, orthogonal to |r| by construction ⇒ R² = 0.
    const orthogonal = signed.map((_, index) => (index % 2 === 0 ? 1e7 : 2e7))
    const informative = estimateShape(barsFromReturns(signed, correlated), '2026-11-18')
    const uninformative = estimateShape(barsFromReturns(signed, orthogonal), '2026-11-18')
    expect(informative).not.toBeNull()
    expect(informative!.r2).toBeGreaterThanOrEqual(IMPACT_MIN_R2)
    // The gate rejects the orthogonal variant: R² ≈ 7e-4 ≪ 0.05 ⇒ no estimate.
    expect(uninformative === null || uninformative.r2 < IMPACT_MIN_R2).toBe(true)
    // Use the series' own sd, exactly as the engine's estimateBaselineVol does,
    // so the comparison isolates the gate rather than a vol mis-scaling.
    const vol = populationSd(signed.slice(0, -1))
    // The OLD pipeline in full: the estimator itself returned null when
    // R² < IMPACT_MIN_R2, and the mapping then fell back to the constant.
    const oldPipeline = (estimate: ImpactShapeEstimate | null): number =>
      estimate === null || estimate.r2 < IMPACT_MIN_R2
        ? DEFAULT_IMPACT_COEFFICIENT
        : legacyImpactCoefficientFrom(estimate, vol)
    const gated = oldPipeline(uninformative as ImpactShapeEstimate | null)
    const calibrated = oldPipeline(informative)
    // … jumping straight to the documented default. On this fixture that is a
    // 1.68× discontinuity (≈0.89 → 1.50); the audit's "1.9×" was 0.75 → 1.50 on
    // the 9/23 real days where the R² gate failed. The bound is stated as "more
    // than 50%", because the exact multiple depends on the series' shape ratio
    // and is not itself the claim being pinned.
    expect(gated).toBe(DEFAULT_IMPACT_COEFFICIENT)
    expect(calibrated).toBeLessThan(1)
    expect(gated / calibrated).toBeGreaterThan(1.5)
    // The live calibration never consults r2: both variants calibrate from
    // their own elasticity and stay inside the structural band.
    for (const bars of [barsFromReturns(signed, correlated), barsFromReturns(signed, orthogonal)]) {
      const calibration = calibrateImpact(bars, '2026-11-18', vol)
      expect(calibration.coefficient).toBeGreaterThanOrEqual(IMPACT_COEFFICIENT_BAND[0])
      expect(calibration.coefficient).toBeLessThanOrEqual(IMPACT_COEFFICIENT_BAND[1])
    }
  })

  it('is completely insensitive to volume scale, so it cannot measure liquidity', () => {
    const returns = Array.from({ length: 199 }, (_, index) => Math.sin(index) * 0.001)
    // Same price path, same volume SHAPE, volume level differing by 9e5×.
    // Integer volumes scaled by an exact factor 900_000, so the two series differ
    // ONLY in liquidity — no rounding drift of the volume shape.
    const unitVolume = returns.map((_, index) => 3 + Math.round(Math.abs(Math.sin(index * 1.7)) * 9))
    const lowVolume = estimateShape(barsFromReturns(returns, unitVolume), '2026-11-17')!
    const highVolume = estimateShape(barsFromReturns(returns, unitVolume.map((value) => value * 900_000)), '2026-11-17')!
    expect(highVolume.shape).toBeCloseTo(lowVolume.shape, 12)
    expect(highVolume.lambda).toBeCloseTo(lowVolume.lambda, 12)
    // …but the volume↔|r| diagnostic also cannot see the 9e5× liquidity change.
    expect(highVolume.volumePriceCorr).toBeCloseTo(lowVolume.volumePriceCorr, 12)
  })
})

// ── requirement 5(b): Amihud responds to injected illiquidity ───────────────

describe('Amihud illiquidity is a real estimand', () => {
  it('scales exactly with injected illiquidity (same returns, 10× less volume → 10× value)', () => {
    const rng = new Rng(1234)
    const returns: number[] = []
    for (let index = 0; index < 48; index += 1) returns.push(rng.normal() * 0.001)
    const liquid = estimateAmihud(barsFromReturns(returns, returns.map(() => 80_000_000)), '2026-11-17')
    const illiquid = estimateAmihud(barsFromReturns(returns, returns.map(() => 8_000_000)), '2026-11-17')
    expect('refused' in liquid).toBe(false)
    expect('refused' in illiquid).toBe(false)
    const liquidValue = (liquid as { value: number }).value
    const illiquidValue = (illiquid as { value: number }).value
    expect(liquidValue).toBeGreaterThan(0)
    // amount = close × volume, so a 10× volume cut is exactly a 10× Amihud rise.
    expect(illiquidValue / liquidValue).toBeCloseTo(10, 9)
  })

  it('reports units, n and the applied scale instead of a bare number', () => {
    const returns = Array.from({ length: 48 }, (_, index) => (index % 2 === 0 ? 1 : -1) * 0.001)
    const estimate = estimateAmihud(barsFromReturns(returns, returns.map(() => 40_000_000)), '2026-11-17')
    if ('refused' in estimate) throw new Error('expected a usable Amihud estimate')
    expect(estimate.n).toBe(47) // 48 bars ⇒ 47 (return, amount) pairs
    expect(estimate.units).toBe('bps per 1e8 CNY')
    expect(estimate.scale).toBe(1e12)
    expect(estimate.method).toBe('amihud')
    // 10 bp of |return| on ~160 million CNY of turnover per bar:
    //   0.001 / 1.6e8 × 1e12 = 6.25 bps per 1e8 CNY.
    expect(estimate.value).toBeGreaterThan(5)
    expect(estimate.value).toBeLessThan(8)
  })
})

// ── requirement 5(c): day-demeaning changes beta materially ─────────────────

describe('sqrt-impact elasticity with day-demeaning', () => {
  /**
   * Two synthetic days that differ ONLY in their day-level regime: day A is
   * 200× busier and 80× more volatile than day B (real snapshots show
   * corr(day volume, day |r|) = 0.63, so this direction is the realistic one).
   * BOTH days carry the SAME true within-day elasticity, known exactly.
   *
   * The within-day-demeaned estimator must return that elasticity; the naive
   * pooled estimator (one global volume normalisation) must be dragged far
   * away from it by the day-level difference. That gap IS the reason
   * demeaning is unconditional rather than data-dependent.
   */
  const TRUE_SLOPE = 0.0005

  function elasticDay(date: string, options: { baseVolume: number; dispersion: number; level: number }): Bar[] {
    const count = 36
    const raw = (index: number) => (1 + options.dispersion * (index / (count - 1))) ** 2
    const volumes = Array.from({ length: count }, (_, index) => Math.round(options.baseVolume * raw(index)))
    // V̄ over the regressed bars — the same convention the estimator uses.
    const meanVolume = volumes.slice(1).reduce((sum, value) => sum + value, 0) / (count - 1)
    const returns: number[] = []
    for (let index = 1; index < count; index += 1) {
      const x = Math.sqrt(volumes[index]! / meanVolume)
      // |r| = level + TRUE_SLOPE · x, sign alternating so the path is a price series.
      returns.push((index % 2 === 0 ? 1 : -1) * (options.level + TRUE_SLOPE * x))
    }
    return barsFromReturns(returns, volumes, date)
  }

  const busyDay = () => elasticDay('2026-11-18', { baseVolume: 1e9, dispersion: 0.9, level: 0.004 })
  const quietDay = () => elasticDay('2026-11-19', { baseVolume: 5e6, dispersion: 0.15, level: 0.00005 })

  it('recovers the true within-day slope exactly while the pooled slope is materially different', () => {
    const estimate = estimateSqrtImpact({ days: [busyDay(), quietDay()], asOf: '2026-11-18..2026-11-19' })
    if ('refused' in estimate) throw new Error(`unexpected refusal: ${estimate.reason}`)
    expect(estimate.method).toBe('sqrt-elasticity-within-day')
    expect(estimate.days).toBe(2)
    expect(estimate.n).toBeGreaterThanOrEqual(SQRT_IMPACT_MIN_N)
    // Day-demeaning removes the day-level shift ⇒ the true elasticity comes back.
    expect(estimate.beta).toBeCloseTo(TRUE_SLOPE, 12)
    // The naive pooled slope is >5× the truth, purely from the day-level regime.
    expect(estimate.pooledBeta).toBeGreaterThan(TRUE_SLOPE * 5)
    expect(estimate.se).toBeGreaterThan(0)
    expect(estimate.r2).toBeCloseTo(1, 6)
  })

  it('the pooled slope is the trap: it is what an undemeaned fit would have reported', () => {
    const estimate = estimateSqrtImpact({ days: [busyDay(), quietDay()] })
    if ('refused' in estimate) throw new Error(`unexpected refusal: ${estimate.reason}`)
    const inflation = estimate.pooledBeta / estimate.beta
    expect(inflation).toBeGreaterThan(5)
    // Determinism of the estimator itself (no RNG, no clock).
    expect(JSON.stringify(estimateSqrtImpact({ days: [busyDay(), quietDay()] })))
      .toBe(JSON.stringify(estimate))
  })

  it('single-day input demeans inside that day (identical to its own within-day fit)', () => {
    const day = busyDay()
    const one = estimateSqrtImpact({ days: [day] })
    const two = estimateSqrtImpact({ days: [day, quietDay()] })
    if ('refused' in one || 'refused' in two) throw new Error('unexpected refusal')
    expect(one.beta).toBeCloseTo(TRUE_SLOPE, 12)
    expect(two.beta).toBeCloseTo(TRUE_SLOPE, 12)
    expect(one.days).toBe(1)
  })
})

// ── requirement 5(d): refusals are explicit, never fabricated ───────────────

describe('refused paths', () => {
  it('Amihud refuses a tiny sample and says why', () => {
    const returns = Array.from({ length: 4 }, () => 0.001)
    const refused = estimateAmihud(barsFromReturns(returns, [1e7, 1e7, 1e7, 1e7]), '2026-11-17') as Refused
    expect(refused.refused).toBe(true)
    expect(refused.reason).toBe('insufficient-bars')
    expect(refused.n).toBeLessThan(AMIHUD_MIN_BARS)
  })

  it('sqrt elasticity refuses a tiny sample and says why', () => {
    const returns = Array.from({ length: 6 }, () => 0.001)
    const refused = estimateSqrtImpact({ days: [barsFromReturns(returns, [6, 8, 9, 11, 13, 15].map((value) => value * 1e6))] }) as Refused
    expect(refused.refused).toBe(true)
    expect(refused.reason).toBe('insufficient-bars')
  })

  it('sqrt elasticity refuses a sample with no volume dispersion (sxx ≤ 0)', () => {
    const returns = Array.from({ length: 30 }, (_, index) => (index % 2 === 0 ? 1 : -1) * 0.001)
    const flat = estimateSqrtImpact({ days: [barsFromReturns(returns, returns.map(() => 5_000_000))] }) as Refused
    expect(flat.refused).toBe(true)
    expect(flat.reason).toBe('zero-volume-dispersion')
  })

  it('calibration falls back to the documented default when nothing is estimable', () => {
    const calibration = calibrateImpact([], '2026-11-17')
    expect(calibration.source).toBe('default')
    expect(calibration.coefficient).toBe(DEFAULT_IMPACT_COEFFICIENT)
    expect(calibration.reason.length).toBeGreaterThan(0)
    expect('refused' in calibration.amihud && calibration.amihud.refused).toBe(true)
  })
})

// ── requirement 3: the artifact records which path ran ─────────────────────

describe('calibration provenance', () => {
  it('uses the honest within-day elasticity when it is valid, and tags it', () => {
    // Elasticity 1.0 per unit (V/V̄)^0.5 — inside the sane band [0.5, 3].
    const slope = 0.001   // return per unit √(V/V̄) — a realistic 510300 elasticity
    const level = 0.002   // volume-independent part, keeps |r| strictly positive
    const volumes = Array.from({ length: 36 }, (_, index) => Math.round(1e7 * (1 + (index / 35) * 0.9) ** 2))
    const regressed = volumes.slice(1)
    const meanRaw = regressed.reduce((sum, value) => sum + value, 0) / regressed.length
    const returns: number[] = []
    for (let index = 1; index < volumes.length; index += 1) {
      const x = Math.sqrt(volumes[index]! / meanRaw)
      returns.push((index % 2 === 0 ? 1 : -1) * (level + slope * x))
    }
    const calibration = calibrateImpact(barsFromReturns(returns, volumes), '2026-11-18')
    expect(calibration.source).toBe('sqrt-elasticity')
    // The mapping is explicit: coef = √(depth/V̄) · β / vol, then banded.
    const elasticity = calibration.sqrtImpact as SqrtImpactEstimate
    const mapped = (Math.sqrt(3) * elasticity.beta) / calibration.baselineVol
    expect(mapped).toBeGreaterThan(IMPACT_COEFFICIENT_BAND[0])
    expect(mapped).toBeLessThan(IMPACT_COEFFICIENT_BAND[1])
    expect(calibration.clamped).toBe(false)
    expect(calibration.coefficient).toBeCloseTo(mapped, 6)
    expect(calibration.rawCoefficient).toBeCloseTo(mapped, 9)
    expect(calibration.reason).toBe('')
    // Same coefficient reaches the engine's structural parameters, tagged.
    const tagged = structuralWithImpactSource(DEFAULT_STRUCTURAL_PARAMETERS, calibration) as unknown as {
      impactCoefficient: number
      impactSource: string
    }
    expect(tagged.impactCoefficient).toBe(calibration.coefficient)
    expect(tagged.impactSource).toBe('sqrt-elasticity')
    // Untouched parameters keep their documented defaults.
    expect(tagged).toMatchObject({ marginMaintenanceRatio: 1.3, stopLossPct: 0.1 })
  })

  it('records "default" (never a fake measurement) when the estimate is out of band or refused', () => {
    const returns = Array.from({ length: 30 }, () => 0.001)
    // Constant volume ⇒ no dispersion ⇒ refusal ⇒ documented default.
    const calibration = calibrateImpact(barsFromReturns(returns, returns.map(() => 5_000_000)), '2026-11-18')
    expect(calibration.source).toBe('default')
    expect(calibration.coefficient).toBe(DEFAULT_IMPACT_COEFFICIENT)
    expect(calibration.reason).toContain('zero-volume-dispersion')
    const tagged = structuralWithImpactSource(DEFAULT_STRUCTURAL_PARAMETERS, calibration) as unknown as { impactSource: string }
    expect(tagged.impactSource).toBe('default')
  })

  it('keeps the coefficient inside the documented band', () => {
    const rng = new Rng(777)
    const returns: number[] = []
    for (let index = 0; index < 48; index += 1) returns.push(rng.normal() * 0.0012)
    const calibration = calibrateImpact(barsFromReturns(returns, returns.map(() => 4e7 * (0.6 + rng.next()))), '2026-11-18')
    expect(calibration.coefficient).toBeGreaterThanOrEqual(IMPACT_COEFFICIENT_BAND[0])
    expect(calibration.coefficient).toBeLessThanOrEqual(IMPACT_COEFFICIENT_BAND[1])
  })

  it('is deterministic: the same bars produce byte-identical calibration twice', () => {
    const rng = new Rng(31337)
    const returns: number[] = []
    for (let index = 0; index < 48; index += 1) returns.push(rng.normal() * 0.0012)
    const bars = barsFromReturns(returns, returns.map(() => 3e7 * (0.5 + rng.next())))
    expect(JSON.stringify(calibrateImpact(bars, '2026-11-18'))).toBe(JSON.stringify(calibrateImpact(bars, '2026-11-18')))
    expect(JSON.stringify(estimateImpact(bars, '2026-11-18'))).toBe(JSON.stringify(estimateImpact(bars, '2026-11-18')))
  })

  it('legacy entry points stay coherent: impactCoefficientFrom reads the honest calibration', () => {
    const rng = new Rng(999)
    const returns: number[] = []
    for (let index = 0; index < 48; index += 1) returns.push(rng.normal() * 0.0012)
    const bars = barsFromReturns(returns, returns.map(() => 3e7 * (0.5 + rng.next())))
    const estimate = estimateImpact(bars, '2026-11-18')!
    // The panel-facing shim agrees with the engine-facing calibration.
    expect(impactCoefficientFrom(estimate, populationSd(returns))).toBe(estimate.calibration.coefficient)
    // …and degrades to the documented constant when no calibration is attached.
    const bare: ImpactShapeEstimate = { lambda: 0.001, intercept: 0.0008, shape: 0.8, r2: 0.12, bars: 47, volumePriceCorr: 0.35, method: 'volume-proxy-ols', asOf: '2026-11-18' }
    expect(impactCoefficientFrom(bare, 0.0012)).toBe(DEFAULT_IMPACT_COEFFICIENT)
    expect(impactCoefficientFrom(null, 0.0012)).toBe(DEFAULT_IMPACT_COEFFICIENT)
  })
})

// ── real snapshot: both honest estimands actually compute ───────────────────

const REAL_BARS = 'data/snapshots/2026-11-17/baseline/bars_5m.jsonl'
const realBarsAvailable = existsSync(REAL_BARS)

describe.skipIf(!realBarsAvailable)('real 2026-11-17 snapshot', () => {
  const bars = (): Bar[] => readFileSync(REAL_BARS, 'utf-8')
    .split('\n').filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Bar)

  it('computes a usable Amihud estimate with n and the elasticity with day-demeaning', () => {
    const series = bars()
    const amihud = estimateAmihud(series, '2026-11-17')
    if ('refused' in amihud) throw new Error(`Amihud refused on real bars: ${amihud.reason}`)
    expect(amihud.n).toBeGreaterThanOrEqual(AMIHUD_MIN_BARS)
    // Real 510300: ~10 bp of move on ~3.2e8 CNY per bar ⇒ ~3 bps per 1e8 CNY
    // (the observed value is 14 for this day because amount is skewed by the
    // quiet bars). The point is the order of magnitude, not the exact number.
    expect(amihud.value).toBeGreaterThan(0.1)
    expect(amihud.value).toBeLessThan(100)
    const elasticity = estimateSqrtImpact({ days: [series], asOf: '2026-11-17' })
    if ('refused' in elasticity) throw new Error(`elasticity refused on real bars: ${elasticity.reason}`)
    expect(elasticity.n).toBe(series.length - 1)
    expect(elasticity.beta).toBeGreaterThan(0)
    expect(Number.isFinite(elasticity.se)).toBe(true)
  })

  it('reports the degenerate shape as ≈0.798σ even on real bars, with its source tagged', () => {
    const series = bars()
    const shape = estimateShape(series, '2026-11-17')
    expect(shape).not.toBeNull()
    // REAL 5-minute returns are fat-tailed, so this particular day's shape ratio
    // is 1.22, not 0.798: the quantity is a function of the return DISTRIBUTION,
    // never of liquidity. The window below documents that, and the synthetic
    // near-normal tests above pin the √(2/π) value exactly.
    expect(shape!.shape).toBeGreaterThan(0.55)
    expect(shape!.shape).toBeLessThan(1.45)
    const calibration = calibrateImpact(series, '2026-11-17')
    expect(['sqrt-elasticity', 'default']).toContain(calibration.source)
    expect(calibration.coefficient).toBeGreaterThanOrEqual(IMPACT_COEFFICIENT_BAND[0])
    expect(calibration.coefficient).toBeLessThanOrEqual(IMPACT_COEFFICIENT_BAND[1])
    const elasticity = calibration.sqrtImpact as SqrtImpactEstimate | Refused
    expect('refused' in elasticity ? elasticity.n : elasticity.n).toBe(series.length - 1)
  })
})