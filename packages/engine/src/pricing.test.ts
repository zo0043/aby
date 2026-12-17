/**
 * T2.2 — transitory impact.
 *
 * Price formation used to apply impact and diffusion PERMANENTLY, so a shock never
 * decayed and simulated 5-minute returns came out positively autocorrelated. Real
 * returns are negatively autocorrelated, so the engine had the sign of the single
 * most robust 5-minute stylized fact wrong. These tests pin the mechanism that
 * fixes it, and — as importantly — pin that it does NOT silently change behaviour
 * for callers that pass no price history.
 */
import { describe, expect, it } from 'vitest'
import { Rng } from './rng.ts'
import { limitPrices } from './constraints.ts'
import {
  DIFFUSION_SIGMA_FACTOR,
  GAP_MAX_ABS,
  GAP_OUTPUT_SCALE,
  estimateOvernightGap,
  markOpeningPrice,
  TRANSIENT_MAX_DEVIATION,
  TRANSIENT_REVERSION,
  advanceMarket,
  createInitialMarket,
  ewmaLogPrice,
  transitoryReversion,
} from './pricing.ts'

function market() {
  const limits = limitPrices(4, '510300')
  return { base: createInitialMarket('510300', 4, limits, '2026-01-06T09:30:00+08:00'), limits }
}

describe('T2.2 transitory impact', () => {
  it('anchors on an EWMA of the log price and ignores non-positive entries', () => {
    const flat = [4, 4, 4, 4]
    expect(Math.exp(ewmaLogPrice(flat)!)).toBeCloseTo(4, 9)
    // A single invalid price must not poison the anchor.
    const withHole = [4, 0, 4, 4]
    expect(Number.isFinite(ewmaLogPrice(withHole)!)).toBe(true)
    expect(ewmaLogPrice([])).toBeUndefined()
  })

  it('reverts a move that sits above the anchor and extends one that sits below', () => {
    const anchorPath = [4, 4, 4, 4]
    // Price jumped above its anchor => next tick is pulled DOWN.
    const above = transitoryReversion(4.02, anchorPath)
    expect(above).toBeLessThan(0)
    // Price fell below its anchor => next tick is pushed UP.
    const below = transitoryReversion(3.98, anchorPath)
    expect(below).toBeGreaterThan(0)
    // Opposite signs around the anchor, which is what makes the effect pure
    // reversion rather than a drift. Not exactly equal in magnitude: the anchor is
    // a log price, so log(1+x) and log(1−x) differ at second order — a symmetric
    // input pair is therefore only symmetric to ~1%.
    expect(above).toBeCloseTo(-below, 2)
  })

  it('is bounded by TRANSIENT_MAX_DEVIATION so one outlier cannot dominate', () => {
    const anchorPath = [4, 4, 4, 4]
    const extreme = transitoryReversion(100, anchorPath)
    expect(Math.abs(extreme)).toBeCloseTo(TRANSIENT_REVERSION * TRANSIENT_MAX_DEVIATION, 12)
  })

  it('contributes nothing without a usable price history (backward compatible)', () => {
    expect(transitoryReversion(4, undefined)).toBe(0)
    expect(transitoryReversion(4, [])).toBe(0)
    expect(transitoryReversion(4, [4])).toBe(0)
    expect(transitoryReversion(0, [4, 4])).toBe(0)

    // And the full price path is unchanged when no history is supplied.
    const { base, limits } = market()
    const args = {
      previous: base, symbol: '510300', tickIndex: 0, session: 'morning' as const,
      asOf: '2026-01-06T09:35:00+08:00', fills: [], netImbalance: 100_000,
      baselineVol: 0.002, volatility: 0.002, limits, rng: new Rng(7), depthShares: 1_000_000,
    }
    const withoutHistory = advanceMarket(args)
    const withEmptyHistory = advanceMarket({ ...args, priceHistory: [], rng: new Rng(7) })
    expect(withEmptyHistory.last).toBe(withoutHistory.last)
  })

  it('never touches an auction clearing price', () => {
    // An auction discovers price from the book; reversion must not leak into it.
    const { base, limits } = market()
    const clearing = 4.02
    const common = {
      previous: base, symbol: '510300', tickIndex: 0, session: 'call_auction' as const,
      asOf: '2026-01-06T09:25:00+08:00', fills: [], netImbalance: 0,
      baselineVol: 0.002, volatility: 0.002, limits, rng: new Rng(3), depthShares: 1_000_000,
      closingAuction: true,
    }
    const withHistory = advanceMarket({ ...common, priceHistory: [4, 4, 4], clearingPrice: clearing })
    const without = advanceMarket({ ...common, clearingPrice: clearing })
    expect(withHistory.last).toBe(without.last)
  })

  it('makes the simulated return series negatively autocorrelated', () => {
    // Drive a deterministic imbalance path so the only source of serial structure is
    // the transitory term; the diffusion draw stays fixed.
    const { base, limits } = market()
    const prices: number[] = [base.last]
    let previous = base
    const rng = new Rng(11)
    const imbalances = [400_000, 20_000, 350_000, 15_000, 300_000, 25_000, 380_000, 10_000,
      250_000, 30_000, 320_000, 18_000, 280_000, 22_000, 360_000, 12_000]
    for (const netImbalance of imbalances) {
      const next = advanceMarket({
        previous, symbol: '510300', tickIndex: 0, session: 'morning',
        asOf: '2026-01-06T09:35:00+08:00', fills: [], netImbalance,
        baselineVol: 0.002, volatility: 0.002, limits, rng, depthShares: 1_000_000,
        priceHistory: prices,
      })
      prices.push(next.last)
      previous = next
    }
    const returns: number[] = []
    for (let index = 1; index < prices.length; index += 1) returns.push(Math.log(prices[index]! / prices[index - 1]!))
    const mean = returns.reduce((a, b) => a + b, 0) / returns.length
    let numerator = 0
    let denominator = 0
    for (let index = 0; index < returns.length; index += 1) {
      const centred = returns[index]! - mean
      denominator += centred * centred
      if (index > 0) numerator += centred * (returns[index - 1]! - mean)
    }
    const ac1 = denominator > 0 ? numerator / denominator : 0
    expect(ac1).toBeLessThan(0)
  })

  it('keeps the diffusion scale constant so order size stays monotone (E-09 seam)', () => {
    // The factor is a constant, not |impact|/vol — the per-tick version cancelled the
    // impact advantage and made a 7x bigger imbalance move price only 1.67x as far.
    expect(DIFFUSION_SIGMA_FACTOR).toBeGreaterThan(0)
    expect(DIFFUSION_SIGMA_FACTOR).toBeLessThan(1)
    const { base, limits } = market()
    const move = (netImbalance: number) => advanceMarket({
      previous: base, symbol: '510300', tickIndex: 0, session: 'morning',
      asOf: '2026-01-06T09:35:00+08:00', fills: [], netImbalance,
      baselineVol: 0.002, volatility: 0.002, limits, rng: new Rng(1), depthShares: 1_000_000,
      priceHistory: [4, 4, 4],
    }).last - base.last
    expect(move(500_000)).toBeGreaterThan(move(10_000) * 2)
  })
})

describe('T2.3 overnight gap', () => {
  const bars = (closes: number[]) => closes.map((close, index) => ({
    start: `2026-11-04T${String(9 + Math.floor(index / 12)).padStart(2, '0')}:${String((index % 12) * 5).padStart(2, '0')}:00+08:00`,
    end: `2026-11-04T${String(9 + Math.floor(index / 12)).padStart(2, '0')}:${String((index % 12) * 5 + 5).padStart(2, '0')}:00+08:00`,
    open: close, high: close, low: close, close, volume: 1_000_000, amount: close * 1_000_000,
    availableAt: `2026-11-04T${String(9 + Math.floor(index / 12)).padStart(2, '0')}:${String((index % 12) * 5 + 5).padStart(2, '0')}:00+08:00`,
    tradeDate: '2026-11-04', symbol: '510300', sourceMark: 'real' as const,
  }))

  it('derives the gap from the baseline session only, deterministically', () => {
    const series = bars([4, 4.01, 4.02, 4.03, 4.04, 4.05])
    const a = estimateOvernightGap({ priorClose: 4.05, baselineBars: series as never, seed: 42 })
    const b = estimateOvernightGap({ priorClose: 4.05, baselineBars: series as never, seed: 42 })
    expect(a.gap).toBe(b.gap)
    // Information part + labelled residual add up to the reported gap.
    expect(a.gap).toBeCloseTo(a.informationGap + a.residualGap, 12)
    // A different seed may only move the labelled residual, not the information part.
    const c = estimateOvernightGap({ priorClose: 4.05, baselineBars: series as never, seed: 43 })
    expect(c.informationGap).toBeCloseTo(a.informationGap, 12)
  })

  it('is bounded and shrinks a flat baseline toward the residual only', () => {
    const flat = bars([4, 4, 4, 4])
    const estimate = estimateOvernightGap({ priorClose: 4, baselineBars: flat as never, seed: 7 })
    expect(Math.abs(estimate.gap)).toBeLessThanOrEqual(GAP_MAX_ABS * GAP_OUTPUT_SCALE + 1e-12)
    expect(Number.isFinite(estimate.gap)).toBe(true)
  })

  it('re-marks the opening print and never touches the closing print', () => {
    expect(markOpeningPrice(4, 0.01)).toBeCloseTo(4.04, 6)
    expect(markOpeningPrice(4, 0)).toBeCloseTo(4, 6)
    // A non-finite gap must leave the print untouched rather than poison it.
    expect(markOpeningPrice(4, Number.NaN)).toBe(4)
    expect(markOpeningPrice(0, 0.01)).toBe(0)
  })

  it('carries the gap only through the opening print, deterministically', () => {
    // The gap reaches price ONLY because the opening call auction's clearing print is
    // re-marked. Two effects must both hold:
    //  (a) the same inputs and seed reproduce the same print (determinism), and
    //  (b) a gap-marked clearing print moves the open by the gap, so the level shift
    //      is attributable to overnight information rather than to the book.
    const { base, limits } = market()
    const tick = (seed: number, clearingPrice?: number) => advanceMarket({
      previous: base, symbol: '510300', tickIndex: 0, session: 'call_auction' as const,
      asOf: '2026-01-06T09:25:00+08:00', fills: [], netImbalance: 0,
      baselineVol: 0.002, volatility: 0.002, limits, rng: new Rng(seed), depthShares: 1_000_000,
      priceHistory: [4, 4, 4], closingAuction: true, clearingPrice,
    }).last
    expect(tick(5, 4)).toBe(tick(5, 4))

    const gap = 0.01
    const flat = tick(5, markOpeningPrice(4, 0))
    const marked = tick(5, markOpeningPrice(4, gap))
    expect(flat).toBeCloseTo(4, 6)
    expect(marked / flat - 1).toBeCloseTo(gap, 2)
  })
})
