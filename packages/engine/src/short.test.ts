import { describe, expect, it } from 'vitest'
import type { Agent, MarketTick, OrderIntent } from '@aby/contracts'
import { createRoster } from './agents.ts'
import { applyFill, limitPrices, portfolioEquity, sellableOf, shortCapacityFor, shortQtyOf } from './constraints.ts'
import { instrumentSpec } from './instrument.ts'
import { executeOrders } from './matching.ts'

function agentWithCash(cash: number): Agent {
  const agent = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 42, agentCount: 30 })[0]!
  agent.state.portfolio.cash = cash
  agent.state.portfolio.lots = []
  return agent
}

const futuresMarket: MarketTick = { symbol: 'IF', last: 4000, limitState: 'none' } as MarketTick
const futuresLimits = limitPrices(4000, 'IF')

function sellOrder(agentId: string, qty: number): OrderIntent {
  return { orderId: 'o1', agentId, symbol: 'IF', side: 'sell', qty, type: 'market', tif: 'day', conviction: 0.6, decisionId: 'd', tickIndex: 0 }
}

describe('short positions (DS-8 S2)', () => {
  it('only grants short capacity to futures', () => {
    const agent = agentWithCash(1_000_000_000_000)
    expect(shortCapacityFor(agent, 'IF', 4000)).toBeGreaterThan(0)
    expect(shortCapacityFor(agent, '510300', 4)).toBe(0)
  })

  it('opens a short and marks equity net of it', () => {
    const agent = agentWithCash(1_000_000_000_000)
    const cashBefore = agent.state.portfolio.cash
    const qty = 10
    // The fill prints at market ± half a tick, so compare against the actual fill.
    const notional = Math.round(futuresMarket.last * qty * instrumentSpec('IF').multiplier)
    const result = executeOrders({
      orders: [sellOrder(agent.profile.agentId, qty)],
      agents: [agent],
      market: futuresMarket,
      limits: futuresLimits,
      tickIndex: 0,
      tradingDay: '2026-01-06',
      depthShares: 1_000,
    })
    expect(result.fills).toHaveLength(1)
    expect(shortQtyOf(agent, 'IF')).toBe(qty)
    // Sale proceeds land in cash; the short is a liability inside market value.
    expect(agent.state.portfolio.cash).toBeGreaterThan(cashBefore)
    const equity = portfolioEquity(agent, futuresMarket.last, { IF: futuresMarket.last })
    expect(equity).toBeLessThan(cashBefore)
    // Proceeds minus the short liability nets to roughly the entry spread.
    const fill = result.fills[0]!
    const expected = cashBefore + fill.notional - Math.round(fill.price * qty * instrumentSpec('IF').multiplier) - fill.fees.total
    expect(Math.abs(equity - expected)).toBeLessThanOrEqual(1)
  })

  it('caps a short at the capacity instead of allowing unbounded leverage', () => {
    const agent = agentWithCash(1_000_000_000)
    const capacity = shortCapacityFor(agent, 'IF', 4000)
    const result = executeOrders({
      orders: [sellOrder(agent.profile.agentId, capacity + 1000)],
      agents: [agent],
      market: futuresMarket,
      limits: futuresLimits,
      tickIndex: 0,
      tradingDay: '2026-01-06',
      depthShares: 1_000_000,
    })
    // Either rejected outright or trimmed: never beyond capacity.
    const opened = shortQtyOf(agent, 'IF')
    expect(opened).toBeLessThanOrEqual(capacity)
    expect(result.fills.length + result.rejections.length).toBeGreaterThan(0)
  })

  it('covers the short before opening a long, realizing short PnL', () => {
    const agent = agentWithCash(1_000_000_000_000)
    const spec = instrumentSpec('IF')
    const qty = 10
    const entry = 4000
    agent.state.portfolio.lots = [{
      symbol: 'IF', qty: 0, sellable: 0, shortQty: qty,
      costPrice: entry, acquiredDay: '2026-01-05', peakPrice: entry,
    }]
    const exit = 3900
    const fill = {
      fillId: 'f1', orderId: 'b1', agentId: agent.profile.agentId, tickIndex: 1, symbol: 'IF',
      side: 'buy' as const, qty, price: exit, notional: Math.round(exit * qty * spec.multiplier),
      fees: { commission: 0, stampTax: 0, transferFee: 0, total: 0 },
      liquidity: 'taker' as const, remainingQty: 0,
      realizedPnl: undefined as number | undefined,
    }
    applyFill(agent, fill, '2026-01-06')
    expect(shortQtyOf(agent, 'IF')).toBe(0)
    expect(sellableOf(agent)).toBe(0)
    // Short profit is realized on the way down.
    expect(fill.realizedPnl).toBeCloseTo((entry - exit) * qty * spec.multiplier, -2)
    expect(agent.state.portfolio.realizedPnlDay).toBeGreaterThan(0)
  })
})
