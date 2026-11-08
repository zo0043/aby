import { describe, expect, it } from 'vitest'
import type { Agent, Fill, Scenario } from '@aby/contracts'
import { applyFill, cashOf, feeBreakdown, sellableOf, validateOrder } from './constraints.ts'
import { createMarketSnapshot, makeFixtureBundle } from '../../data/src/index.ts'
import { runEnsemble, runScenario } from './engine.ts'
import { forkRun } from './engine.ts'
import { createRoster } from './agents.ts'
import { limitPrices } from './constraints.ts'

const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
const snapshot = createMarketSnapshot(bundle)
const scenario: Scenario = {
  scenarioId: 'adversarial-test',
  tradingDay: '2026-01-06',
  snapshotId: bundle.manifest.snapshotId,
  seed: 42,
  tickMinutes: 5,
  agentTemplateId: 'roster-30',
  interventions: [],
  options: { socialGraph: false, contagion: true, sentimentTemperature: 0, closingAuction: true, arbT0: false, maxAgents: 30 },
}

describe('conservation and accounting', () => {
  it('maintains exact cash + costBasis + fees invariant across buy-sell cycle', () => {
    // Use fixed agent with known initial state
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    agent.state.portfolio.lots = []
    const initialCash = cashOf(agent)
    expect(Number.isInteger(initialCash)).toBe(true)

    // Track invariant: cash + costBasis + feesPaid = constant (for buys)
    // For sells: cash + costBasis + feesPaid - grossRealizedPnl = constant
    let expectedCash = initialCash
    let totalFeesPaid = 0

    // Buy 1000 shares at 4.0
    const buyNotional = 4.0 * 1000 * 100 // 4000_00 cents
    const buyFees = feeBreakdown('buy', buyNotional, '510300')
    expect(Number.isInteger(buyFees.total)).toBe(true)
    expect(buyFees.total).toBe(buyFees.commission + buyFees.stampTax + buyFees.transferFee)

    const buyFill: Fill = {
      fillId: 'f1', orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy',
      qty: 1000, price: 4.0, notional: buyNotional, fees: buyFees, liquidity: 'taker', remainingQty: 0,
    }
    applyFill(agent, buyFill, '2026-01-06')

    // After buy: cash should decrease by (notional + fees)
    expectedCash = expectedCash - buyNotional - buyFees.total
    totalFeesPaid += buyFees.total
    expect(cashOf(agent)).toBe(expectedCash)

    // Cost basis includes the 5 yuan buy commission: 4.0 + 500c / (1000 * 100) = 4.005
    expect(agent.state.portfolio.lots).toHaveLength(1)
    expect(agent.state.portfolio.lots[0]!.qty).toBe(1000)
    expect(agent.state.portfolio.lots[0]!.costPrice).toBe(4.005)

    // Move to next day so shares become sellable (T+1)
    agent.state.portfolio.lots[0]!.sellable = agent.state.portfolio.lots[0]!.qty

    // Sell 1000 shares at 4.1
    const sellNotional = 4.1 * 1000 * 100 // 4100_00 cents
    const sellFees = feeBreakdown('sell', sellNotional, '510300')
    expect(Number.isInteger(sellFees.total)).toBe(true)

    const sellFill: Fill = {
      fillId: 'f2', orderId: 'o2', agentId: agent.profile.agentId, tickIndex: 1, symbol: '510300', side: 'sell',
      qty: 1000, price: 4.1, notional: sellNotional, fees: sellFees, liquidity: 'taker', remainingQty: 0,
    }
    applyFill(agent, sellFill, '2026-01-06')

    // After sell: cash should increase by (notional - fees)
    expectedCash = expectedCash + sellNotional - sellFees.total
    totalFeesPaid += sellFees.total
    expect(cashOf(agent)).toBe(expectedCash)

    // Verify realized PnL calculation
    // grossRealizedPnl = (sellPrice - costPrice) * qty * 100 = (4.1 - 4.005) * 1000 * 100 = 9500 cents
    // Use integer arithmetic to avoid floating point precision issues
    const grossRealizedPnl = Math.round((4.1 - 4.005) * 1000 * 100)
    expect(grossRealizedPnl).toBe(95_00)

    // netRealizedPnl = grossRealizedPnl - sellFees
    const netRealizedPnl = grossRealizedPnl - sellFees.total
    expect(agent.state.portfolio.realizedPnlDay).toBe(netRealizedPnl)

    // Verify fill.realizedPnl matches
    expect(sellFill.realizedPnl).toBe(netRealizedPnl)

    // Final invariant check: all fees are integer cents
    expect(Number.isInteger(totalFeesPaid)).toBe(true)
    expect(totalFeesPaid).toBe(buyFees.total + sellFees.total)

    // Portfolio should be empty after selling all
    expect(agent.state.portfolio.lots).toHaveLength(0)
  })

  it('enforces integer cents arithmetic for all fees', () => {
    // Test various notional values
    const notionals = [100_00, 500_00, 1000_00, 10000_00, 100000_00, 1000000_00]
    for (const notional of notionals) {
      const fees = feeBreakdown('buy', notional, '510300')
      expect(Number.isInteger(fees.commission)).toBe(true)
      expect(Number.isInteger(fees.stampTax)).toBe(true)
      expect(Number.isInteger(fees.transferFee)).toBe(true)
      expect(Number.isInteger(fees.total)).toBe(true)
      expect(fees.total).toBe(fees.commission + fees.stampTax + fees.transferFee)
    }
  })

  it('applies minimum commission of 5 yuan (500 cents)', () => {
    const smallNotional = 100_00 // 100 yuan
    const fees = feeBreakdown('buy', smallNotional, '510300')
    expect(fees.commission).toBe(500) // Minimum 5 yuan
  })

  it('documents commission rate discrepancy with ODD.md', () => {
    // ODD.md section 4.2 states: 佣金万 3（最低 5 元）= 0.03% = 0.0003
    // But constraints.ts implements: Math.round(notionalCents * 0.00025) = 0.025% = 万2.5
    // This test documents the actual implementation rate
    const notional = 100000_00 // 100k yuan = 10M cents
    const fees = feeBreakdown('buy', notional, '600000') // non-ETF to avoid minimum
    
    // Actual rate in code is 0.00025 (万2.5)
    const expectedCommission = Math.round(notional * 0.00025)
    expect(fees.commission).toBe(expectedCommission)
    
    // If ODD.md rate (万3) were used:
    const oddDocumentedCommission = Math.round(notional * 0.0003)
    // Note: fees.commission !== oddDocumentedCommission - this is a documentation discrepancy
    expect(oddDocumentedCommission).toBe(3000) // 30 yuan at 万3
    expect(fees.commission).toBe(2500) // 25 yuan at 万2.5 (actual)
  })

  it('charges stamp tax only on sell side for non-ETF', () => {
    const notional = 100000_00 // 100k yuan
    const buyFees = feeBreakdown('buy', notional, '600000') // Non-ETF stock
    const sellFees = feeBreakdown('sell', notional, '600000')
    expect(buyFees.stampTax).toBe(0)
    expect(sellFees.stampTax).toBeGreaterThan(0)
  })

  it('exempts ETF from stamp tax and transfer fee', () => {
    // A-share ETF (510300) is exempt from both stamp tax and transfer fee
    // per docs/design/engine-design.md lines 230, 400
    const notional = 100000_00
    const etfBuyFees = feeBreakdown('buy', notional, '510300')
    const etfSellFees = feeBreakdown('sell', notional, '510300')
    const stockSellFees = feeBreakdown('sell', notional, '600000')
    const stockBuyFees = feeBreakdown('buy', notional, '600000')

    // ETF exempt from stamp tax
    expect(etfBuyFees.stampTax).toBe(0)
    expect(etfSellFees.stampTax).toBe(0)

    // ETF exempt from transfer fee
    expect(etfBuyFees.transferFee).toBe(0)
    expect(etfSellFees.transferFee).toBe(0)

    // Stock pays stamp tax on sell only
    expect(stockBuyFees.stampTax).toBe(0)
    expect(stockSellFees.stampTax).toBeGreaterThan(0)

    // Stock pays transfer fee (both buy and sell)
    expect(stockBuyFees.transferFee).toBeGreaterThan(0)
    expect(stockSellFees.transferFee).toBeGreaterThan(0)
  })

  it('maintains conservation through buy-sell cycle', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    agent.state.portfolio.lots = []
    const initialCash = cashOf(agent)
    
    // Buy 1000 shares at 4.0
    const buyFill: Fill = {
      fillId: 'f1', orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy',
      qty: 1000, price: 4.0, notional: 4000_00, fees: feeBreakdown('buy', 4000_00, '510300'), liquidity: 'taker', remainingQty: 0,
    }
    applyFill(agent, buyFill, '2026-01-06')
    
    // Move to next day so shares become sellable
    agent.state.portfolio.lots[0]!.sellable = agent.state.portfolio.lots[0]!.qty
    
    // Sell 1000 shares at 4.1
    const sellFill: Fill = {
      fillId: 'f2', orderId: 'o2', agentId: agent.profile.agentId, tickIndex: 1, symbol: '510300', side: 'sell',
      qty: 1000, price: 4.1, notional: 4100_00, fees: feeBreakdown('sell', 4100_00, '510300'), liquidity: 'taker', remainingQty: 0,
    }
    applyFill(agent, sellFill, '2026-01-06')
    
    const finalCash = cashOf(agent)
    const expectedCash = initialCash - 4000_00 - buyFill.fees.total + 4100_00 - sellFill.fees.total
    expect(finalCash).toBe(expectedCash)
  })
})

describe('determinism adversarial', () => {
  it('produces different hashes for different seeds', async () => {
    const scenario1: Scenario = { ...scenario, seed: 42 }
    const scenario2: Scenario = { ...scenario, seed: 123 }
    const result1 = await runScenario({ scenario: scenario1, snapshot, sealedBars: bundle.sealedBars })
    const result2 = await runScenario({ scenario: scenario2, snapshot, sealedBars: bundle.sealedBars })
    expect(result1.eventLogHash).not.toBe(result2.eventLogHash)
    expect(result1.stateHash).not.toBe(result2.stateHash)
  })

  it('produces same hash regardless of execution order', async () => {
    // Run twice in parallel
    const [result1, result2] = await Promise.all([
      runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars }),
      runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars }),
    ])
    expect(result1.eventLogHash).toBe(result2.eventLogHash)
    expect(result1.stateHash).toBe(result2.stateHash)
  })

  it('maintains determinism with 3-seed ensemble', async () => {
    const result1 = await runEnsemble({ scenario, snapshot, sealedBars: bundle.sealedBars, seedCount: 3 })
    const result2 = await runEnsemble({ scenario, snapshot, sealedBars: bundle.sealedBars, seedCount: 3 })
    expect(result1.forecast.daily.pUp).toBe(result2.forecast.daily.pUp)
    expect(result1.forecast.daily.pDown).toBe(result2.forecast.daily.pDown)
    expect(result1.forecast.daily.pFlat).toBe(result2.forecast.daily.pFlat)
  })
})

describe('market rules adversarial', () => {
  it('rejects T+0 sell (same day buy cannot be sold)', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    agent.state.portfolio.lots = []
    
    const buyFill: Fill = {
      fillId: 'f1', orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy',
      qty: 1000, price: 4.0, notional: 4000_00, fees: feeBreakdown('buy', 4000_00, '510300'), liquidity: 'taker', remainingQty: 0,
    }
    applyFill(agent, buyFill, '2026-01-06')
    
    // Same day: sellable should be 0
    expect(sellableOf(agent)).toBe(0)
    
    // Try to sell - should be rejected
    const limits = limitPrices(4, '510300')
    const market = {
      tickIndex: 1, session: 'morning' as const, asOf: '2026-01-06T09:40:00+08:00', symbol: '510300',
      open: 4, high: 4, low: 4, last: 4, volume: 0, amount: 0, netImbalance: 0, spread: 0.002, depthTop: 1000,
      limitState: 'none' as const, iopv: 4, premium: 0, participants: 0,
    }
    const sellIntent = {
      orderId: 'o2', agentId: agent.profile.agentId, tickIndex: 1, symbol: '510300', side: 'sell' as const, qty: 1000,
      type: 'market' as const, tif: 'day' as const, conviction: 1, decisionId: 'd2',
    }
    const rejection = validateOrder(sellIntent, agent, market, cashOf(agent), sellableOf(agent), limits)
    expect(rejection?.code).toBe('insufficient_position')
  })

  it('rejects non-lot-size buy orders', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    const limits = limitPrices(4, '510300')
    const market = {
      tickIndex: 0, session: 'morning' as const, asOf: '2026-01-06T09:30:00+08:00', symbol: '510300',
      open: 4, high: 4, low: 4, last: 4, volume: 0, amount: 0, netImbalance: 0, spread: 0.002, depthTop: 1000,
      limitState: 'none' as const, iopv: 4, premium: 0, participants: 0,
    }
    
    // Try to buy 150 shares (not a multiple of 100)
    const invalidOrder = {
      orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy' as const, qty: 150,
      type: 'market' as const, tif: 'day' as const, conviction: 1, decisionId: 'd1',
    }
    const rejection = validateOrder(invalidOrder, agent, market, cashOf(agent), sellableOf(agent), limits)
    expect(rejection?.code).toBe('lot_size')
  })

  it('rejects buy at limit up price', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    const limits = limitPrices(4, '510300')
    const market = {
      tickIndex: 0, session: 'morning' as const, asOf: '2026-01-06T09:30:00+08:00', symbol: '510300',
      open: 4, high: 4, low: 4, last: 4, volume: 0, amount: 0, netImbalance: 0, spread: 0.002, depthTop: 1000,
      limitState: 'up' as const, iopv: 4, premium: 0, participants: 0,
    }
    
    const buyOrder = {
      orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy' as const, qty: 100,
      type: 'limit' as const, limitPrice: limits.limitUp, tif: 'day' as const, conviction: 1, decisionId: 'd1',
    }
    const rejection = validateOrder(buyOrder, agent, market, cashOf(agent), sellableOf(agent), limits)
    expect(rejection?.code).toBe('price_limit')
  })

  it('rejects sell at limit down price', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    agent.state.portfolio.lots = [{ symbol: '510300', qty: 1000, sellable: 1000, costPrice: 4, acquiredDay: '2026-01-05' }]
    const limits = limitPrices(4, '510300')
    const market = {
      tickIndex: 0, session: 'morning' as const, asOf: '2026-01-06T09:30:00+08:00', symbol: '510300',
      open: 4, high: 4, low: 4, last: 4, volume: 0, amount: 0, netImbalance: 0, spread: 0.002, depthTop: 1000,
      limitState: 'down' as const, iopv: 4, premium: 0, participants: 0,
    }
    
    const sellOrder = {
      orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'sell' as const, qty: 100,
      type: 'limit' as const, limitPrice: limits.limitDown, tif: 'day' as const, conviction: 1, decisionId: 'd1',
    }
    const rejection = validateOrder(sellOrder, agent, market, cashOf(agent), sellableOf(agent), limits)
    expect(rejection?.code).toBe('price_limit')
  })
})

describe('branch isolation adversarial', () => {
  it('fork does not modify baseline event log hash', async () => {
    const baseline = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const baselineHash = baseline.eventLogHash
    const checkpoint = baseline.checkpoints.find(item => item.tickIndex === 24)!
    
    const branch = await forkRun(
      { scenario, snapshot, sealedBars: bundle.sealedBars },
      checkpoint,
      { interventionId: 'int-1', at: 24, kind: 'news', audience: 'all', payload: { headline: '测试利空', tone: 0.1, salience: 1 } },
      'B1',
      'B1 · 13:05 · 测试利空'
    )
    
    // Baseline should be unchanged
    expect(baseline.eventLogHash).toBe(baselineHash)
    // Branch should have different hash
    expect(branch.eventLogHash).not.toBe(baselineHash)
    // Branch should not be scored
    expect(branch.score?.scored).toBe(false)
  })

  it('multiple forks from same checkpoint produce independent results', async () => {
    const baseline = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    const checkpoint = baseline.checkpoints.find(item => item.tickIndex === 12)!
    
    const branch1 = await forkRun(
      { scenario, snapshot, sealedBars: bundle.sealedBars },
      checkpoint,
      { interventionId: 'int-1', at: 12, kind: 'news', audience: 'all', payload: { headline: '利多消息A', tone: 0.8, salience: 1 } },
      'B1',
      'B1 · 10:05 · 利多A'
    )
    
    const branch2 = await forkRun(
      { scenario, snapshot, sealedBars: bundle.sealedBars },
      checkpoint,
      { interventionId: 'int-2', at: 12, kind: 'news', audience: 'all', payload: { headline: '利空消息B', tone: 0.2, salience: 1 } },
      'B2',
      'B2 · 10:05 · 利空B'
    )
    
    // Branches should be independent
    expect(branch1.eventLogHash).not.toBe(branch2.eventLogHash)
    expect(branch1.branch.branchId).not.toBe(branch2.branch.branchId)
  })
})

describe('boundary conditions adversarial', () => {
  it('handles zero cash gracefully', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    agent.state.portfolio.cash = 0
    agent.state.portfolio.lots = []
    
    const limits = limitPrices(4, '510300')
    const market = {
      tickIndex: 0, session: 'morning' as const, asOf: '2026-01-06T09:30:00+08:00', symbol: '510300',
      open: 4, high: 4, low: 4, last: 4, volume: 0, amount: 0, netImbalance: 0, spread: 0.002, depthTop: 1000,
      limitState: 'none' as const, iopv: 4, premium: 0, participants: 0,
    }
    
    const buyOrder = {
      orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy' as const, qty: 100,
      type: 'market' as const, tif: 'day' as const, conviction: 1, decisionId: 'd1',
    }
    const rejection = validateOrder(buyOrder, agent, market, cashOf(agent), sellableOf(agent), limits)
    expect(rejection?.code).toBe('insufficient_cash')
  })

  it('rejects zero quantity orders', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    const limits = limitPrices(4, '510300')
    const market = {
      tickIndex: 0, session: 'morning' as const, asOf: '2026-01-06T09:30:00+08:00', symbol: '510300',
      open: 4, high: 4, low: 4, last: 4, volume: 0, amount: 0, netImbalance: 0, spread: 0.002, depthTop: 1000,
      limitState: 'none' as const, iopv: 4, premium: 0, participants: 0,
    }
    
    const zeroOrder = {
      orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy' as const, qty: 0,
      type: 'market' as const, tif: 'day' as const, conviction: 1, decisionId: 'd1',
    }
    const rejection = validateOrder(zeroOrder, agent, market, cashOf(agent), sellableOf(agent), limits)
    expect(rejection?.code).toBe('invalid_order')
  })

  it('rejects negative quantity orders', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    const limits = limitPrices(4, '510300')
    const market = {
      tickIndex: 0, session: 'morning' as const, asOf: '2026-01-06T09:30:00+08:00', symbol: '510300',
      open: 4, high: 4, low: 4, last: 4, volume: 0, amount: 0, netImbalance: 0, spread: 0.002, depthTop: 1000,
      limitState: 'none' as const, iopv: 4, premium: 0, participants: 0,
    }
    
    const negativeOrder = {
      orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy' as const, qty: -100,
      type: 'market' as const, tif: 'day' as const, conviction: 1, decisionId: 'd1',
    }
    const rejection = validateOrder(negativeOrder, agent, market, cashOf(agent), sellableOf(agent), limits)
    expect(rejection?.code).toBe('invalid_order')
  })

  it('rejects NaN price orders', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    const limits = limitPrices(4, '510300')
    const market = {
      tickIndex: 0, session: 'morning' as const, asOf: '2026-01-06T09:30:00+08:00', symbol: '510300',
      open: 4, high: 4, low: 4, last: 4, volume: 0, amount: 0, netImbalance: 0, spread: 0.002, depthTop: 1000,
      limitState: 'none' as const, iopv: 4, premium: 0, participants: 0,
    }
    
    const nanOrder = {
      orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy' as const, qty: 100,
      type: 'limit' as const, limitPrice: NaN, tif: 'day' as const, conviction: 1, decisionId: 'd1',
    }
    const rejection = validateOrder(nanOrder, agent, market, cashOf(agent), sellableOf(agent), limits)
    expect(rejection?.code).toBe('invalid_order')
  })

  it('rejects Infinity price orders', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    const limits = limitPrices(4, '510300')
    const market = {
      tickIndex: 0, session: 'morning' as const, asOf: '2026-01-06T09:30:00+08:00', symbol: '510300',
      open: 4, high: 4, low: 4, last: 4, volume: 0, amount: 0, netImbalance: 0, spread: 0.002, depthTop: 1000,
      limitState: 'none' as const, iopv: 4, premium: 0, participants: 0,
    }
    
    const infOrder = {
      orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy' as const, qty: 100,
      type: 'limit' as const, limitPrice: Infinity, tif: 'day' as const, conviction: 1, decisionId: 'd1',
    }
    const rejection = validateOrder(infOrder, agent, market, cashOf(agent), sellableOf(agent), limits)
    expect(rejection?.code).toBe('invalid_order')
  })

  it('handles exact cash match for order', () => {
    const roster = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 7, agentCount: 1 })
    const agent = roster[0]!
    agent.state.portfolio.lots = []
    
    // Calculate exact cash needed for 100 shares at 4.0 including fees
    const notional = 4.0 * 100 * 100 // 40000 cents
    const fees = feeBreakdown('buy', notional, '510300')
    const exactCashNeeded = notional + fees.total
    
    agent.state.portfolio.cash = exactCashNeeded
    
    const limits = limitPrices(4, '510300')
    const market = {
      tickIndex: 0, session: 'morning' as const, asOf: '2026-01-06T09:30:00+08:00', symbol: '510300',
      open: 4, high: 4, low: 4, last: 4, volume: 0, amount: 0, netImbalance: 0, spread: 0.002, depthTop: 1000,
      limitState: 'none' as const, iopv: 4, premium: 0, participants: 0,
    }
    
    const buyOrder = {
      orderId: 'o1', agentId: agent.profile.agentId, tickIndex: 0, symbol: '510300', side: 'buy' as const, qty: 100,
      type: 'limit' as const, limitPrice: 4.0, tif: 'day' as const, conviction: 1, decisionId: 'd1',
    }
    const rejection = validateOrder(buyOrder, agent, market, cashOf(agent), sellableOf(agent), limits)
    expect(rejection).toBeNull() // Should pass
  })
})

describe('psychology state bounds', () => {
  it('keeps all psychology states in [0,1] after extreme scenarios', async () => {
    // Run with extreme sentiment temperature
    const extremeScenario: Scenario = {
      ...scenario,
      options: { ...scenario.options, sentimentTemperature: 1.0 },
    }
    const result = await runScenario({ scenario: extremeScenario, snapshot, sealedBars: bundle.sealedBars })
    
    for (const agent of result.agents) {
      for (const [key, value] of Object.entries(agent.state.states)) {
        expect(value, `${agent.profile.agentId} ${key}=${value}`).toBeGreaterThanOrEqual(0)
        expect(value, `${agent.profile.agentId} ${key}=${value}`).toBeLessThanOrEqual(1)
      }
    }
  })

  it('keeps beliefs finite after extended run', async () => {
    const result = await runScenario({ scenario, snapshot, sealedBars: bundle.sealedBars })
    
    for (const agent of result.agents) {
      expect(Number.isFinite(agent.state.beliefs.expectedReturn)).toBe(true)
      expect(Number.isFinite(agent.state.beliefs.uncertainty)).toBe(true)
      expect(Number.isFinite(agent.state.beliefs.perceivedTone)).toBe(true)
      expect(Number.isFinite(agent.state.beliefs.perceivedCrowd)).toBe(true)
      expect(Number.isFinite(agent.state.beliefs.perceivedInstitution)).toBe(true)
      expect(Number.isFinite(agent.state.beliefs.anchorPrice)).toBe(true)
    }
  })
})
