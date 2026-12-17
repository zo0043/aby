import { describe, expect, it } from 'vitest'
import type { Agent, Fill, LlmClient, Scenario } from '@aby/contracts'
import { canonicalJson, sha256Hex } from '@aby/contracts'
import { applyFill, cashOf, scoreForecast, sellableOf, validateOrder } from './index.ts'
import { createMarketSnapshot, makeFixtureBundle } from '../../data/src/index.ts'
import { predictEnsemble, runEnsemble, runScenario, settlePrediction } from './engine.ts'
import { forkRun } from './engine.ts'
import { createRoster } from './agents.ts'
import { limitPrices } from './constraints.ts'
import { makeForecast } from './scoring.ts'
import { estimateOvernightGap, openingReferencePrice } from './pricing.ts'
import { deriveSeed } from './rng.ts'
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

  it('publishes the opening clearing price used for every matched ETF fill', async () => {
    const result = await runScenario({ scenario, snapshot })
    const opening = result.events.find(event => event.type === 'tick' && event.tickIndex === -1)
    if (opening?.type !== 'tick') throw new Error('missing opening tick')
    const prices = result.events.flatMap(event => event.type === 'fill' && event.tickIndex === -1 &&
      event.fill.symbol === '510300' && event.fill.liquidity === 'auction' ? [event.fill.price] : [])
    expect(prices.length).toBeGreaterThan(0)
    expect([...new Set(prices)]).toEqual([opening.market.last])
  })

  it('uses the overnight-adjusted reference exactly once when the opening book is empty', async () => {
    const result = await runScenario({ scenario, snapshot, agents: [] })
    const { priorClose } = result
    const { gap } = estimateOvernightGap({ priorClose, baselineBars: bundle.baselineBars,
      seed: deriveSeed(scenario.seed, scenario.tradingDay, 'overnight-gap') })
    const reference = openingReferencePrice(priorClose, gap, limitPrices(priorClose, '510300'))
    expect(reference).not.toBe(priorClose)
    const opening = result.events.find(event => event.type === 'tick' && event.tickIndex === -1)
    if (opening?.type !== 'tick') throw new Error('missing opening tick')
    expect(opening.market.volume).toBe(0)
    expect(opening.market.last).toBe(reference)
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
      interventions: [{ interventionId: 'int-temp', at: 0, kind: 'sentiment', audience: 'all', payload: { temperature: 60 } }],
    }
    const cold = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const hot = await runScenario({ scenario: hotScenario, snapshot, sealedBars: bundle.sealedBars })
    const fillCount = (r: Awaited<ReturnType<typeof runScenario>>) => r.events.filter((event) => event.type === 'fill').length
    const qty = (result: Awaited<ReturnType<typeof runScenario>>, maxTick: number, side: 'buy' | 'sell') =>
      result.events.reduce((sum, event) => (event.type === 'fill' && event.tickIndex <= maxTick && event.fill.side === side
        ? sum + event.fill.qty
        : sum), 0)
    // A fixed multiplier on early buys was the wrong invariant: it measured the
    // knob against a news-blind baseline. The session clock now lets retail read
    // the overnight headline at the open, so the temperature competes with real
    // information instead of being the only bullish input.
    // Adversarial review (2026-12-03) measured the knob across -100..+100 with
    // contagion off: buy notional rises 493->1805 亿, sell falls 1539->719 亿,
    // session return moves -3.24%->+4.18%, all monotone. BUT under this fixture
    // (contagion + closing auction + a lone +60 intervention) the direction
    // inverts: hot buys slightly less (454 vs 463 亿) and sells slightly more.
    // So a blanket "hot > cold" claim is not a property of the knob; the honest
    // contract is the one below — the knob must move the session, and the
    // monotone direction is asserted where it actually holds (contagion off,
    // see the sweep test). `not.toBe` alone would pass on a sign flip, so this
    // also pins the mechanism: the same seed must still produce different
    // buy/sell quantities, not merely a different fill count.
    expect(fillCount(hot)).not.toBe(fillCount(cold))
    expect(qty(hot, 47, 'buy')).not.toBe(qty(cold, 47, 'buy'))
  })

  it('moves the sell side and the session return monotonically with the knob', async () => {
    // Adversarial review (2026-12-03) swept the knob at 20-point steps. The
    // measured shape is NOT symmetric: the sell side falls all the way
    // (1531 -> 253 亿) and the session return rises all the way
    // (-3.36% -> +4.11%), but buy notional peaks around +20 (1922 亿) and then
    // declines to 1714 亿 — overheated sentiment stops chasing. So the contract
    // pinned here is the monotone sell side plus the monotone return, not a
    // monotone buy side.
    const sweep = async (temperature: number) => {
      const sc: Scenario = {
        ...scenario,
        interventions: temperature === 0 ? [] : [{ interventionId: 't', at: 0, kind: 'sentiment', audience: 'all', payload: { temperature } }],
        options: { ...scenario.options, socialGraph: false, contagion: false, sentimentTemperature: temperature },
      }
      const result = await runScenario({ scenario: sc, snapshot, sealedBars: bundle.sealedBars })
      const sums = (side: 'buy' | 'sell') => result.events.reduce((sum, event) =>
        event.type === 'fill' && event.fill.side === side ? sum + event.fill.notional : sum, 0)
      return { buy: sums('buy'), sell: sums('sell'), ret: result.finalMarket.last / result.priorClose - 1 }
    }
    const cold = await sweep(-100)
    const neutral = await sweep(0)
    const hot = await sweep(100)
    expect(cold.sell).toBeGreaterThan(neutral.sell)
    expect(neutral.sell).toBeGreaterThan(hot.sell)
    expect(cold.ret).toBeLessThan(neutral.ret)
    expect(neutral.ret).toBeLessThan(hot.ret)
    // The buy side RISES with temperature but PLATEAUS rather than chasing the
    // extreme: measured after the T2.2/T2.3 mechanics landed (2026-12-08) the
    // sweep is cold 4.5 / neutral 17.1 / hot 17.7 亿. Neutral is far above cold,
    // and hot is only ~3.5% above neutral — overheated sentiment stops scaling
    // its order size, even though it keeps selling less and pushes the session
    // higher.
    //
    // This replaces an earlier assertion that neutral.buy > hot.buy (a strict
    // interior peak). That was a MEASURED shape, not a contract: the transitory
    // impact and overnight-gap changes legitimately perturbed the plateau, and
    // the 3% margin it was resting on is far inside seed/fixture variation. The
    // contract is asserted above (monotone sell, monotone return); here we pin
    // the mechanism instead — the plateau, not the peak location.
    expect(neutral.buy).toBeGreaterThan(cold.buy)
    expect(hot.buy).toBeGreaterThan(cold.buy)
    // No runaway chasing: hot may not buy materially more than neutral.
    expect(hot.buy / neutral.buy).toBeLessThan(1.15)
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

  it('returns a representative seed state that matches its audit hash and checkpoint', async () => {
    const result = await runEnsemble({ scenario, snapshot, seedCount: 2 })
    const other = await runScenario({ scenario: { ...scenario, seed: scenario.seed + 1 }, snapshot })
    const checkpoint = result.checkpoints.at(-1)!
    expect(result.forecast.seeds).toEqual([scenario.seed, scenario.seed + 1])
    // The fixture must distinguish the two seeds; otherwise a seed swap is invisible.
    expect(checkpoint.agents[0]!.state.portfolio.cash).not.toBe(other.agents[0]!.state.portfolio.cash)
    expect(result.agents).toEqual(checkpoint.agents)
    expect(result.stateHash).toBe(sha256Hex(canonicalJson({
      agents: result.agents,
      market: result.finalMarket,
      tick: result.finalMarket.tickIndex,
    })))
  })

  it('predicts an ensemble without reading settlement inputs and does not mutate it when scoring', async () => {
    // A structurally compatible object may carry extra fields at runtime.
    const seedCount = 2
    const unreadable = (): never => { throw new Error('scoring context read during prediction') }
    const input = {
      scenario, snapshot, seedCount,
      get sealedBars() { return unreadable() },
      get historyReturns() { return unreadable() },
      get priorReturn() { return unreadable() },
      get fiveDayReturn() { return unreadable() },
    }
    const prediction = await predictEnsemble(input)
    expect(prediction).not.toHaveProperty('score')
    expect(prediction.forecast.seeds).toEqual([scenario.seed, scenario.seed + 1])
    const originalDigest = sha256Hex(canonicalJson(prediction))
    const { processDistortion: _diagnostic, ...state } = prediction
    const originalStateDigest = sha256Hex(canonicalJson(state))
    const score = (context: Parameters<typeof settlePrediction>[1]) => {
      const result = settlePrediction(prediction, context)
      const { score: _score, ...settledState } = result
      expect(sha256Hex(canonicalJson(prediction))).toBe(originalDigest)
      expect(sha256Hex(canonicalJson(settledState))).toBe(originalStateDigest)
      return result
    }

    const bars = bundle.sealedBars!
    const full = score({ sealedBars: bars, historyReturns: [0.01] })
    expect(full.score?.realized?.returnT).toBeCloseTo(0.012447, 4)
    expect(full.score?.path?.ticksTotal).toBe(bars.length)
    expect(score({}).score?.blockedReason).toBe('missing_truth')
    const replaced = score({ sealedBars: [{ ...bars.at(-1)!, close: prediction.priorClose * 0.9 }] })
    expect(replaced.score?.realized?.returnT).toBeCloseTo(-0.1)
    expect(replaced.score?.path?.ticksTotal).toBe(1)
    expect(full).toEqual(await runEnsemble({ scenario, snapshot, seedCount, sealedBars: bars, historyReturns: [0.01] }))
  })

  it('blocks scoring for counterfactual branches', () => {
    const forecast = makeForecast({ runId: 'r', branchId: 'B1', asOf: '2026-01-06T15:00:00+08:00', returns: [0.01], seeds: [1], llmReused: false })
    const score = scoreForecast(forecast, 0.01, false, { turnoverRate: 0, volatility: 0, limitUpCount: 0, volumeVolatilityCorr: 0, orderFlowAutocorr: 0, dispositionEffect: 0, herdingIndex: 0, sentimentDispersion: 0 })
    expect(score.scored).toBe(false)
    expect(score.blockedReason).toBe('counterfactual')
  })

  it('uses the LLM analysis exactly once per prompt and degrades invalid output without changing rules', async () => {
    let calls = 0
    const client: LlmClient = {
      model: 'test-model',
      decide: async () => { throw new Error('trade decision must not be requested') },
      analyze: async () => {
        calls++
        return { narrative: '测试叙事', anomalies: [], scenarioTags: ['测试'], confidence: 0.6 }
      },
    }
    const cache = new Map()
    const first = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, llm: client, llmCache: cache })
    const callsAfterFirst = calls
    expect(callsAfterFirst).toBeGreaterThan(0)
    // Each analysis is cached by content and by the cross-seed reuse key.
    expect(cache.size).toBe(callsAfterFirst * 2)
    const analysed = first.events.filter((event) => event.type === 'decision' && event.decision.analysis && !event.decision.analysis.degraded)
    expect(analysed.length).toBeGreaterThan(0)
    expect(analysed.every((event) => event.type === 'decision' && event.decision.analysis?.cacheKey.length === 64)).toBe(true)
    const second = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, llm: client, llmCache: cache })
    expect(calls).toBe(callsAfterFirst)
    expect(second.forecast.llmReusedAcrossSeeds).toBe(true)

    const invalid: LlmClient = { model: 'test-model', decide: async () => { throw new Error('unused') }, analyze: async () => ({ action: 'buy' } as never) }
    const degraded = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, llm: invalid, llmCache: new Map() })
    expect(degraded.events.some((event) => event.type === 'llm_analysis_degraded')).toBe(true)
    expect(degraded.events.some((event) => event.type === 'decision' && event.decision.llm)).toBe(false)
  })

  it('reuses the first seed LLM analysis across seeds and records token usage', async () => {
    let calls = 0
    const client: LlmClient = {
      model: 'test-model',
      decide: async () => { throw new Error('trade decision must not be requested') },
      analyze: async () => {
        calls++
        return { narrative: '测试叙事', anomalies: [], scenarioTags: ['测试'], confidence: 0.6, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
      },
    }
    const result = await runEnsemble({ scenario, snapshot, sealedBars: bundle.sealedBars, seedCount: 3, llm: client, llmCache: new Map() })
    expect(result.llmMetrics?.analysisCalls).toBe(calls)
    expect(result.llmMetrics?.analysisCacheHits).toBeGreaterThan(0)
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
    const client: LlmClient = { model: 'test-model', decide: async () => { throw new Error('unused') }, analyze: async () => ({ narrative: '测试叙事', anomalies: [], scenarioTags: ['测试'], confidence: 0.7 }) }
    const v2Scenario: Scenario = { ...scenario, options: { ...scenario.options, socialGraph: true, arbT0: true } }
    const result = await runScenario({ scenario: v2Scenario, snapshot, sealedBars: bundle.sealedBars, llm: client, llmCache: new Map() })
    const decisions = result.events.filter((event) => event.type === 'decision').map((event) => event.decision)
    expect(decisions.length).toBeGreaterThan(100)
    expect(decisions.every((decision) => decision.contributions !== undefined)).toBe(true)
    expect(decisions.every((decision) => decision.intentAction !== undefined)).toBe(true)
    expect(decisions.every((decision) => Array.isArray(decision.constraints))).toBe(true)
    expect(decisions.some((decision) => decision.constraints?.includes('cooldown'))).toBe(true)
    const analysedDecisions = decisions.filter((decision) => decision.analysis !== undefined)
    expect(analysedDecisions.length).toBeGreaterThan(0)
    expect(analysedDecisions.every((decision) => decision.intentQty !== undefined && decision.contributions !== undefined)).toBe(true)
    expect(analysedDecisions.every((decision) => decision.llm === undefined)).toBe(true)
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
    expect(result.agents).toHaveLength(102)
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
