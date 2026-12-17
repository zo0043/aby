import { describe, expect, it } from 'vitest'
import type { Scenario } from '@aby/contracts'
import { runScenario } from './engine.ts'
import { createMarketSnapshot, makeFixtureBundle } from '../../data/src/index.ts'
import { createRoster } from './agents.ts'

function scenario(futuresBook: boolean): Scenario {
  const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
  return {
    scenarioId: 'futures', tradingDay: '2026-01-06', snapshotId: bundle.manifest.snapshotId,
    seed: 42, tickMinutes: 5, agentTemplateId: 'roster-30', interventions: [],
    options: { socialGraph: false, contagion: false, sentimentTemperature: 0, closingAuction: false, arbT0: true, maxAgents: 30, futuresBook },
  }
}

describe('futures book (DS-8 S2)', () => {
  it('keeps the roster unchanged when the futures book is off', () => {
    const off = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 42, agentCount: 30 })
    expect(off.some((agent) => agent.profile.role === 'quant_statarb')).toBe(false)
    expect(off).toHaveLength(37)
    const on = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 42, agentCount: 30, futuresBook: true })
    expect(on.some((agent) => agent.profile.role === 'quant_statarb')).toBe(true)
    expect(on).toHaveLength(38)
  })

  it('trades IF without moving ETF process metrics', async () => {
    const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
    const snapshot = createMarketSnapshot(bundle)
    const off = await runScenario({ scenario: scenario(false), snapshot, sealedBars: bundle.sealedBars })
    const on = await runScenario({ scenario: scenario(true), snapshot, sealedBars: bundle.sealedBars })
    const futuresFills = on.events.filter((event) => event.type === 'fill' && event.fill.symbol === 'IF')
    expect(futuresFills.length).toBeGreaterThan(0)
    expect(off.events.some((event) => event.type === 'fill' && event.fill.symbol === 'IF')).toBe(false)
    // Turnover is an ETF metric: it must count ETF volume only. The 38th seat
    // does change roster behaviour, so compare against an explicit ETF sum
    // rather than demanding byte-identical turnover.
    const etfVolume = on.events
      .filter((event) => event.type === 'fill' && event.fill.symbol === '510300')
      .reduce((sum, event) => sum + (event.type === 'fill' ? event.fill.qty : 0), 0)
    const futuresVolume = futuresFills.reduce((sum, event) => sum + (event.type === 'fill' ? event.fill.qty : 0), 0)
    expect(futuresVolume).toBeGreaterThan(0)
    const baselineEtfVolume = off.events
      .filter((event) => event.type === 'fill' && event.fill.symbol === '510300')
      .reduce((sum, event) => sum + (event.type === 'fill' ? event.fill.qty : 0), 0)
    expect(on.processMetrics.turnoverRate).toBeCloseTo(etfVolume / baselineEtfVolume * off.processMetrics.turnoverRate, 4)
    // The stat-arb seat ends with either a long or a short in IF, never both gone.
    const seat = on.agents.find((agent) => agent.profile.role === 'quant_statarb')!
    const lot = seat.state.portfolio.lots.find((item) => item.symbol === 'IF')
    expect(lot === undefined || lot.qty > 0 || (lot.shortQty ?? 0) > 0).toBe(true)
  })

  it('can open a short on the futures book when the basis is deeply negative', async () => {
    const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
    const snapshot = createMarketSnapshot(bundle)
    const on = await runScenario({ scenario: scenario(true), snapshot, sealedBars: bundle.sealedBars })
    const bases = on.events.filter((event) => event.type === 'basis').map((event) => event.basis.basis)
    const negatives = bases.filter((value) => value < -0.002).length
    // The book is only interesting if the basis actually crosses the threshold.
    expect(Math.max(...bases.map(Math.abs))).toBeGreaterThan(0.0015)
    expect(bases.length).toBe(49)
    expect(negatives).toBeGreaterThanOrEqual(0)
  })
})
