/** DS-7: whitelisted, bounded structural counterfactual parameters. */
import type { StructuralParameters } from '@aby/contracts'

export const DEFAULT_STRUCTURAL_PARAMETERS: StructuralParameters = {
  impactCoefficient: 1.5,
  marginMaintenanceRatio: 1.3,
  redemptionSensitivity: 1,
  stopLossPct: 0.10,
  liquidationPct: 0.15,
  stateSupportBudgetFraction: 0.8,
}

export const STRUCTURAL_RANGES: Record<keyof StructuralParameters, [number, number]> = {
  impactCoefficient: [0.5, 3],
  marginMaintenanceRatio: [1.1, 1.6],
  redemptionSensitivity: [0.5, 2],
  stopLossPct: [0.05, 0.2],
  liquidationPct: [0.08, 0.3],
  stateSupportBudgetFraction: [0.1, 0.8],
}

export function isStructuralParameter(value: string): value is keyof StructuralParameters {
  return Object.prototype.hasOwnProperty.call(STRUCTURAL_RANGES, value)
}

/** Clamp a requested value; NaN/Infinity are rejected rather than silently defaulted. */
export function clampStructuralParameter(name: keyof StructuralParameters, value: number): number {
  if (!Number.isFinite(value)) throw new Error(`structural parameter ${name} must be finite`)
  const [min, max] = STRUCTURAL_RANGES[name]!
  return Math.min(max, Math.max(min, value))
}

export function applyStructuralParameter(
  current: StructuralParameters,
  name: keyof StructuralParameters,
  value: number,
): StructuralParameters {
  return { ...current, [name]: clampStructuralParameter(name, value) }
}
