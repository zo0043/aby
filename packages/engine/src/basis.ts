/** DS-8 S2: synthetic futures basis process. */
import type { BasisState, Price } from '@aby/contracts'
import { clamp } from '@aby/contracts'
import type { Rng } from './rng.ts'

/**
 * Stationary basis std ≈ vol / sqrt(2κ) = 0.0008 / 0.4 = 0.2%. That is below the
 * 15-20bp arbitrage trigger band within one day, so the synthetic book would
 * never trade. P0/DS-8 calibration raises vol to 0.0015 (≈0.38% stationary),
 * which lets the basis cross the band a few times per session.
 */
export const DEFAULT_BASIS_STATE: BasisState = {
  basis: 0,
  meanReversion: 0.08,
  vol: 0.0015,
  sourceMark: 'synthetic',
}

export const BASIS_LIMIT = 0.01

/** One mean-reverting basis step. `dt` is in 5-minute ticks. */
export function advanceBasis(state: BasisState, rng: Rng, dt = 1): BasisState {
  const kappa = Math.max(0, state.meanReversion)
  const sigma = Math.max(0, state.vol)
  const shock = rng.normal() * sigma * Math.sqrt(Math.max(0, dt))
  const next = state.basis * Math.exp(-kappa * dt) + shock
  return {
    ...state,
    basis: clamp(next, -BASIS_LIMIT, BASIS_LIMIT),
  }
}

/** Synthetic IF is quoted on an index-like scale (~4000), not the ETF's ~4 CNY. */
export function futuresPrice(spot: Price, basis: number): Price {
  return Math.max(0.001, spot * 1000 * (1 + basis))
}
