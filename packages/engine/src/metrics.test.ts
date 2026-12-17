import { describe, expect, it } from 'vitest'
import type { Agent, Fill, ProcessMetrics, Scenario } from '@aby/contracts'
import { computeProcessMetrics, explainProcessDistortion } from './metrics.ts'
import { createRoster } from './agents.ts'
import { runScenario } from './engine.ts'
import { createMarketSnapshot, makeFixtureBundle } from '../../data/src/index.ts'

function sell(realizedPnl: number): Fill {
  return {
    fillId: `f-${realizedPnl}`,
    orderId: `o-${realizedPnl}`,
    agentId: 'a1',
    tickIndex: 1,
    symbol: '510300',
    side: 'sell',
    qty: 100,
    price: 4,
    notional: 40_000,
    fees: { commission: 0, stampTax: 0, transferFee: 0, total: 0 },
    liquidity: 'taker',
    remainingQty: 0,
    realizedPnl,
  }
}

describe('process metrics', () => {
  it('measures disposition from realized sell outcomes', () => {
    const metrics = computeProcessMetrics([], [], [sell(100), sell(-100), sell(0)], 10_000)
    expect(metrics.dispositionEffect).toBeCloseTo(2 / 3, 6)
  })

  it('returns zero disposition when nothing was sold', () => {
    expect(computeProcessMetrics([], [], [], 10_000).dispositionEffect).toBe(0)
  })
})

function metrics(over: Partial<ProcessMetrics>): ProcessMetrics {
  return {
    turnoverRate: 1.27, volatility: 0.001, limitUpCount: 0, volumeVolatilityCorr: 0.28,
    orderFlowAutocorr: -0.14, dispositionEffect: 0.3, herdingIndex: 0.38, sentimentDispersion: 0.01,
    ...over,
  }
}

describe('explainProcessDistortion', () => {
  it('reports the limit-up cap as the reason when no usable baseline exists', () => {
    expect(explainProcessDistortion(metrics({ limitUpCount: 10 }), 0)).toBeUndefined()
    const over = explainProcessDistortion(metrics({ limitUpCount: 11 }), 0)
    expect(over?.reason).toBe('limitUpCount')
    expect(over?.limitUpCount).toBe(11)
    expect(over?.volatilityRatio).toBeUndefined()
  })

  it('reports the ratio it actually judged, with the baseline it used', () => {
    const low = explainProcessDistortion(metrics({ volatility: 0.0004 }), 0.001)
    expect(low).toMatchObject({ reason: 'volatilityRatio', volatilityRatio: 0.4, baselineVolatility: 0.001 })
    expect(explainProcessDistortion(metrics({ volatility: 0.0021 }), 0.001)?.reason).toBe('volatilityRatio')
    expect(explainProcessDistortion(metrics({ volatility: 0.0012 }), 0.001)).toBeUndefined()
  })

  it('honours the snapshot thresholds instead of a hardcoded band', () => {
    const thresholds = { limitUpCountMax: 4, volatilityRatioMin: 0.9, volatilityRatioMax: 1.1 }
    expect(explainProcessDistortion(metrics({ limitUpCount: 5 }), 0.001, thresholds)?.thresholds).toEqual(thresholds)
    expect(explainProcessDistortion(metrics({ volatility: 0.0012 }), 0.001, thresholds)?.reason).toBe('volatilityRatio')
  })
})

/**
 * T0.3: the forced-liquidation counter used to filter `margin-`, a prefix no producer ever
 * wrote (engine.ts stamps `pressure-${plan.kind}-…`), so a real margin-call cascade always
 * read 0. This drives the actual engine end to end — no mocked fills — with a leveraged
 * agent whose maintenance ratio sits below the 130% line, then asserts the metric the panel
 * reads is non-zero and that only genuine `margin_call` fills are counted.
 */
describe('forced liquidation counting (engine-driven, DS-5)', () => {
  const LEVERAGE_EQUITY = { cash: 100_000, debt: 400_000, qty: 1_000, costPrice: 4 }

  async function runWithMarginCall() {
    const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
    const snapshot = createMarketSnapshot(bundle)
    const agents: Agent[] = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 42, agentCount: 30 })
    for (const agent of agents) {
      if (agent.profile.role !== 'retail_leverage') continue
      agent.state.portfolio.cash = LEVERAGE_EQUITY.cash
      agent.state.portfolio.marginDebt = LEVERAGE_EQUITY.debt
      agent.state.portfolio.lots = [{
        symbol: '510300',
        qty: LEVERAGE_EQUITY.qty,
        sellable: LEVERAGE_EQUITY.qty,
        costPrice: LEVERAGE_EQUITY.costPrice,
        acquiredDay: '2026-01-05',
        peakPrice: LEVERAGE_EQUITY.costPrice * 1.05,
      } as never]
      agent.state.behaviorStage = 'normal'
    }
    const scenario: Scenario = {
      scenarioId: 'metrics-margin',
      tradingDay: '2026-01-06',
      snapshotId: bundle.manifest.snapshotId,
      seed: 42,
      tickMinutes: 5,
      agentTemplateId: 'roster-30',
      interventions: [],
      options: { socialGraph: false, contagion: false, sentimentTemperature: 0, closingAuction: false, arbT0: false, maxAgents: 30 },
    }
    const result = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, agents })
    return { result, fills: result.events.filter((event) => event.type === 'fill').map((event) => event.fill) }
  }

  it('counts a genuine margin call even though the fill is stamped pressure-margin_call-*', async () => {
    const { result, fills } = await runWithMarginCall()
    const marginFills = fills.filter((fill) => fill.orderId.startsWith('pressure-margin_call-'))
    // Guard the fixture: if the scenario stopped producing a margin call the metric test would
    // be vacuous, so assert the producer side first.
    expect(marginFills.length).toBeGreaterThanOrEqual(1)
    expect(result.processMetrics.forcedLiquidationCount).toBeGreaterThanOrEqual(1)
    expect(result.processMetrics.forcedLiquidationCount).toBe(marginFills.length)
    // Only margin_call plans are counted. This run can also contain non-margin pressure fills
    // (redemption / stop_loss), so the count must equal the margin_call subset — not every
    // `pressure-*` fill. On a run with only margin calls both subsets coincide, which is why
    // the discrimination is pinned separately by the test below.
    const pressureFills = fills.filter((fill) => fill.orderId.startsWith('pressure-'))
    expect(pressureFills.length).toBeGreaterThanOrEqual(marginFills.length)
    expect(result.processMetrics.forcedLiquidationCount).toBeLessThanOrEqual(pressureFills.length)
  })

  it('never counts non-margin pressure kinds (redemption / stop_loss / liquidation)', () => {
    const margin = { ...sell(0), orderId: 'pressure-margin_call-RL014--1' }
    const nonMargin = [
      { ...sell(0), orderId: 'pressure-redemption-MF001-3' },
      { ...sell(0), orderId: 'pressure-stop_loss-HM002-5' },
      { ...sell(0), orderId: 'pressure-liquidation-HM002-7' },
      { ...sell(0), orderId: 'pressure-break_even_release-TR003-2' },
      { ...sell(0), orderId: 'ord-a1-4-9' },
    ]
    const metrics = computeProcessMetrics([], [], [margin, ...nonMargin], 10_000)
    expect(metrics.forcedLiquidationCount).toBe(1)
  })
})
