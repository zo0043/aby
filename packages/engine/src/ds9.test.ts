import { describe, expect, it } from 'vitest'
import type { Agent, LlmClient, Scenario } from '@aby/contracts'
import { createRoster } from './agents.ts'
import { runScenario } from './engine.ts'
import { createMarketSnapshot, makeFixtureBundle } from '../../data/src/index.ts'
import { buildAnalysisPrompt, validateLlmAnalysis } from './llm.ts'

function fixture() {
  const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
  const snapshot = createMarketSnapshot(bundle)
  const scenario: Scenario = {
    scenarioId: 'ds9', tradingDay: '2026-01-06', snapshotId: bundle.manifest.snapshotId,
    seed: 42, tickMinutes: 5, agentTemplateId: 'roster-30', interventions: [],
    options: { socialGraph: false, contagion: false, sentimentTemperature: 0, closingAuction: false, arbT0: false, maxAgents: 30 },
  }
  return { bundle, snapshot, scenario }
}

function eligibleRoster(): Agent[] {
  const agents = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 42, agentCount: 30 })
  for (const agent of agents) agent.profile.llmEligible = false
  agents.find((agent) => agent.profile.role !== 'state_stabilizer')!.profile.llmEligible = true
  return agents
}

describe('LLM analysis sidecar (DS-9)', () => {
  it('validates explanatory output and rejects trade fields', () => {
    const ok = validateLlmAnalysis({ narrative: '机构调仓迹象', anomalies: ['放量滞涨'], scenarioTags: ['轮动'], confidence: 0.7 })
    expect(ok.ok).toBe(true)
    const bad = validateLlmAnalysis({ narrative: 'x', anomalies: [], scenarioTags: [], confidence: 0.7, action: 'buy' })
    expect(bad.ok).toBe(false)
    expect(validateLlmAnalysis({ narrative: 'x'.repeat(281), anomalies: [], scenarioTags: [], confidence: 0.7 }).ok).toBe(false)
  })

  it('builds an analysis prompt without action/qty instructions', () => {
    const { bundle, scenario } = fixture()
    const agent = eligibleRoster()[0]!
    const packet = {
      hash: 'p', asOf: '2026-01-06T10:00:00+08:00', tickIndex: 6, cohort: agent.profile.cohort,
      market: { last: 4, ret1: 0, ret5: 0, vol20: 0.001, volume: 0, limitState: 'none' },
      news: [], social: undefined, fundFlow: undefined, channelWeights: agent.profile.infoPolicy,
      flags: { missingChannels: [], truncated: false, packetInjected: false, newsUnscored: 0 },
      private: { cash: 1, positions: [], pnlDay: 0, costBasis: 4, memoryDigest: { summary: '' }, traits: agent.profile.traits, states: agent.state.states, beliefs: agent.state.beliefs },
    } as never
    const prompt = buildAnalysisPrompt({ agentId: agent.profile.agentId, role: agent.profile.role, packet, promptHash: 'p' })
    expect(prompt.system).toContain('不是交易决策器')
    expect(prompt.system).not.toContain('action(buy|sell|hold)')
  })

  it('never changes trades or agent state when analysis succeeds', async () => {
    const { bundle, snapshot, scenario } = fixture()
    const baseline = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, agents: eligibleRoster() })
    const client: LlmClient = {
      model: 'fake-analysis',
      decide: async () => { throw new Error('decide must not be called') },
      analyze: async () => ({ narrative: '解释性叙事', anomalies: ['异常'], scenarioTags: ['测试'], confidence: 0.6 }),
    }
    const analysed = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, agents: eligibleRoster(), llm: client })
    expect(analysed.finalMarket.last).toBe(baseline.finalMarket.last)
    expect(analysed.agents).toEqual(baseline.agents)
    const analysedDecision = analysed.events.find((event) => event.type === 'decision' && event.decision.analysis)
    expect(analysedDecision).toBeDefined()
    expect(analysed.llmMetrics!.analysisCalls).toBeGreaterThan(0)
    expect(analysed.llmMetrics!.calls).toBe(0)
  })

  it('degrades analysis without changing the rule decision', async () => {
    const { bundle, snapshot, scenario } = fixture()
    const baseline = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, agents: eligibleRoster() })
    const client: LlmClient = {
      model: 'fake-fail',
      decide: async () => { throw new Error('decide must not be called') },
      analyze: async () => { throw new Error('llm_timeout') },
    }
    const analysed = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, agents: eligibleRoster(), llm: client })
    expect(analysed.finalMarket.last).toBe(baseline.finalMarket.last)
    expect(analysed.agents).toEqual(baseline.agents)
    expect(analysed.llmMetrics!.analysisDegraded).toBeGreaterThan(0)
    expect(analysed.events.some((event) => event.type === 'llm_analysis_degraded')).toBe(true)
  })
})
