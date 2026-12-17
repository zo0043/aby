import { describe, expect, it } from 'vitest'
import type { MarketTick, OrderIntent } from '@aby/contracts'
import { createRoster } from './agents.ts'
import { executeMultiBookOrders } from './matching.ts'

function market(symbol: string, last: number): MarketTick {
  return { symbol, last, limitState: 'none' } as MarketTick
}

function order(agentId: string, symbol: string, qty: number): OrderIntent {
  return { orderId: `${agentId}-${symbol}`, agentId, symbol, side: 'buy', qty, type: 'market', tif: 'day', conviction: 0.5, decisionId: 'd', tickIndex: 0 }
}

describe('multi-book matching (DS-8 S2)', () => {
  it('isolates depth and limits per symbol while merging participants', () => {
    const agents = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 42, agentCount: 30 })
    const a = agents[0]!
    const b = agents[1]!
    a.state.portfolio.cash = 90_000_000_000_000
    b.state.portfolio.cash = 90_000_000_000_000
    const result = executeMultiBookOrders({
      orders: [order(a.profile.agentId, '510300', 100_000), order(b.profile.agentId, 'IF', 100_000)],
      agents,
      markets: [market('510300', 4), market('IF', 4000)],
      limitsBySymbol: {
        '510300': { limitUp: 4.4, limitDown: 3.6 },
        IF: { limitUp: 4400, limitDown: 3600 },
      },
      depthBySymbol: { '510300': 800_000, IF: 80_000 },
      tickIndex: 0,
      tradingDay: '2026-01-06',
    })
    const etf = result.fills.find((fill) => fill.symbol === '510300')!
    const futures = result.fills.find((fill) => fill.symbol === 'IF')!
    expect(etf.qty).toBe(100_000)
    expect(futures.qty).toBe(10_000)
    expect(result.participants).toBe(2)
    expect(result.rejections).toEqual([])
  })

  it('rejects orders for unknown books without touching other books', () => {
    const agents = createRoster({ priorClose: 4, baselineDay: '2026-01-05', seed: 42, agentCount: 30 })
    const agent = agents[0]!
    const result = executeMultiBookOrders({
      orders: [order(agent.profile.agentId, 'UNKNOWN', 1000)],
      agents,
      markets: [market('510300', 4)],
      limitsBySymbol: { '510300': { limitUp: 4.4, limitDown: 3.6 } },
      depthBySymbol: { '510300': 1_000_000 },
      tickIndex: 0,
      tradingDay: '2026-01-06',
    })
    expect(result.fills).toEqual([])
    expect(result.rejections[0]).toMatchObject({ code: 'invalid_order' })
  })
})
