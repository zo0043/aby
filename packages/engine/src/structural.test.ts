import { describe, expect, it } from 'vitest'
import { createMarketSnapshot, makeFixtureBundle } from '../../data/src/index.ts'
import { runScenario } from './engine.ts'
import {
  DEFAULT_STRUCTURAL_PARAMETERS,
  STRUCTURAL_RANGES,
  applyStructuralParameter,
  clampStructuralParameter,
  isStructuralParameter,
} from './structural.ts'
import type { Scenario, StructuralParameters } from '@aby/contracts'

function scenario(interventions: Scenario['interventions'] = []): Scenario {
  const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
  return {
    scenarioId: 'structural', tradingDay: '2026-01-06', snapshotId: bundle.manifest.snapshotId,
    seed: 42, tickMinutes: 5, agentTemplateId: 'roster-30', interventions,
    options: { socialGraph: false, contagion: false, sentimentTemperature: 0, closingAuction: false, arbT0: false, maxAgents: 30 },
  }
}

describe('structural counterfactuals (DS-7)', () => {
  it('exposes only bounded, named parameters', () => {
    expect(isStructuralParameter('impactCoefficient')).toBe(true)
    expect(isStructuralParameter('agentCount')).toBe(false)
    for (const name of Object.keys(STRUCTURAL_RANGES) as Array<keyof StructuralParameters>) {
      const [min, max] = STRUCTURAL_RANGES[name]!
      expect(clampStructuralParameter(name, min - 1)).toBe(min)
      expect(clampStructuralParameter(name, max + 1)).toBe(max)
      expect(() => clampStructuralParameter(name, Number.NaN)).toThrow()
    }
  })

  it('applies a parameter immutably', () => {
    const next = applyStructuralParameter(DEFAULT_STRUCTURAL_PARAMETERS, 'marginMaintenanceRatio', 1.5)
    expect(next.marginMaintenanceRatio).toBe(1.5)
    expect(DEFAULT_STRUCTURAL_PARAMETERS.marginMaintenanceRatio).toBe(1.3)
  })

  it('changes price formation when impactCoefficient is intervened', async () => {
    const low = scenario([{ interventionId: 'low', at: 0, kind: 'parameters', audience: 'all', payload: { parameter: 'impactCoefficient', value: 0.5 } }])
    const high = scenario([{ interventionId: 'high', at: 0, kind: 'parameters', audience: 'all', payload: { parameter: 'impactCoefficient', value: 3 } }])
    const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
    const snapshot = createMarketSnapshot(bundle)
    const a = await runScenario({ scenario: low, snapshot, sealedBars: bundle.sealedBars })
    const b = await runScenario({ scenario: high, snapshot, sealedBars: bundle.sealedBars })
    expect(a.checkpoints.find((checkpoint) => checkpoint.tickIndex === 0)!.structural?.impactCoefficient).toBe(0.5)
    expect(b.checkpoints.find((checkpoint) => checkpoint.tickIndex === 0)!.structural?.impactCoefficient).toBe(3)
    expect(a.finalMarket.last).not.toBe(b.finalMarket.last)
  })

  it('rejects unknown structural parameters instead of silently ignoring them', async () => {
    const bad = scenario([{ interventionId: 'bad', at: 0, kind: 'parameters', audience: 'all', payload: { parameter: 'agentCount' as never, value: 99 } }])
    const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
    const snapshot = createMarketSnapshot(bundle)
    await expect(runScenario({ scenario: bad, snapshot, sealedBars: bundle.sealedBars })).rejects.toThrow('invalid structural intervention')
  })
})
