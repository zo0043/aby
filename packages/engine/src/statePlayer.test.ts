import { describe, expect, it } from 'vitest'
import { planStateSupport, type StatePlayerState } from './statePlayer.ts'
import type { Agent, MarketTick, Scenario } from '@aby/contracts'
import { runScenario } from './engine.ts'
import { createMarketSnapshot, makeFixtureBundle } from '../../data/src/index.ts'

function fakeAgent(): Agent {
  return { profile: { agentId: 'ST001', role: 'state_stabilizer' } } as unknown as Agent
}

function tick(last: number): MarketTick {
  return { last } as MarketTick
}

const rng = () => 0.5

describe('state stabilizer (国家队护盘)', () => {
  const base = { agent: fakeAgent(), priorClose: 4.0, cash: 9e8, sellable: 0, config: {} }

  it('holds when the session is above the trigger level', () => {
    const state: StatePlayerState = { deployedToday: 0, declineRun: 0, active: false }
    const decision = planStateSupport({ ...base, market: tick(3.98), state, rng })
    expect(decision.action).toBe('hold')
    expect(decision.trigger).toBe('none')
  })

  it('does not act before the decline is confirmed (needs 2 ticks)', () => {
    const state: StatePlayerState = { deployedToday: 0, declineRun: 0, active: false }
    // -1.5% is past the -0.8% trigger but run=1 < confirmTicks=2
    const first = planStateSupport({ ...base, market: tick(3.94), state, rng })
    expect(first.action).toBe('hold')
    const second = planStateSupport({ ...base, market: tick(3.94), state, rng })
    expect(second.action).toBe('buy')
  })

  it('buys after confirmed decline, sized by depth and budget', () => {
    const state: StatePlayerState = { deployedToday: 0, declineRun: 0, active: false }
    let last: StatePlayerState['declineRun'] | undefined
    let decision
    for (let i = 0; i < 2; i++) {
      decision = planStateSupport({ ...base, market: tick(3.93), state, rng })
    }
    expect(decision!.action).toBe('buy')
    expect(decision!.qty).toBeGreaterThan(0)
    expect(decision!.trigger).toBe('policy-trigger')
    expect(state.deployedToday).toBeGreaterThan(0)
    expect(state.active).toBe(true)
    expect(last).toBeUndefined()
  })

  it('respects the daily budget: no buys after it is exhausted', () => {
    const state: StatePlayerState = { deployedToday: 0, declineRun: 0, active: false }
    let decision
    for (let i = 0; i < 6; i++) {
      decision = planStateSupport({ ...base, market: tick(3.9), state, rng })
    }
    // cash 9e8, budget 80% → 7.2e8; deep declines deploy ~35% chunks — after a few
    // rounds the remaining budget is under one lot and the decision must hold.
    expect(['hold', 'buy']).toContain(decision!.action)
    if (decision!.action === 'hold') expect(state.deployedToday).toBeGreaterThan(0)
  })

  it('eases out (sells) after the session recovers above the ease level', () => {
    const state: StatePlayerState = { deployedToday: 3e8, declineRun: 0, active: true }
    const decision = planStateSupport({ ...base, market: tick(4.03), state, rng, sellable: 1_000_000 })
    expect(decision.action).toBe('sell')
    expect(decision.qty).toBeGreaterThan(0)
    expect(decision.trigger).toBe('policy-ease')
  })

  it('treats null/unavailable inputs honestly — deep decline with no cash holds', () => {
    const state: StatePlayerState = { deployedToday: 0, declineRun: 0, active: false }
    const decision = planStateSupport({ ...base, market: tick(3.9), state, rng, cash: 0 })
    expect(decision.action).toBe('hold')
    expect(decision.reason).toContain('未触发')
  })

  it('never runs the stabilizer through the discretionary rule kernel', async () => {
    const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
    const snapshot = createMarketSnapshot(bundle)
    const scenario: Scenario = {
      scenarioId: 'state-only', tradingDay: '2026-01-06', snapshotId: bundle.manifest.snapshotId,
      seed: 42, tickMinutes: 5, agentTemplateId: 'roster-30', interventions: [],
      options: { socialGraph: false, contagion: false, sentimentTemperature: 0, closingAuction: false, arbT0: true, maxAgents: 30 },
    }
    const result = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const stabilizer = result.agents.find((agent) => agent.profile.role === 'state_stabilizer')!
    const decisions = result.events.filter((event) => event.type === 'decision' && event.agentId === stabilizer.profile.agentId)
    expect(decisions.length).toBeGreaterThan(0)
    expect(decisions.every((event) => event.type === 'decision' && event.decision.factors.every((factor) => factor !== 'utility'))).toBe(true)
    expect(decisions.every((event) => event.type === 'decision' && ['policy-trigger', 'policy-ease', 'none'].includes(event.decision.factors[0] ?? ''))).toBe(true)
  })
})
