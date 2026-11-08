import { describe, expect, it } from 'vitest'
import type { Agent, InformationPacket } from '@aby/contracts'
import { createRoster } from './agents.ts'
import {
  accrueMarginInterest,
  applyFill,
  feeBreakdown,
  limitPrices,
  marginRatio,
  markToMarket,
  portfolioEquity,
} from './constraints.ts'
import {
  decideQty,
  participationFactor,
  referencePrice,
  scoreActions,
  targetWeightFor,
  updateBehaviorStage,
  updateRedemptionPressure,
  updatePsychology,
} from './psychology.ts'
import { advanceMarket, createInitialMarket } from './pricing.ts'
import { executeOrders } from './matching.ts'
import {
  aggregateGroupMetrics,
  buildSocialGraph,
  propagateContagion,
  type SocialAction,
  type SocialGraph,
} from './social.ts'
import { realizedFiveDayReturn } from './scoring.ts'
import { Rng } from './rng.ts'
import { runScenario, ruleDecision, peerCohortPnlRatio } from './engine.ts'
import { createMarketSnapshot, makeFixtureBundle } from '../../data/src/index.ts'
import type { Scenario } from '@aby/contracts'

function roster() {
  return createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 42, agentCount: 30 })
}

function trappedAgent(): Agent {
  const agent = roster().find((item) => item.profile.role === 'retail_trapped')!
  agent.state.portfolio.cash = 1_000_000
  agent.state.portfolio.lots = [{ symbol: '510300', qty: 1000, sellable: 1000, costPrice: 4, acquiredDay: '2026-01-05', peakPrice: 4.2 }]
  agent.state.states.stress = 0.3
  agent.state.behaviorStage = 'normal'
  return agent
}

function packet(last: number, ret5 = 0): InformationPacket {
  return {
    market: { last, ret1: 0, ret5, vol20: 0.01, volume: 0, limitState: 'none' },
    social: { bullishShare: 0.5, bearishShare: 0.5 },
    signals: { moneyflow: null, fundamentals: null, orderflow: null },
    channelWeights: { news: 3, social: 3, moneyflow: 1, fundamentals: 1, premium_basis: 0, orderflow: 1, private: 3 },
  } as unknown as InformationPacket
}

describe('accounting and equity v2', () => {
  it('uses cash + market value - margin debt for equity and drawdown', () => {
    const agent = trappedAgent()
    agent.state.portfolio.cash = 500_000
    agent.state.portfolio.marginDebt = 200_000
    agent.state.portfolio.equityPeak = 800_000
    expect(portfolioEquity(agent, 4)).toBe(500_000 + 400_000 - 200_000)
    const mtm = markToMarket(agent, 3.6)
    expect(mtm.equity).toBe(500_000 + 360_000 - 200_000)
    expect(mtm.drawdown).toBeGreaterThan(0)
    expect(marginRatio(agent, 3.6)).toBeCloseTo((500_000 + 360_000) / 200_000, 6)
  })

  it('reads the maintenance ratio as collateral over debt at the 130% line', () => {
    const agent = trappedAgent()
    agent.profile.role = 'retail_leverage'
    agent.state.portfolio.cash = 100_000
    agent.state.portfolio.marginDebt = 400_000
    agent.state.portfolio.lots = [{ symbol: '510300', qty: 1000, sellable: 1000, costPrice: 4, acquiredDay: '2026-01-05', peakPrice: 4 }]
    expect(marginRatio(agent, 4)).toBeCloseTo(500_000 / 400_000, 6)
    expect(updateBehaviorStage(agent, 4, 0)).toBe('margin_call')
    agent.state.portfolio.cash = 460_000
    expect(marginRatio(agent, 4)).toBeGreaterThan(1.3)
    expect(updateBehaviorStage(agent, 4, 0)).not.toBe('margin_call')
  })

  it('charges daily margin interest and capitalizes it when cash is short', () => {
    const agent = trappedAgent()
    agent.state.portfolio.marginDebt = 200_000
    agent.state.portfolio.cash = 0
    const interest = accrueMarginInterest(agent)
    expect(interest).toBe(30)
    expect(agent.state.portfolio.marginDebt).toBe(200_030)
  })

  it('adds buy commission to cost basis so round-trip PnL is net of both fees', () => {
    const agent = trappedAgent()
    agent.state.portfolio.lots = []
    const initial = agent.state.portfolio.cash
    const buyNotional = 4 * 1000 * 100
    const buyFees = feeBreakdown('buy', buyNotional, '510300')
    applyFill(agent, {
      fillId: 'b', orderId: 'b', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy',
      qty: 1000, price: 4, notional: buyNotional, fees: buyFees, liquidity: 'taker', remainingQty: 0,
    }, '2026-01-06')
    expect(agent.state.portfolio.lots[0]!.costPrice).toBe(4.005)
    agent.state.portfolio.lots[0]!.sellable = 1000
    const sellNotional = 4.1 * 1000 * 100
    const sellFees = feeBreakdown('sell', sellNotional, '510300')
    applyFill(agent, {
      fillId: 's', orderId: 's', agentId: agent.profile.agentId, tickIndex: 1, symbol: '510300', side: 'sell',
      qty: 1000, price: 4.1, notional: sellNotional, fees: sellFees, liquidity: 'taker', remainingQty: 0,
    }, '2026-01-06')
    expect(agent.state.portfolio.cash - initial).toBe(sellNotional - sellFees.total - buyNotional - buyFees.total)
  })
})

describe('reference-point behavior', () => {
  it('blends cost and peak into the reference price', () => {
    const agent = trappedAgent()
    expect(referencePrice(agent)).toBe(4.06)
  })

  it('creates a break-even sell peak around cost and holds deep losses', () => {
    const agent = trappedAgent()
    agent.state.states.stress = 0.1
    const near = scoreActions(agent, packet(4.02))
    const deep = scoreActions(agent, packet(3.6))
    expect(near.sell).toBeGreaterThan(deep.sell)
    expect(near.contributions.sell['break-even']).toBeGreaterThan(0.1)
    expect(deep.contributions.sell['loss-aversion']).toBeLessThan(0)
  })

  it('keeps a disposition ratio above 1.5 between gains and losses', () => {
    const agent = trappedAgent()
    const gain = scoreActions(agent, packet(4.12))
    const loss = scoreActions(agent, packet(3.9))
    expect(gain.sell / loss.sell).toBeGreaterThan(1.5)
  })

  it('raises the buy score by at least 1.2x at +40 temperature', () => {
    const agent = roster().find((item) => item.profile.role === 'retail_momentum')!
    agent.state.portfolio.cash = 1_000_000
    agent.state.portfolio.lots = [{ symbol: '510300', qty: 1000, sellable: 1000, costPrice: 4, acquiredDay: '2026-01-05', peakPrice: 4.2 }]
    agent.state.states.stress = 0.2
    agent.state.states.fear = 0.2
    agent.state.states.greed = 0.4
    const cold = scoreActions(agent, packet(4.04))
    const hot = scoreActions(agent, packet(4.04), 40)
    expect(hot.buy).toBeGreaterThan(cold.buy * 1.2)
  })

  it('lowers target weight as risk aversion rises', () => {
    const agent = roster().find((item) => item.profile.role === 'retail_momentum')!
    agent.profile.traits.riskAversion = 0.1
    const aggressive = targetWeightFor(agent, 4)
    agent.profile.traits.riskAversion = 0.9
    const conservative = targetWeightFor(agent, 4)
    expect(aggressive).toBeGreaterThan(conservative)
  })

  it('never spends more cash than available on a target-weight buy', () => {
    const agent = trappedAgent()
    agent.state.portfolio.cash = 500
    agent.state.portfolio.lots = []
    expect(decideQty(agent, 'buy', 4, new Rng(1))).toBe(0)
    agent.state.portfolio.cash = 5_000
    const qty = decideQty(agent, 'buy', 4, new Rng(1))
    expect(qty).toBeGreaterThanOrEqual(0)
    expect(qty * 4 * 100 + feeBreakdown('buy', qty * 4 * 100, '510300').total).toBeLessThanOrEqual(5_000)
  })
})

describe('lifecycle and institutions', () => {
  it('moves a trapped agent through adding, capitulation and reentry', () => {
    const agent = trappedAgent()
    agent.state.portfolio.cash = 500_000
    expect(updateBehaviorStage(agent, 3.6, 1)).toBe('adding')
    agent.state.states.stress = 0.9
    expect(updateBehaviorStage(agent, 2.9, 2)).toBe('capitulation')
    expect(updateBehaviorStage(agent, 3.5, 3)).toBe('hopeless')
    expect(updateBehaviorStage(agent, 4.0, 4)).toBe('reenter')
  })

  it('raises mutual-fund redemption pressure after losses', () => {
    const agent = roster().find((item) => item.profile.role === 'mutual_fund')!
    const before = agent.state.redemptionPressure ?? 0
    const after = updateRedemptionPressure(agent, -0.05)
    expect(after).toBeGreaterThan(before)
    expect(after).toBeLessThanOrEqual(1)
  })

  it('forces a margin liquidation when the maintenance ratio breaks', async () => {
    const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
    const snapshot = createMarketSnapshot(bundle)
    const agents = roster()
    const leveraged = agents.find((item) => item.profile.role === 'retail_leverage')!
    leveraged.state.portfolio.cash = 0
    leveraged.state.portfolio.marginDebt = 400_000
    leveraged.state.portfolio.lots = [{ symbol: '510300', qty: 1000, sellable: 1000, costPrice: 4, acquiredDay: '2026-01-05', peakPrice: 4 }]
    leveraged.state.lastTrade = { tickIndex: 999, side: 'sell' }
    const scenario: Scenario = {
      scenarioId: 'margin', tradingDay: '2026-01-06', snapshotId: bundle.manifest.snapshotId,
      seed: 42, tickMinutes: 5, agentTemplateId: 'roster-30', interventions: [],
      options: { socialGraph: false, contagion: false, sentimentTemperature: 0, closingAuction: false, arbT0: false, maxAgents: 30 },
    }
    const result = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars, agents })
    expect(result.events.some((event) => event.type === 'margin_call' && event.agentId === leveraged.profile.agentId)).toBe(true)
  })

  it('scales discretionary selling with the intraday participation curve', () => {
    const agent = trappedAgent()
    agent.state.portfolio.lots = [{ symbol: '510300', qty: 60_000, sellable: 60_000, costPrice: 4, acquiredDay: '2026-01-05', peakPrice: 4 }]
    agent.state.states.stress = 0
    agent.profile.traits.disposition = 0
    const target = targetWeightFor(agent, 4)
    expect(target).toBeLessThan(0.86)
    const positionValue = 60_000 * 4 * 100
    agent.state.portfolio.cash = Math.round((positionValue * (1 - 0.9)) / 0.9)
    const quiet = decideQty(agent, 'sell', 4, new Rng(7), 0.8)
    const busy = decideQty(agent, 'sell', 4, new Rng(7), 1.25)
    expect(quiet).toBeGreaterThan(0)
    expect(busy).toBeGreaterThan(quiet)
  })

  it('raises redemption pressure when peers outperform', () => {
    const agent = roster().find((item) => item.profile.role === 'mutual_fund')!
    agent.state.redemptionPressure = 0.2
    const lagging = updateRedemptionPressure(structuredClone(agent), -0.02, 0.01)
    const inLine = updateRedemptionPressure(structuredClone(agent), -0.02, -0.02)
    expect(lagging).toBeGreaterThan(inLine)
  })

  it('warms greed more than fear when temperature is positive', () => {
    const agent = trappedAgent()
    const hot = structuredClone(agent)
    const cold = structuredClone(agent)
    const signal = {
      ret: 0, ret5: 0, vol: 0.01, tone: 0.5, negative: 0, positive: 0, peerBuy: 0, peerSell: 0,
      drawdown: 0, realizedLoss: 0, pnlRatio: 0, temperature: 60, last: 4, missing: 0,
    }
    const hotUpdate = updatePsychology(hot, signal, 1)
    const coldUpdate = updatePsychology(cold, { ...signal, temperature: 0 }, 1)
    expect(hot.state.states.greed).toBeGreaterThan(cold.state.states.greed)
    expect((hotUpdate.delta.greed ?? 0)).toBeGreaterThan((coldUpdate.delta.greed ?? 0))
    expect((hotUpdate.delta.fear ?? 0)).toBeGreaterThanOrEqual((coldUpdate.delta.fear ?? 0))
  })

  it('records a T+1 locked sell intent instead of silently holding', () => {
    const agent = trappedAgent()
    agent.state.portfolio.lots[0]!.sellable = 0
    agent.state.states.fear = 0.95
    agent.state.states.stress = 0.95
    agent.state.states.greed = 0.1
    const decision = ruleDecision(
      agent,
      packet(3.6),
      { tickIndex: 10, asOf: '2026-01-06T10:00:00+08:00', session: 'morning', label: '10:00' } as never,
      new Rng(1),
      'd-t1',
      0,
      5,
      10_000,
    )
    expect(decision.action).toBe('hold')
    expect(decision.intentAction).toBe('sell')
    expect(decision.constraints).toContain('t1-locked')
    expect(decision.contributions).toBeDefined()
  })

  it('shapes intraday participation as a U', () => {
    expect(participationFactor(0)).toBeGreaterThan(participationFactor(24))
    expect(participationFactor(47)).toBeGreaterThan(participationFactor(24))
  })
})

describe('social v2', () => {
  it('averages cohort performance for peers only', () => {
    const base = roster().find((item) => item.profile.role === 'mutual_fund')!
    const agents = [0, 1, 2].map((index) => {
      const agent = structuredClone(base)
      agent.profile.agentId = `fund-${index}`
      agent.state.portfolio.lots = []
      agent.state.portfolio.cash = index * 1_000_000
      return agent
    })
    const peer = peerCohortPnlRatio(agents, 4)
    const pnl = (agent: Agent) => (agent.state.portfolio.cash - agent.profile.initialCash) / agent.profile.initialCash
    expect(peer(agents[0]!)).toBeCloseTo((pnl(agents[1]!) + pnl(agents[2]!)) / 2, 10)
    expect(peer(agents[2]!)).toBeCloseTo((pnl(agents[0]!) + pnl(agents[1]!)) / 2, 10)
    expect(peerCohortPnlRatio([agents[0]!], 4)(agents[0]!)).toBe(0)
  })

  it('raises influence for agents with better directional credibility', () => {
    const agents = roster()
    const target = agents.find((item) => item.profile.role === 'hot_money')!
    target.state.socialCredibility = 0.1
    const low = buildSocialGraph(agents).nodes.get(target.profile.agentId)!.influence
    target.state.socialCredibility = 1
    const high = buildSocialGraph(agents).nodes.get(target.profile.agentId)!.influence
    expect(high).toBeGreaterThan(low)
  })

  it('cancels opposing pressures instead of maxing buy and sell together', () => {
    const graph: SocialGraph = {
      nodes: new Map([
        ['a', { agentId: 'a', cohort: 'hot_money', role: 'hot_money', influence: 1, susceptibility: 0.5, herding: 0.5, stress: 0.1, trust: 0.5, credibility: 0.5 }],
        ['b', { agentId: 'b', cohort: 'hot_money', role: 'hot_money', influence: 1, susceptibility: 0.5, herding: 0.5, stress: 0.1, trust: 0.5, credibility: 0.5 }],
        ['c', { agentId: 'c', cohort: 'retail', role: 'retail_momentum', influence: 0.2, susceptibility: 0.8, herding: 0.8, stress: 0.1, trust: 0.5, credibility: 0.5 }],
      ]),
      edges: [
        { from: 'a', to: 'c', weight: 0.5 },
        { from: 'b', to: 'c', weight: 0.5 },
      ],
      incoming: new Map([
        ['c', [{ from: 'a', to: 'c', weight: 0.5 }, { from: 'b', to: 'c', weight: 0.5 }]],
      ]),
    }
    const actions = new Map<string, SocialAction>([
      ['a', { agentId: 'a', side: 'buy', strength: 1 }],
      ['b', { agentId: 'b', side: 'sell', strength: 1 }],
      ['c', { agentId: 'c', side: 'hold', strength: 0 }],
    ])
    const signal = propagateContagion(graph, actions, 1).get('c')!
    expect(signal.peerBuy).toBe(0)
    expect(signal.peerSell).toBe(0)
  })

  it('records two-hop paths through a non-acting intermediary', () => {
    const agents = roster()
    const graph = buildSocialGraph(agents)
    const leader = agents.find((item) => item.profile.role === 'hot_money')!
    const actions = new Map<string, SocialAction>(agents.map((agent) => [agent.profile.agentId, {
      agentId: agent.profile.agentId,
      side: agent.profile.agentId === leader.profile.agentId ? 'sell' as const : 'hold' as const,
      strength: agent.profile.agentId === leader.profile.agentId ? 1 : 0,
    }]))
    const signals = propagateContagion(graph, actions, 1)
    const paths = [...signals.values()].flatMap((signal) => signal.paths)
    expect(paths.some((path) => path.depth === 2 && path.via)).toBe(true)
  })

  it('uses equal-weight directional temperature and polarization', () => {
    const agents = roster()
    agents.forEach((agent) => { agent.state.states.greed = 0.8; agent.state.states.fear = 0.2 })
    const metrics = aggregateGroupMetrics(agents)
    expect(metrics.sentimentTemperature).toBeCloseTo(0.6, 6)
    expect(metrics.polarization).toBe(0)
  })
})

describe('microstructure v2', () => {
  it('makes large imbalances move price more than small ones', () => {
    const limits = limitPrices(4, '510300')
    const base = createInitialMarket('510300', 4, limits, '2026-01-06T09:30:00+08:00')
    const small = advanceMarket({
      previous: base, symbol: '510300', tickIndex: 0, session: 'morning', asOf: '2026-01-06T09:35:00+08:00',
      fills: [], netImbalance: 10_000, baselineVol: 0.002, volatility: 0.002, limits, rng: new Rng(1), depthShares: 1_000_000,
    })
    const large = advanceMarket({
      previous: base, symbol: '510300', tickIndex: 0, session: 'morning', asOf: '2026-01-06T09:35:00+08:00',
      fills: [], netImbalance: 500_000, baselineVol: 0.002, volatility: 0.002, limits, rng: new Rng(1), depthShares: 1_000_000,
    })
    const smallMove = small.last - base.last
    const largeMove = large.last - base.last
    expect(smallMove).toBeGreaterThan(0)
    expect(largeMove).toBeGreaterThan(smallMove * 2)
  })

  it('keeps the unfilled part of a large order as a residual instead of dropping it', () => {
    const agents = roster()
    const buyer = agents.find((item) => item.profile.role === 'insurer')!
    const limits = limitPrices(4, '510300')
    const market = createInitialMarket('510300', 4, limits, '2026-01-06T09:30:00+08:00')
    const result = executeOrders({
      orders: [{
        orderId: 'big', agentId: buyer.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy', qty: 100_000,
        type: 'market', tif: 'day', conviction: 1, decisionId: 'd',
      }],
      agents,
      market,
      limits,
      tickIndex: 0,
      tradingDay: '2026-01-06',
      depthShares: 10_000,
    })
    expect(result.fills).toHaveLength(1)
    expect(result.residuals[0]?.qty).toBeGreaterThan(0)
  })

  it('uses T+4 for the five-day realized return', () => {
    const bars = [0, 1, 2, 3, 4].map((index) => ({
      symbol: '510300', tradeDate: `2026-01-0${index + 1}`, time: '15:00', open: 4, high: 4, low: 4,
      close: 4 + index * 0.1, volume: 1, amount: 1, adjustFlag: '3' as const,
    }))
    expect(realizedFiveDayReturn(bars as never, 4)).toBeCloseTo(0.1, 8)
    expect(realizedFiveDayReturn(bars.slice(0, 4) as never, 4)).toBeUndefined()
  })
})
