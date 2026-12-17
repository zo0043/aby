import { describe, expect, it } from 'vitest'
import { advanceBasis, BASIS_LIMIT, DEFAULT_BASIS_STATE, futuresPrice } from './basis.ts'
import { Rng } from './rng.ts'
import { runScenario } from './engine.ts'
import { createMarketSnapshot, makeFixtureBundle } from '../../data/src/index.ts'
import type { Scenario } from '@aby/contracts'

describe('synthetic basis (DS-8 S2)', () => {
  it('mean-reverts toward zero and stays inside the no-arbitrage band', () => {
    const rng = new Rng(7)
    let state = { ...DEFAULT_BASIS_STATE, basis: 0.005, vol: 0 }
    for (let index = 0; index < 20; index += 1) state = advanceBasis(state, rng)
    expect(Math.abs(state.basis)).toBeLessThan(0.005)
    expect(Math.abs(state.basis)).toBeLessThanOrEqual(BASIS_LIMIT)
  })

  it('is deterministic for a fixed seed', () => {
    const a = advanceBasis({ ...DEFAULT_BASIS_STATE, basis: 0.002 }, new Rng(42))
    const b = advanceBasis({ ...DEFAULT_BASIS_STATE, basis: 0.002 }, new Rng(42))
    expect(a).toEqual(b)
  })

  it('clamps extreme shocks instead of producing impossible futures prices', () => {
    const state = advanceBasis({ ...DEFAULT_BASIS_STATE, basis: 0.009, vol: 1 }, new Rng(1))
    expect(state.basis).toBeGreaterThanOrEqual(-BASIS_LIMIT)
    expect(state.basis).toBeLessThanOrEqual(BASIS_LIMIT)
    expect(futuresPrice(4, state.basis)).toBeGreaterThan(0)
  })

  it('persists a deterministic futures reference book in every checkpoint', async () => {
    const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
    const snapshot = createMarketSnapshot(bundle)
    const scenario: Scenario = {
      scenarioId: 'basis-run', tradingDay: '2026-01-06', snapshotId: bundle.manifest.snapshotId,
      seed: 42, tickMinutes: 5, agentTemplateId: 'roster-30', interventions: [],
      options: { socialGraph: false, contagion: false, sentimentTemperature: 0, closingAuction: false, arbT0: false, maxAgents: 30 },
    }
    const result = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const basisEvents = result.events.filter((event) => event.type === 'basis')
    expect(basisEvents).toHaveLength(49)
    const last = result.checkpoints.at(-1)!
    expect(last.basis).toBeDefined()
    expect(last.futures?.symbol).toBe('IF')
    expect(Math.abs(last.futures!.last - last.market.last * 1000 * (1 + last.basis!.basis))).toBeLessThanOrEqual(0.11)
  })
})
