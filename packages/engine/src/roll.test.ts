import { describe, expect, it } from 'vitest'
import type { RunResult, Score } from '@aby/contracts'
import { createRoster } from './agents.ts'
import { rollAgentToNextDay, rollAgents } from './roll.ts'
import { aggregate, cumulativeReturns, fiveDayQuantiles, fiveDayTruthWindows, splitDates, summarizeDay } from './replayBatch.ts'

const score: Score = {
  scoreId: 's1',
  forecastId: 'f1',
  scored: true,
  realized: { returnT: 0.012 },
  direction: { hit: true, predicted: 'up' },
  brier: { multiclass: 0.07, binary: 0.06 },
  calibration: { bins: [], ece: 0.12 },
  baselines: [],
  process: {
    turnoverRate: 1,
    volatility: 0.01,
    limitUpCount: 0,
    volumeVolatilityCorr: 0,
    orderFlowAutocorr: 0,
    dispositionEffect: 0,
    herdingIndex: 0,
    sentimentDispersion: 0,
  },
}

function fakeResult(overrides: Partial<RunResult> = {}): RunResult {
  return { score, ...overrides } as RunResult
}

describe('multi-day roll', () => {
  it('unlocks T+1, resets daily PnL, decays states and compresses memory', () => {
    const agents = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 42, agentCount: 30 })
    const agent = agents[0]!
    agent.state.portfolio.lots = [{ symbol: '510300', qty: 1000, sellable: 0, costPrice: 4, acquiredDay: '2026-01-06' }]
    agent.state.portfolio.realizedPnlDay = 12345
    agent.state.states.fear = 0.9
    agent.state.states.stress = 0.8
    agent.state.memory.recentDecisions = ['买入', '卖出', '观望']
    const roll = rollAgentToNextDay(agent, '2026-01-07', 4.2)
    expect(agent.state.portfolio.lots[0]!.sellable).toBe(1000)
    expect(agent.state.portfolio.realizedPnlDay).toBe(0)
    expect(agent.state.states.fear).toBeLessThan(0.9)
    expect(agent.state.states.stress).toBeLessThan(0.8)
    expect(agent.state.memory.recentDecisions).toHaveLength(0)
    expect(roll.summary).toContain('上一日')
    expect(agent.state.beliefs.anchorPrice).toBe(4.2)
    expect(agent.state.lastTrade).toBeUndefined()
  })

  it('rolls all agents without sharing references', () => {
    const agents = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 30 })
    const rolled = rollAgents(agents, '2026-01-07', 4.1)
    rolled[0]!.state.portfolio.cash = 1
    expect(agents[0]!.state.portfolio.cash).not.toBe(1)
  })
})

describe('replay batch', () => {
  it('splits dates into train/validation/test with at least one test day', () => {
    const dates = Array.from({ length: 20 }, (_, index) => `2026-02-${String(index + 1).padStart(2, '0')}`)
    const split = splitDates(dates)
    expect(split.train.length).toBe(12)
    expect(split.validation.length).toBe(4)
    expect(split.test.length).toBe(4)
    expect([...split.train, ...split.validation, ...split.test]).toHaveLength(20)
  })

  it('summarizes and aggregates only scored days', () => {
    const scored = summarizeDay('2026-02-01', 'train', fakeResult())
    const blocked = summarizeDay('2026-02-02', 'test', fakeResult({ score: { ...score, scored: false, blockedReason: 'counterfactual' } }))
    expect(scored.hit).toBe(true)
    expect(scored.brier).toBe(0.07)
    expect(blocked.hit).toBeNull()
    const aggregateResult = aggregate([scored, blocked], { train: ['2026-02-01'], validation: [], test: ['2026-02-02'] })
    expect(aggregateResult.scoredDays).toBe(1)
    expect(aggregateResult.hitRate).toBe(1)
    expect(aggregateResult.bySplit.test.days).toBe(0)
  })

  it('returns five-day quantiles and cumulative returns', () => {
    const quantiles = fiveDayQuantiles([0.01, 0.03, 0.02, -0.01, 0.04])
    expect(quantiles.p50).toBeCloseTo(0.02)
    expect(quantiles.samples).toEqual([-0.01, 0.01, 0.02, 0.03, 0.04])
    expect(cumulativeReturns([0.01, 0.01])).toEqual([0.01, 0.0201])
  })

  it('builds T..T+4 truth windows and leaves incomplete tails undefined', () => {
    const windows = fiveDayTruthWindows([0.01, 0.01, 0.01, 0.01, 0.01, 0.02])
    expect(windows[0]).toBeCloseTo(1.01 ** 5 - 1, 8)
    expect(windows[1]).toBeCloseTo(1.01 ** 4 * 1.02 - 1, 8)
    expect(windows.slice(2)).toEqual([undefined, undefined, undefined, undefined])
    expect(fiveDayTruthWindows([0.01, null, 0.01, 0.01, 0.01])[0]).toBeUndefined()
  })
})

import { makeFixtureBundle } from '../../data/src/index.ts'
import { createMarketSnapshot } from '../../data/src/index.ts'
import { runRollingScenario } from './rolling.ts'
import type { Scenario } from '@aby/contracts'

describe('rolling scenarios', () => {
  it('carries agents across days and builds a five-day distribution', async () => {
    const bundles = [
      makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 11, sealedDrift: -0.004 }),
      makeFixtureBundle({ replayDate: '2026-01-07', baselineDay: '2026-01-06', seed: 12, sealedDrift: 0.006 }),
      makeFixtureBundle({ replayDate: '2026-01-08', baselineDay: '2026-01-07', seed: 13, sealedDrift: 0.003 }),
    ]
    const scenario: Scenario = {
      scenarioId: 'roll',
      tradingDay: '2026-01-06',
      snapshotId: bundles[0]!.manifest.snapshotId,
      seed: 42,
      tickMinutes: 5,
      agentTemplateId: 'roster-30',
      interventions: [],
      options: { socialGraph: false, contagion: true, sentimentTemperature: 0, closingAuction: true, arbT0: false, maxAgents: 30 },
    }
    const result = await runRollingScenario({
      days: bundles.map((bundle) => ({ date: bundle.manifest.replayDate, snapshot: createMarketSnapshot(bundle), sealedBars: bundle.sealedBars })),
      scenario,
      seedCount: 2,
    })
    expect(result.chains).toHaveLength(2)
    expect(result.chains[0]!.results).toHaveLength(3)
    expect(result.chains[0]!.cumulativeReturns).toHaveLength(3)
    expect(result.fiveDay.p10).toBeLessThanOrEqual(result.fiveDay.p90)
    expect(result.dailyForecasts).toHaveLength(3)
  })
})
