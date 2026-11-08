import { describe, expect, it } from 'vitest'
import type { Agent, Fill, LlmClient, Scenario } from '@aby/contracts'
import { applyFill, cashOf, scoreForecast, sellableOf, validateOrder } from './index.ts'
import { createMarketSnapshot, makeFixtureBundle } from '../../data/src/index.ts'
import { runEnsemble, runScenario } from './engine.ts'
import { forkRun } from './engine.ts'
import { createRoster } from './agents.ts'
import { limitPrices } from './constraints.ts'
import { makeForecast } from './scoring.ts'
import { resumeFromCheckpoint } from './resume.ts'
import { IdempotentRunner, runKey } from './idempotent.ts'

const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
const snapshot = createMarketSnapshot(bundle)
const scenario: Scenario = {
  scenarioId: 'test-scenario',
  tradingDay: '2026-01-06',
  snapshotId: bundle.manifest.snapshotId,
  seed: 42,
  tickMinutes: 5,
  agentTemplateId: 'roster-30',
  interventions: [],
  options: { socialGraph: false, contagion: true, sentimentTemperature: 0, closingAuction: true, arbT0: false, maxAgents: 30 },
}

describe('deterministic engine', () => {
  it('produces the same event log for the same snapshot and seed', async () => {
    const a = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const b = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    expect(a.eventLogHash).toBe(b.eventLogHash)
    expect(a.stateHash).toBe(b.stateHash)
    expect(a.finalMarket.last).toBe(b.finalMarket.last)
  })

  it('runs one call auction plus 48 continuous 5-minute ticks', async () => {
    const result = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const marketTicks = result.events.filter((event) => event.type === 'tick')
    expect(marketTicks.filter((event) => event.tickIndex >= 0)).toHaveLength(48)
    expect(marketTicks.some((event) => event.tickIndex === -1)).toBe(true)
    expect(result.finalMarket.tickIndex).toBe(47)
    expect(result.events.some((event) => event.type === 'close')).toBe(true)
    expect(result.checkpoints.length).toBe(49)
  })

  it('supports the 1-minute demo timeline with 240 continuous ticks', async () => {
    const result = await runScenario({ scenario: { ...scenario, tickMinutes: 1 }, snapshot, sealedBars: bundle.sealedBars })
    const marketTicks = result.events.filter((event) => event.type === 'tick')
    expect(marketTicks.filter((event) => event.tickIndex >= 0)).toHaveLength(240)
    expect(result.finalMarket.tickIndex).toBe(239)
    expect(result.checkpoints.length).toBe(241)
  })

  it('raises buy notional under +40 sentiment and decays by the close', async () => {
    const hotScenario: Scenario = {
      ...scenario,
      interventions: [{ interventionId: 'int-temp', at: 0, kind: 'sentiment', audience: 'all', payload: { temperature: 40 } }],
    }
    const cold = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const hot = await runScenario({ scenario: hotScenario, snapshot, sealedBars: bundle.sealedBars })
    const qty = (result: Awaited<ReturnType<typeof runScenario>>, maxTick: number, side: 'buy' | 'sell') =>
      result.events.reduce((sum, event) => (event.type === 'fill' && event.tickIndex <= maxTick && event.fill.side === side
        ? sum + event.fill.qty
        : sum), 0)
    // A fixed multiplier on early buys was the wrong invariant: it measured the
    // knob against a news-blind baseline. The session clock now lets retail read
    // the overnight headline at the open, so the temperature competes with real
    // information instead of being the only bullish input.
    expect(qty(hot, 12, 'buy')).toBeGreaterThan(qty(cold, 12, 'buy'))
    expect(qty(hot, 12, 'sell')).toBeLessThan(qty(cold, 12, 'sell'))
    const earlyGap = qty(hot, 12, 'buy') - qty(cold, 12, 'buy')
    const fullGap = qty(hot, 47, 'buy') - qty(cold, 47, 'buy')
    expect(earlyGap).toBeGreaterThan(0)
    // The boost is front-loaded and gives way by the close, not sustained; the
    // close itself is a market-wide outcome and its sign is not this knob's
    // contract, so no price claim belongs here.
    expect(fullGap).toBeLessThan(earlyGap)
  })

  it('keeps psychology states bounded and cash non-negative', async () => {
    const result = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    for (const agent of result.agents) {
      for (const value of Object.values(agent.state.states)) {
        expect(value).toBeGreaterThanOrEqual(0)
        expect(value).toBeLessThanOrEqual(1)
      }
      expect(Number.isFinite(agent.state.beliefs.expectedReturn)).toBe(true)
      expect(agent.state.portfolio.cash).toBeGreaterThanOrEqual(0)
    }
  })

  it('enforces T+1 and fees at the order boundary', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 30 })
    const agent = roster[0]!
    agent.state.portfolio.lots = []
    const limits = limitPrices(4, '510300')
    // ETF 510300: commission=500 (min), stampTax=0, transferFee=0 (ETF exempt)
    const buy: Fill = {
      fillId: 'f1', orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy',
      qty: 1000, price: 4, notional: 400_000, fees: { commission: 500, stampTax: 0, transferFee: 0, total: 500 }, liquidity: 'taker', remainingQty: 0,
    }
    const cashBefore = cashOf(agent)
    applyFill(agent, buy, '2026-01-06')
    expect(cashOf(agent)).toBe(cashBefore - 400_500)
    expect(sellableOf(agent)).toBe(0)
    const sellIntent = {
      orderId: 'o2', agentId: agent.profile.agentId, tickIndex: 1, symbol: '510300', side: 'sell' as const, qty: 1000,
      type: 'market' as const, tif: 'day' as const, conviction: 1, decisionId: 'd2',
    }
    const market = {
      tickIndex: 1, session: 'morning' as const, asOf: '2026-01-06T09:40:00+08:00', symbol: '510300',
      open: 4, high: 4, low: 4, last: 4, volume: 0, amount: 0, netImbalance: 0, spread: 0.002, depthTop: 1000,
      limitState: 'none' as const, iopv: 4, premium: 0, participants: 0,
    }
    const rejection = validateOrder(sellIntent, agent, market, cashOf(agent), sellableOf(agent), limits)
    expect(rejection?.code).toBe('insufficient_position')
  })

  it('forks from a checkpoint without changing the baseline', async () => {
    const baseline = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const checkpoint = baseline.checkpoints.find((item) => item.tickIndex === 24)!
    const branch = await forkRun({ scenario, snapshot, sealedBars: bundle.sealedBars }, checkpoint, {
      interventionId: 'int-1', at: 24, kind: 'news', audience: 'all', payload: { headline: '测试利空', tone: 0.1, salience: 1 },
    }, 'B1', 'B1 · 13:05 · 测试利空')
    expect(branch.branch.parentBranchId).toBe('baseline')
    expect(branch.branch.scored).toBe(false)
    expect(branch.branch.forkCheckpointId).toBe(checkpoint.checkpointId)
    expect(branch.events.every((event) => event.tickIndex > 24)).toBe(true)
    expect(branch.score?.blockedReason).toBe('counterfactual')
    expect(baseline.finalMarket.last).toBe(baseline.checkpoints.find((item) => item.tickIndex === 47)?.market.last)
  })

  it('aggregates 3 seeds into a probability forecast and scores baseline only', async () => {
    const result = await runEnsemble({ scenario, snapshot, sealedBars: bundle.sealedBars, seedCount: 3 })
    expect(result.forecast.seeds).toHaveLength(3)
    expect(result.forecast.daily.pUp + result.forecast.daily.pDown + result.forecast.daily.pFlat).toBeCloseTo(1, 6)
    expect(result.score?.scored).toBe(true)
    expect(result.score?.realized?.returnT).toBeCloseTo(0.012447, 4)
    expect(result.forecast.daily.quantiles.p10).toBeLessThanOrEqual(result.forecast.daily.quantiles.p90)
  })

  it('blocks scoring for counterfactual branches', () => {
    const forecast = makeForecast({ runId: 'r', branchId: 'B1', asOf: '2026-01-06T15:00:00+08:00', returns: [0.01], seeds: [1], llmReused: false })
    const score = scoreForecast(forecast, 0.01, false, { turnoverRate: 0, volatility: 0, limitUpCount: 0, volumeVolatilityCorr: 0, orderFlowAutocorr: 0, dispositionEffect: 0, herdingIndex: 0, sentimentDispersion: 0 })
    expect(score.scored).toBe(false)
    expect(score.blockedReason).toBe('counterfactual')
  })

  it('uses the LLM exactly once per prompt and degrades invalid output to rules', async () => {
    let calls = 0
    const client: LlmClient = {
      model: 'test-model',
      decide: async () => {
        calls++
        return { action: 'buy', qty: 100, reason: '测试看多', confidence: 0.6 }
      },
    }
    const cache = new Map()
    const first = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, llm: client, llmCache: cache })
    const callsAfterFirst = calls
    expect(callsAfterFirst).toBeGreaterThan(0)
    expect(cache.size).toBe(callsAfterFirst)
    const llmDecisions = first.events.filter((event) => event.type === 'decision' && event.decision.llm)
    expect(llmDecisions.length).toBeGreaterThan(0)
    expect(llmDecisions.every((event) => event.type === 'decision' && event.decision.llm?.cacheKey.length === 64)).toBe(true)
    const second = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, llm: client, llmCache: cache })
    expect(calls).toBe(callsAfterFirst)
    expect(second.forecast.llmReusedAcrossSeeds).toBe(true)

    const invalid: LlmClient = { model: 'test-model', decide: async () => ({ action: 'buy', qty: 1_000_000_000_000, reason: 'x', confidence: 0.5 }) }
    const degraded = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, llm: invalid, llmCache: new Map() })
    expect(degraded.events.some((event) => event.type === 'llm_degraded')).toBe(true)
    const anyLlm = degraded.events.some((event) => event.type === 'decision' && event.decision.llm && !event.decision.llm.degraded)
    expect(anyLlm).toBe(false)
  })

  it('reuses the first seed LLM decision across seeds and records token usage', async () => {
    let calls = 0
    const client: LlmClient = {
      model: 'test-model',
      decide: async () => {
        calls++
        return { action: 'buy', qty: 100, reason: '测试看多', confidence: 0.6, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
      },
    }
    const result = await runEnsemble({ scenario, snapshot, sealedBars: bundle.sealedBars, seedCount: 3, llm: client, llmCache: new Map() })
    expect(result.llmMetrics?.calls).toBe(calls)
    expect(result.llmMetrics?.cacheHits).toBeGreaterThan(0)
    expect(result.llmMetrics?.inputTokens).toBe(calls * 10)
    expect(result.llmMetrics?.outputTokens).toBe(calls * 5)
    expect(result.forecast.llmReusedAcrossSeeds).toBe(true)
    expect(result.agents.length).toBeGreaterThan(0)
  })

  it('marks process distortion using manifest thresholds', async () => {
    const strict = createMarketSnapshot({
      ...bundle,
      manifest: {
        ...bundle.manifest,
        processThresholds: { limitUpCountMax: -1, volatilityRatioMin: 0, volatilityRatioMax: 1e9 },
      },
    })
    const result = await runScenario({ scenario, snapshot: strict })
    expect(result.score?.processDistorted).toBe(true)
    expect(result.score?.processDistortion).toMatchObject({
      reason: 'limitUpCount',
      thresholds: { limitUpCountMax: -1, volatilityRatioMin: 0, volatilityRatioMax: 1e9 },
    })
    expect(result.score?.processDistortion?.limitUpCount).toBe(result.score?.process.limitUpCount)
  })

  it('produces group state and contagion only when the social graph is enabled', async () => {
    const off = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    expect(off.events.some((event) => event.type === 'social_contagion')).toBe(false)
    expect(off.events.some((event) => event.type === 'group_state')).toBe(true)
    const socialScenario: Scenario = { ...scenario, options: { ...scenario.options, socialGraph: true } }
    const on = await runScenario({ scenario: socialScenario, snapshot, sealedBars: bundle.sealedBars })
    expect(on.events.some((event) => event.type === 'social_contagion')).toBe(true)
    const paths = on.events.filter((event) => event.type === 'social_contagion').flatMap((event) => event.paths)
    expect(paths.length).toBeGreaterThan(0)
    expect(paths.every((path) => path.source !== path.target)).toBe(true)
  })

  it('reports cohort flow as the last tick instead of an all-run total', async () => {
    const result = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const filledByTick = new Map<number, number>()
    for (const event of result.events) {
      if (event.type !== 'fill' && event.type !== 'seal_fill') continue
      filledByTick.set(event.tickIndex, (filledByTick.get(event.tickIndex) ?? 0) + event.fill.qty)
    }
    const ticksWithFlow = [...filledByTick.keys()].filter((tick) => filledByTick.get(tick)! > 0)
    expect(ticksWithFlow.length).toBeGreaterThan(3)
    for (const checkpoint of result.checkpoints) {
      const total = Object.values(checkpoint.lastCohortFlow ?? {}).reduce((sum, flow) => sum + flow.buy + flow.sell, 0)
      expect(total).toBe(filledByTick.get(checkpoint.tickIndex) ?? 0)
    }
  })

  it('carries v2 observability fields on every decision path', async () => {
    const client: LlmClient = { model: 'test-model', decide: async () => ({ action: 'sell', qty: 500, reason: '测试减仓', confidence: 0.7 }) }
    const v2Scenario: Scenario = { ...scenario, options: { ...scenario.options, socialGraph: true, arbT0: true } }
    const result = await runScenario({ scenario: v2Scenario, snapshot, sealedBars: bundle.sealedBars, llm: client, llmCache: new Map() })
    const decisions = result.events.filter((event) => event.type === 'decision').map((event) => event.decision)
    expect(decisions.length).toBeGreaterThan(100)
    expect(decisions.every((decision) => decision.contributions !== undefined)).toBe(true)
    expect(decisions.every((decision) => decision.intentAction !== undefined)).toBe(true)
    expect(decisions.every((decision) => Array.isArray(decision.constraints))).toBe(true)
    expect(decisions.some((decision) => decision.constraints?.includes('cooldown'))).toBe(true)
    const llmDecisions = decisions.filter((decision) => decision.llm !== undefined)
    expect(llmDecisions.length).toBeGreaterThan(0)
    expect(llmDecisions.every((decision) => decision.intentQty !== undefined && decision.contributions !== undefined)).toBe(true)
    const arbDecisions = decisions.filter((decision) => decision.factors.includes('arbitrage'))
    expect(arbDecisions.length).toBeGreaterThan(0)
    expect(arbDecisions.every((decision) => decision.intentQty !== undefined && decision.intentQty >= decision.qty)).toBe(true)
    const groups = result.events.filter((event) => event.type === 'group_state')
    expect(groups.length).toBeGreaterThan(0)
    expect(groups.every((event) => event.polarization !== undefined && event.participation !== undefined && event.cascadeDepth !== undefined)).toBe(true)
    expect(result.agents.every((agent) => (agent.state.socialCredibility ?? 1) >= 0.2)).toBe(true)
  })

  it('keeps a no-op fork on the same state path as the baseline (common random numbers)', async () => {
    const baseline = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const checkpoint = baseline.checkpoints.find((item) => item.tickIndex === 24)!
    const noop = await forkRun({ scenario, snapshot, sealedBars: bundle.sealedBars }, checkpoint, {
      interventionId: 'int-noop', at: 24, kind: 'sentiment', audience: 'all', payload: { temperature: 0 },
    }, 'B0', 'B0 · 无干预')
    expect(noop.stateHash).toBe(baseline.stateHash)
    expect(noop.finalMarket.last).toBe(baseline.finalMarket.last)
  })

  it('runs 100 agents with social contagion under five seconds', async () => {
    const largeScenario: Scenario = { ...scenario, agentTemplateId: 'roster-100', options: { ...scenario.options, socialGraph: true, maxAgents: 100 } }
    const started = Date.now()
    const result = await runScenario({ scenario: largeScenario, snapshot, sealedBars: bundle.sealedBars })
    const elapsed = Date.now() - started
    expect(result.agents).toHaveLength(100)
    expect(elapsed).toBeLessThan(5000)
    expect(result.checkpoints.length).toBe(49)
  })
})

describe('crash recovery', () => {
  it('resumes from a checkpoint with the same state and event log hash', async () => {
    const baseline = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const checkpoint = baseline.checkpoints.find((item) => item.tickIndex === 24)!
    const resumed = await resumeFromCheckpoint({
      scenario,
      snapshot,
      sealedBars: bundle.sealedBars,
      checkpoint,
      priorEvents: baseline.events,
      priorCheckpoints: baseline.checkpoints,
    })
    expect(resumed.stateHash).toBe(baseline.stateHash)
    expect(resumed.eventLogHash).toBe(baseline.eventLogHash)
    expect(resumed.events).toHaveLength(baseline.events.length)
    expect(resumed.events.map((event) => event.seq)).toEqual(baseline.events.map((event) => event.seq))
    expect(resumed.checkpoints.at(-1)?.stateHash).toBe(baseline.checkpoints.at(-1)?.stateHash)
  })

  it('routes ETF premium arbitrage through orders and keeps the premium near NAV', async () => {
    const arbScenario: Scenario = { ...scenario, options: { ...scenario.options, arbT0: true } }
    const result = await runScenario({ scenario: arbScenario, snapshot, sealedBars: bundle.sealedBars })
    const arbitrageDecisions = result.events.filter((event) => event.type === 'decision' && event.decision.factors.includes('arbitrage'))
    expect(arbitrageDecisions.length).toBeGreaterThan(0)
    const premiums = result.events
      .flatMap((event) => event.type === 'tick' && event.tickIndex >= 0 ? [Math.abs(event.market.premium ?? 0)] : [])
      .sort((a, b) => a - b)
    expect(premiums[Math.floor(premiums.length / 2)] ?? 1).toBeLessThan(0.02)
    expect(result.events.some((event) => event.type === 'order_intent' && event.intent.orderId.startsWith('arb-ord-'))).toBe(true)
    expect(result.eventLogHash).toBe((await runScenario({ scenario: arbScenario, snapshot, sealedBars: bundle.sealedBars })).eventLogHash)
  })
})

describe('idempotency and cancellation', () => {
  it('returns the same result for the same run key and rejects cancellation', async () => {
    let calls = 0
    const runner = new IdempotentRunner()
    const key = runKey(scenario, bundle.manifest.snapshotId, 3)
    const first = await runner.run(key, async () => {
      calls++
      return runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    })
    const second = await runner.run(key, async () => {
      calls++
      return runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    })
    expect(calls).toBe(1)
    expect(second.stateHash).toBe(first.stateHash)
    const controller = new AbortController()
    controller.abort()
    await expect(runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, signal: controller.signal })).rejects.toThrow(/cancelled/)
  })
})
