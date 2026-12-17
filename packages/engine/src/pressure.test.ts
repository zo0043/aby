import { describe, expect, it } from 'vitest'
import type { Agent } from '@aby/contracts'
import { createRoster } from './agents.ts'
import { planPressureSale } from './pressure.ts'
import { rollAgentToNextDay } from './roll.ts'
import { runScenario } from './engine.ts'
import { createMarketSnapshot, makeFixtureBundle } from '../../data/src/index.ts'
import type { Scenario } from '@aby/contracts'

function roster(): Agent[] {
  return createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 42, agentCount: 30 })
}

function withLot(agent: Agent, costPrice: number, qty = 10_000, sellable = qty): Agent {
  agent.state.portfolio.cash = 1_000_000
  agent.state.portfolio.marginDebt = 0
  agent.state.portfolio.lots = [{
    symbol: '510300', qty, sellable, costPrice, acquiredDay: '2026-01-05', peakPrice: costPrice * 1.05,
  }]
  agent.state.behaviorStage = 'normal'
  return agent
}

describe('pressure sales (DS-5)', () => {
  it('places hot-money stop-loss at -10% and liquidation at -15% with exact boundaries', () => {
    const agent = withLot(roster().find((item) => item.profile.role === 'hot_money')!, 4)
    expect(planPressureSale(agent, 3.61, 100_000)?.kind).toBeUndefined()
    expect(planPressureSale(agent, 3.60, 100_000)?.kind).toBe('stop_loss')
    expect(planPressureSale(agent, 3.41, 100_000)?.kind).toBe('stop_loss')
    expect(planPressureSale(agent, 3.40, 100_000)?.kind).toBe('liquidation')
  })

  it('rounds partial pressure sales down to lots and respects sellable/liquidity caps', () => {
    const agent = withLot(roster().find((item) => item.profile.role === 'hot_money')!, 4, 10_001, 10_001)
    const stop = planPressureSale(agent, 3.5, 100_000)!
    expect(stop.qty).toBe(3_500) // floor(10001 * 0.35 / 100) * 100
    const capped = planPressureSale(agent, 3.5, 1_000)!
    expect(capped.qty).toBe(1_000)
    const tiny = planPressureSale(agent, 3.5, 99)!
    expect(tiny).toBeNull()
  })

  it('returns null for T+1 locked positions', () => {
    const agent = withLot(roster().find((item) => item.profile.role === 'hot_money')!, 4, 1_000, 0)
    expect(planPressureSale(agent, 3.4, 100_000)).toBeNull()
  })

  it('turns redemption pressure into sized forced supply', () => {
    const agent = withLot(roster().find((item) => item.profile.role === 'mutual_fund')!, 4, 10_000)
    agent.state.redemptionPressure = 0.8
    const plan = planPressureSale(agent, 3.9, 100_000)!
    expect(plan.kind).toBe('redemption')
    expect(plan.qty).toBe(3_200) // 10000 * (0.12 + 0.25 * 0.8)
    agent.state.redemptionPressure = 0.6
    expect(planPressureSale(agent, 3.9, 100_000)).toBeNull()
  })

  it('releases trapped supply only in the reenter stage near cost', () => {
    const agent = withLot(roster().find((item) => item.profile.role === 'retail_trapped')!, 4, 10_000)
    agent.state.behaviorStage = 'reenter'
    expect(planPressureSale(agent, 3.8, 100_000)).toBeNull()
    const plan = planPressureSale(agent, 4.0, 100_000)!
    expect(plan.kind).toBe('break_even_release')
    expect(plan.qty).toBe(1_500)
    agent.state.behaviorStage = 'normal'
    expect(planPressureSale(agent, 4.0, 100_000)).toBeNull()
  })

  it('keeps margin calls at the 130% maintenance line', () => {
    const agent = withLot(roster().find((item) => item.profile.role === 'retail_leverage')!, 4, 1_000)
    agent.state.portfolio.cash = 100_000
    agent.state.portfolio.marginDebt = 400_000
    // (100000 + 400000) / 400000 = 1.25 < 1.3
    const plan = planPressureSale(agent, 4, 100_000)!
    expect(plan.kind).toBe('margin_call')
    expect(plan.qty).toBe(1_000)
    expect(plan.liquidateAll).toBe(true)
  })

  it('resets transient pressure stages at the day roll', () => {
    for (const stage of ['stop_loss', 'liquidation'] as const) {
      const agent = withLot(roster().find((item) => item.profile.role === 'hot_money')!, 4)
      agent.state.behaviorStage = stage
      rollAgentToNextDay(agent, '2026-01-06', 4)
      expect(agent.state.behaviorStage).toBe('normal')
    }
  })

  it('emits an auditable pressure fill for a fund under redemption pressure', async () => {
    const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
    const snapshot = createMarketSnapshot(bundle)
    const agents = roster()
    const fund = agents.find((item) => item.profile.role === 'mutual_fund')!
    fund.state.redemptionPressure = 1
    const scenario: Scenario = {
      scenarioId: 'pressure', tradingDay: '2026-01-06', snapshotId: bundle.manifest.snapshotId,
      seed: 42, tickMinutes: 5, agentTemplateId: 'roster-30', interventions: [],
      options: { socialGraph: false, contagion: false, sentimentTemperature: 0, closingAuction: false, arbT0: false, maxAgents: 30 },
    }
    const result = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, agents })
    const events = result.events.filter((event) => event.type === 'pressure_liquidation' && event.agentId === fund.profile.agentId)
    expect(events.length).toBeGreaterThan(0)
    const first = events[0]!
    expect(first.type).toBe('pressure_liquidation')
    if (first.type === 'pressure_liquidation') {
      expect(first.kind).toBe('redemption')
      expect(first.pressure).toBeGreaterThan(0.6)
    }
    const filled = events.reduce((sum, event) => sum + (event.type === 'pressure_liquidation' ? event.qty : 0), 0)
    expect(filled).toBeGreaterThan(0)
  })
})
