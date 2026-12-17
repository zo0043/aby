import type {
  Agent,
  Fill,
  MarketTick,
  OrderIntent,
  Rejection,
  Shares,
  TradingDay,
} from '@aby/contracts'
import { cashOf, feeBreakdown, roundPrice, sellableOf, shortCapacityFor, tickSizeFor, validateOrder, applyFill } from './constraints.ts'
import { instrumentSpec } from './instrument.ts'
import type { MarketLimits } from './pricing.ts'

export interface MatchingInput {
  orders: OrderIntent[]
  agents: Agent[]
  market: MarketTick
  limits: MarketLimits
  tickIndex: number
  tradingDay: TradingDay
  depthShares: number
  isClosingAuction?: boolean
}

export interface MatchingResult {
  fills: Fill[]
  rejections: Rejection[]
  netImbalance: number
  buyVolume: Shares
  sellVolume: Shares
  participants: number
  residuals: OrderIntent[]
}

export function executeOrders(input: MatchingInput): MatchingResult {
  const byId = new Map(input.agents.map((agent) => [agent.profile.agentId, agent]))
  const fills: Fill[] = []
  const rejections: Rejection[] = []
  const residuals: OrderIntent[] = []
  let buyVolume = 0
  let sellVolume = 0
  const touched = new Set<string>()
  const maxFill = Math.max(100, Math.floor(input.depthShares / 8 / 100) * 100)
  let depthRemaining = Math.max(input.depthShares, 100)

  for (const order of input.orders) {
    const agent = byId.get(order.agentId)
    if (!agent) {
      rejections.push({ orderId: order.orderId, code: 'invalid_order', detail: 'Agent 不存在' })
      continue
    }
    // DS-8 S2: futures may sell beyond the long position up to a bounded short
    // capacity; every other instrument keeps the plain sellable cap.
    const sellCap = sellableOf(agent) + shortCapacityFor(agent, order.symbol, input.market.last)
    const rejection = validateOrder(order, agent, input.market, cashOf(agent), sellCap, input.limits)
    if (rejection) {
      rejections.push(rejection)
      continue
    }
    const marketPrice = input.market.last
    if (order.type === 'limit' && order.limitPrice !== undefined) {
      if (order.side === 'buy' && order.limitPrice < marketPrice) {
        rejections.push({ orderId: order.orderId, code: 'no_liquidity', detail: '限价低于对手价，未成交' })
        continue
      }
      if (order.side === 'sell' && order.limitPrice > marketPrice) {
        rejections.push({ orderId: order.orderId, code: 'no_liquidity', detail: '限价高于对手价，未成交' })
        continue
      }
    }
    const tick = tickSizeFor(order.symbol)
    const rawPrice = order.type === 'limit' && order.limitPrice !== undefined ? order.limitPrice : marketPrice
    const execPrice = roundPrice(
      Math.min(input.limits.limitUp, Math.max(input.limits.limitDown,
        rawPrice + (order.side === 'buy' ? tick : -tick) * 0.5)),
      order.symbol,
    )
    const available = Math.max(0, Math.min(order.qty, maxFill, depthRemaining))
    const qty = order.side === 'buy' ? Math.floor(available / 100) * 100 : available
    if (qty <= 0) {
      rejections.push({ orderId: order.orderId, code: 'no_liquidity', detail: '盘口深度不足' })
      continue
    }
    const notional = Math.round(execPrice * qty * instrumentSpec(order.symbol).multiplier)
    const remainingQty = Math.max(0, order.qty - qty)
    const fill: Fill = {
      fillId: `fill-${order.orderId}-${fills.length}`,
      orderId: order.orderId,
      agentId: order.agentId,
      tickIndex: input.tickIndex,
      symbol: order.symbol,
      side: order.side,
      qty,
      price: execPrice,
      notional,
      fees: feeBreakdown(order.side, notional, order.symbol),
      liquidity: input.isClosingAuction ? 'auction' : 'taker',
      remainingQty,
    }
    applyFill(agent, fill, input.tradingDay)
    if (remainingQty > 0) residuals.push({ ...order, qty: remainingQty })
    fills.push(fill)
    touched.add(order.agentId)
    depthRemaining -= qty
    if (order.side === 'buy') buyVolume += qty
    else sellVolume += qty
  }

  return {
    fills,
    rejections,
    netImbalance: buyVolume - sellVolume,
    buyVolume,
    sellVolume,
    participants: touched.size,
    residuals,
  }
}

export interface MultiBookMatchingInput {
  orders: OrderIntent[]
  agents: Agent[]
  /** One independent order book per symbol. */
  markets: MarketTick[]
  limitsBySymbol: Record<string, MarketLimits>
  depthBySymbol: Record<string, number>
  tickIndex: number
  tradingDay: TradingDay
  isClosingAuction?: boolean
}

/**
 * DS-8 S2: route orders to independent symbol books. Depth, limits and residuals
 * are isolated per instrument; only the aggregate result is merged.
 */
export function executeMultiBookOrders(input: MultiBookMatchingInput): MatchingResult {
  const marketBySymbol = new Map(input.markets.map((market) => [market.symbol, market]))
  const grouped = new Map<string, OrderIntent[]>()
  for (const order of input.orders) {
    const list = grouped.get(order.symbol) ?? []
    list.push(order)
    grouped.set(order.symbol, list)
  }
  const fills: Fill[] = []
  const rejections: Rejection[] = []
  const residuals: OrderIntent[] = []
  const touched = new Set<string>()
  let buyVolume = 0
  let sellVolume = 0
  for (const [symbol, orders] of grouped) {
    const market = marketBySymbol.get(symbol)
    const limits = input.limitsBySymbol[symbol]
    const depth = input.depthBySymbol[symbol]
    if (!market || !limits || depth === undefined) {
      rejections.push(...orders.map((order) => ({ orderId: order.orderId, code: 'invalid_order' as const, detail: `no book for ${symbol}` })))
      continue
    }
    const result = executeOrders({
      orders,
      agents: input.agents,
      market,
      limits,
      tickIndex: input.tickIndex,
      tradingDay: input.tradingDay,
      depthShares: depth,
      isClosingAuction: input.isClosingAuction,
    })
    fills.push(...result.fills)
    rejections.push(...result.rejections)
    residuals.push(...result.residuals)
    buyVolume += result.buyVolume
    sellVolume += result.sellVolume
    for (const fill of result.fills) touched.add(fill.agentId)
  }
  return {
    fills,
    rejections,
    netImbalance: buyVolume - sellVolume,
    buyVolume,
    sellVolume,
    participants: touched.size,
    residuals,
  }
}
