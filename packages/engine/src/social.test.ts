import { describe, expect, it } from 'vitest'
import { createRoster } from './agents.ts'
import {
  actionsFromFills,
  aggregateGroupMetrics,
  buildSocialGraph,
  herdingIndex,
  propagateContagion,
  type SocialAction,
} from './social.ts'

function roster() {
  return createRoster({ priorClose: 4.1, baselineDay: '2026-01-05', seed: 42, agentCount: 30 })
}

describe('social graph', () => {
  it('builds a deterministic directed graph with leaders and clusters', () => {
    const agents = roster()
    const first = buildSocialGraph(agents)
    const second = buildSocialGraph(agents)
    expect(first.nodes.size).toBe(37)
    expect(first.edges.length).toBeGreaterThan(50)
    expect(first.edges).toEqual(second.edges)
    const hotMoney = agents.find((agent) => agent.profile.role === 'hot_money')!
    const followers = first.incoming.get(agents.find((agent) => agent.profile.cohort === 'retail')!.profile.agentId) ?? []
    expect(followers.some((edge) => edge.from === hotMoney.profile.agentId)).toBe(true)
  })

  it('propagates a leader sell into retail peers and exports paths', () => {
    const agents = roster()
    const graph = buildSocialGraph(agents)
    const leader = agents.find((agent) => agent.profile.role === 'hot_money')!
    const actions = new Map<string, SocialAction>()
    for (const agent of agents) {
      actions.set(agent.profile.agentId, {
        agentId: agent.profile.agentId,
        side: agent.profile.agentId === leader.profile.agentId ? 'sell' : 'hold',
        strength: agent.profile.agentId === leader.profile.agentId ? 1 : 0,
      })
    }
    const signals = propagateContagion(graph, actions, 6)
    const retailSignals = agents
      .filter((agent) => agent.profile.cohort === 'retail')
      .map((agent) => signals.get(agent.profile.agentId)!)
    expect(retailSignals.some((signal) => signal.peerSell > 0)).toBe(true)
    expect(retailSignals.flatMap((signal) => signal.paths).some((path) => path.source === leader.profile.agentId)).toBe(true)
  })

  it('stays neutral without actions', () => {
    const agents = roster()
    const graph = buildSocialGraph(agents)
    const actions = new Map<string, SocialAction>(agents.map((agent) => [agent.profile.agentId, {
      agentId: agent.profile.agentId,
      side: 'hold' as const,
      strength: 0,
    }]))
    const signals = propagateContagion(graph, actions, 0)
    for (const signal of signals.values()) {
      expect(signal.peerBuy).toBe(0)
      expect(signal.peerSell).toBe(0)
      expect(signal.paths).toHaveLength(0)
    }
  })

  it('aggregates bounded group metrics and herding index', () => {
    const agents = roster()
    const metrics = aggregateGroupMetrics(agents)
    expect(metrics.sentimentTemperature).toBeGreaterThanOrEqual(-1)
    expect(metrics.sentimentTemperature).toBeLessThanOrEqual(1)
    expect(metrics.dispersion).toBeGreaterThanOrEqual(0)
    expect(metrics.fragility).toBeGreaterThanOrEqual(0)
    expect(metrics.fragility).toBeLessThanOrEqual(1)
    const actions = actionsFromFills(agents, [{ agentId: agents[0]!.profile.agentId, side: 'buy', qty: 1000 }], () => agents[0]!.profile.initialCash)
    expect(herdingIndex(actions)).toBeGreaterThan(0)
  })
})
