import { describe, expect, it } from 'vitest'
import type { Agent, MarketTick, OrderIntent } from '@aby/contracts'
import { createRoster } from './agents.ts'
import { executeClosingAuction, runAuction } from './auction.ts'
import { SealQueue, evaluateSeal } from './sealQueue.ts'
import { limitPrices } from './constraints.ts'
import { timelineFor } from './time.ts'

function agent(id: string, cash: number, qty = 0): Agent {
  return {
    profile: {
      agentId: id,
      name: id,
      role: 'retail_value',
      cohort: 'retail',
      llmEligible: false,
      paramsVersion: 'test',
      traits: {
        riskAversion: 0.4,
        lossAversion: 2,
        overconfidence: 0.5,
        herding: 0.3,
        attention: 0.5,
        disposition: 0.5,
        patience: 0.5,
        trust: 0.5,
      },
      infoPolicy: {
        news: 3, social: 1, moneyflow: 1, fundamentals: 1, premium_basis: 0, orderflow: 1, private: 3,
      },
      initialCash: cash,
    },
    state: {
      agentId: id,
      states: { fear: 0.2, greed: 0.2, confidence: 0.5, stress: 0.1, regret: 0 },
      beliefs: { expectedReturn: 0, uncertainty: 0.01, perceivedTone: 0.5, perceivedCrowd: 0.5, perceivedInstitution: 0.5, anchorPrice: 4 },
      portfolio: { cash, lots: qty > 0 ? [{ symbol: '510300', qty, sellable: qty, costPrice: 4, acquiredDay: '2026-01-05' }] : [], realizedPnlDay: 0 },
      memory: { recentPnl: [], recentDecisions: [], summary: '', updatedAt: '2026-01-05T15:00:00+08:00' },
    },
  }
}

function order(id: string, agentId: string, side: 'buy' | 'sell', qty: number, limitPrice: number): OrderIntent {
  return {
    orderId: id,
    agentId,
    tickIndex: 47,
    symbol: '510300',
    side,
    qty,
    type: 'auction',
    limitPrice,
    tif: 'day',
    conviction: 0.5,
    decisionId: `dec-${id}`,
  }
}

const market: MarketTick = {
  tickIndex: 46,
  session: 'afternoon',
  asOf: '2026-01-06T14:55:00+08:00',
  symbol: '510300',
  open: 4,
  high: 4.2,
  low: 3.9,
  last: 4.1,
  volume: 0,
  amount: 0,
  netImbalance: 0,
  spread: 0.002,
  depthTop: 100000,
  limitState: 'none',
  iopv: 4.1,
  participants: 0,
}

describe('closing auction', () => {
  it('marks the 14:57-15:00 ticks when enabled', () => {
    const plain = timelineFor('2026-01-06', 5)
    expect(plain.at(-1)!.session).toBe('afternoon')
    const auction = timelineFor('2026-01-06', 5, { closingAuction: true })
    expect(auction.at(-1)!.session).toBe('close_auction')
    expect(auction.filter((tick) => tick.session === 'close_auction')).toHaveLength(1)
    const minute = timelineFor('2026-01-06', 1, { closingAuction: true })
    expect(minute.filter((tick) => tick.session === 'close_auction')).toHaveLength(3)
    expect(minute).toHaveLength(241)
  })

  it('selects the price with maximum executable volume', () => {
    const limits = limitPrices(4.1, '510300')
    const orders = [
      order('b1', 'A', 'buy', 1000, 4.12),
      order('b2', 'B', 'buy', 1000, 4.11),
      order('s1', 'C', 'sell', 1000, 4.1),
      order('s2', 'D', 'sell', 1000, 4.11),
    ]
    const auction = runAuction(orders, 4.1, limits, '510300')
    expect(auction.matchedQty).toBe(2000)
    expect(auction.price).toBe(4.11)
  })

  it('fills both sides at the clearing price with auction fees', () => {
    const limits = limitPrices(4.1, '510300')
    const agents = [agent('A', 10_000_000), agent('C', 10_000_000, 2000)]
    const result = executeClosingAuction({
      orders: [order('b1', 'A', 'buy', 1000, 4.2), order('s1', 'C', 'sell', 1000, 4.0)],
      agents,
      market,
      limits,
      tickIndex: 47,
      tradingDay: '2026-01-06',
    })
    expect(result.fills).toHaveLength(2)
    expect(result.clearingPrice).toBeGreaterThan(0)
    expect(result.fills.every((fill) => fill.liquidity === 'auction')).toBe(true)
    expect(agents[0]!.state.portfolio.lots[0]!.qty).toBe(1000)
    expect(agents[1]!.state.portfolio.lots[0]!.qty).toBe(1000)
  })

  it('reports partial remainders as unfilled for the next day queue', () => {
    const limits = limitPrices(4.1, '510300')
    const agents = [agent('A', 10_000_000), agent('C', 10_000_000, 1000)]
    const result = executeClosingAuction({
      orders: [order('b1', 'A', 'buy', 1000, 4.2), order('s1', 'C', 'sell', 600, 4.0)],
      agents,
      market,
      limits,
      tickIndex: 47,
      tradingDay: '2026-01-06',
    })
    expect(result.fills.reduce((sum, fill) => sum + fill.qty, 0)).toBe(1200)
    expect(result.unfilled.map((item) => [item.orderId, item.qty])).toEqual([['b1', 400]])
  })
})

describe('seal queue', () => {
  it('matches FIFO and keeps partial remainders', () => {
    const queue = new SealQueue()
    queue.enqueue(order('b1', 'A', 'buy', 1000, 4.5))
    queue.enqueue(order('b2', 'B', 'buy', 1000, 4.5))
    const matches = queue.match(1500)
    expect(matches.map((item) => item.qty)).toEqual([1000, 500])
    expect(queue.total).toBe(500)
    expect(queue.orders()[0]!.qty).toBe(500)
  })

  it('breaks the seal when queue thins or sell pressure spikes', () => {
    expect(evaluateSeal({ previousSealed: 1000, matchedVolume: 900, averageSealed: 5000, sellPressure: 0, capPerTick: 1000 }).broken).toBe(true)
    expect(evaluateSeal({ previousSealed: 10000, matchedVolume: 100, averageSealed: 5000, sellPressure: 5000, capPerTick: 1000 }).broken).toBe(true)
    expect(evaluateSeal({ previousSealed: 10000, matchedVolume: 100, averageSealed: 5000, sellPressure: 0, capPerTick: 1000 }).broken).toBe(false)
  })
})
