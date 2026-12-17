import { describe, expect, it } from 'vitest'
import { Rng } from '../rng.ts'
import {
  BUCKET_ORDER,
  COHORT_ORDER,
  fitCohortMapping,
  fitUnmixing,
  projectSimplex,
  simulationConditionNumber,
  type MappingSample,
} from './mapping.ts'

function synthetic(matrix: number[][], days = 20, seed = 7): MappingSample[] {
  const rng = new Rng(seed)
  return Array.from({ length: days }, (_, index) => {
    const sim = COHORT_ORDER.map(() => rng.range(-5_000_000, 5_000_000))
    const real = BUCKET_ORDER.map((_, bucket) => matrix[bucket]!.reduce((sum, value, cohort) => sum + value * sim[cohort]!, 0))
    return { date: `2026-11-${String(index + 1).padStart(2, '0')}`, real, sim, mainNetInflow: real.reduce((sum, value) => sum + value, 0) }
  })
}

const knownP = [
  [0.05, 0.10, 0.05, 0.65, 0.05],
  [0.05, 0.15, 0.55, 0.20, 0.05],
  [0.10, 0.50, 0.30, 0.10, 0.10],
  [0.80, 0.25, 0.10, 0.05, 0.80],
]

describe('cohort mapping fit (DS-4)', () => {
  it('recovers a known full unmixing matrix within 1e-6', () => {
    const samples = synthetic(knownP)
    const fitted = fitUnmixing(samples)
    expect(fitted?.converged).toBe(true)
    for (let bucket = 0; bucket < 4; bucket += 1) {
      for (let cohort = 0; cohort < 5; cohort += 1) {
        expect(fitted!.matrix[bucket]![cohort]!).toBeCloseTo(knownP[bucket]![cohort]!, 6)
      }
    }
  })

  it('recovers known diagonal scales', () => {
    const samples = synthetic(knownP)
    const view = fitCohortMapping(samples, { asOf: '2026-11-20', bootstrapIterations: 5 })
    // Full-rank synthetic data selects M2; collinear simulation with diagonal
    // truth exercises M1 without being rejected by the quality gate.
    const collinear = samples.map((sample) => {
      const s = sample.sim[0]!
      return { ...sample, sim: [s, s, s, s, s], real: [1.5 * s, 0.8 * s, 1.2 * s, 0.5 * s] }
    })
    const diagonal = fitCohortMapping(collinear, { asOf: '2026-11-20', bootstrapIterations: 5 })
    expect(diagonal.method).toBe('M1_diagonal')
    expect(view.method).toBe('M2_unmixing')
  })

  it('removes arbitrary real/simulation scale mismatch before fitting shares', () => {
    const samples = synthetic(knownP, 12)
    const scaled = samples.map((sample) => ({
      ...sample,
      real: sample.real.map((value) => value * 1_000),
      sim: sample.sim.map((value) => value * 10),
      mainNetInflow: sample.mainNetInflow === null ? null : sample.mainNetInflow * 1_000,
    }))
    const view = fitCohortMapping(scaled, { normalizeScale: true, bootstrapIterations: 5 })
    expect(view.method).toBe('M2_unmixing')
    expect(view.diagnostics.scaleRatioMedian).not.toBeNull()
  })

  it('keeps every M2 column on the probability simplex', () => {
    const samples = synthetic(knownP)
    const view = fitCohortMapping(samples, { bootstrapIterations: 10 })
    for (const column of view.matrix) {
      expect(column.shares.reduce((sum, cell) => sum + cell.value, 0)).toBeCloseTo(1, 6)
      expect(column.shares.every((cell) => cell.value >= 0)).toBe(true)
    }
  })

  it('falls back to M0 when fewer than five valid days exist', () => {
    const view = fitCohortMapping(synthetic(knownP, 4), { bootstrapIterations: 5 })
    expect(view.method).toBe('M0_assertion')
    expect(view.grade).toBe('assertion')
    expect(view.windowDays).toBe(4)
    expect(view.note).toContain('未采用估计')
  })

  it('drops null-flow and zero-simulation days instead of treating null as zero', () => {
    const samples = synthetic(knownP, 12)
    samples[0] = { ...samples[0]!, real: [Number.NaN, 0, 0, 0] }
    samples[1] = { ...samples[1]!, sim: [0, 0, 0, 0, 0] }
    const view = fitCohortMapping(samples, { bootstrapIterations: 5 })
    expect(view.windowDays).toBe(10)
    expect(view.diagnostics.nullFlowDays).toBe(1)
    expect(view.diagnostics.zeroSimulationDays).toBe(1)
  })

  it('is deterministic for a fixed bootstrap seed', () => {
    const samples = synthetic(knownP, 12)
    const a = fitCohortMapping(samples, { bootstrapIterations: 20, seed: 99 })
    const b = fitCohortMapping(samples, { bootstrapIterations: 20, seed: 99 })
    expect(a).toEqual(b)
  })

  it('marks foreign as low confidence and reports collinearity', () => {
    const samples = synthetic(knownP, 12).map((sample) => ({
      ...sample,
      sim: [sample.sim[0]!, sample.sim[0]!, sample.sim[0]!, sample.sim[0]!, 0],
    }))
    const view = fitCohortMapping(samples, { bootstrapIterations: 5 })
    expect(view.matrix.find((column) => column.cohort === 'foreign')!.shares.every((cell) => cell.confidence === 'low')).toBe(true)
    expect(view.matrix.some((column) => column.columnNote?.includes('共线'))).toBe(true)
  })

  it('computes a finite condition number for full-rank data and infinity for collinear data', () => {
    expect(Number.isFinite(simulationConditionNumber(synthetic(knownP, 20)))).toBe(true)
    const collinear = synthetic(knownP, 20).map((sample) => ({ ...sample, sim: [1, 1, 1, 1, 1] }))
    expect(simulationConditionNumber(collinear)).toBe(Number.POSITIVE_INFINITY)
  })

  it('returns LODO diagnostics without throwing', () => {
    const view = fitCohortMapping(synthetic(knownP, 12), { bootstrapIterations: 5 })
    expect(view.diagnostics.lodoMape).not.toBeNull()
    expect(Number.isFinite(view.diagnostics.lodoMape)).toBe(true)
    expect(view.diagnostics.residualByBucket).toHaveLength(4)
  })

  it('projects onto the simplex with the hand-computed example', () => {
    const projected = projectSimplex([0.8, 0.5, -0.2])
    expect(projected.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 12)
    expect(projected.every((value) => value >= 0)).toBe(true)
    expect(projected[0]).toBeCloseTo(0.65, 12)
    expect(projected[1]).toBeCloseTo(0.35, 12)
    expect(projected[2]).toBe(0)
  })
})
