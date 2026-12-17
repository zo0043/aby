import type { Agent, Fill, MarketTick, OrderIntent, Rejection, TradingDay } from '@aby/contracts'
import { applyFill, cashOf, feeBreakdown, roundPrice, sellableOf, tickSizeFor, validateOrder } from './constraints.ts'
import type { MarketLimits } from './pricing.ts'
import { instrumentSpec } from './instrument.ts'

export interface AuctionCandidate {
  price: number
  volume: number
  buyVolume: number
  sellVolume: number
}

export interface AuctionAllocation {
  order: OrderIntent
  qty: number
}

export interface AuctionResult {
  price: number
  matchedQty: number
  allocations: AuctionAllocation[]
  unfilled: OrderIntent[]
  candidates: AuctionCandidate[]
}

export function clearingPrice(orders: OrderIntent[], referencePrice: number, limits: MarketLimits, tickSize: number): AuctionCandidate {
  const candidates = new Set<number>([roundPrice(referencePrice, tickSize === 0.001 ? '510300' : '600000')])
  for (const order of orders) {
    const price = order.limitPrice ?? referencePrice
    if (price >= limits.limitDown && price <= limits.limitUp) {
      candidates.add(roundPrice(price, tickSize === 0.001 ? '510300' : '600000'))
    }
  }
  const evaluated: AuctionCandidate[] = []
  for (const price of [...candidates].sort((a, b) => a - b)) {
    let buyVolume = 0
    let sellVolume = 0
    for (const order of orders) {
      const limit = order.limitPrice ?? referencePrice
      if (order.side === 'buy' && limit >= price) buyVolume += order.qty
      else if (order.side === 'sell' && limit <= price) sellVolume += order.qty
    }
    evaluated.push({ price, volume: Math.min(buyVolume, sellVolume), buyVolume, sellVolume })
  }
  let best = evaluated[0]!
  for (const candidate of evaluated) {
    if (candidate.volume > best.volume) best = candidate
    else if (candidate.volume === best.volume && Math.abs(candidate.price - referencePrice) < Math.abs(best.price - referencePrice)) best = candidate
  }
  return best
}

export function allocateAuctionOrders(orders: OrderIntent[], price: number, targetVolume: number): { allocations: AuctionAllocation[]; unfilled: OrderIntent[] } {
  const buys = orders
    .filter((order) => order.side === 'buy' && (order.limitPrice ?? price) >= price)
    .map((order, index) => ({ order, index }))
    .sort((a, b) => (b.order.limitPrice ?? price) - (a.order.limitPrice ?? price) || a.index - b.index)
  const sells = orders
    .filter((order) => order.side === 'sell' && (order.limitPrice ?? price) <= price)
    .map((order, index) => ({ order, index }))
    .sort((a, b) => (a.order.limitPrice ?? price) - (b.order.limitPrice ?? price) || a.index - b.index)
  const remainingByOrder = new Map(orders.map((order) => [order.orderId, order.qty]))
  const allocations: AuctionAllocation[] = []
  let remaining = targetVolume
  let buyIndex = 0
  let sellIndex = 0
  while (remaining > 0 && buyIndex < buys.length && sellIndex < sells.length) {
    const buy = buys[buyIndex]!
    const sell = sells[sellIndex]!
    const qty = Math.min(buy.order.qty, sell.order.qty, remaining)
    if (qty > 0) {
      allocations.push({ order: buy.order, qty })
      allocations.push({ order: sell.order, qty })
      remaining -= qty
      remainingByOrder.set(buy.order.orderId, (remainingByOrder.get(buy.order.orderId) ?? 0) - qty)
      remainingByOrder.set(sell.order.orderId, (remainingByOrder.get(sell.order.orderId) ?? 0) - qty)
    }
    buy.order = { ...buy.order, qty: buy.order.qty - qty }
    sell.order = { ...sell.order, qty: sell.order.qty - qty }
    if (buy.order.qty <= 0) buyIndex++
    if (sell.order.qty <= 0) sellIndex++
  }
  const unfilled = orders
    .filter((order) => (remainingByOrder.get(order.orderId) ?? 0) > 0)
    .map((order) => ({ ...order, qty: remainingByOrder.get(order.orderId)! }))
  return { allocations, unfilled }
}

export function runAuction(orders: OrderIntent[], referencePrice: number, limits: MarketLimits, symbol: string): AuctionResult {
  const candidate = clearingPrice(orders, referencePrice, limits, tickSizeFor(symbol))
  const { allocations, unfilled } = allocateAuctionOrders(orders, candidate.price, candidate.volume)
  return { price: candidate.price, matchedQty: candidate.volume, allocations, unfilled, candidates: [candidate] }
}

export interface ClosingAuctionInput {
  orders: OrderIntent[]
  agents: Agent[]
  market: MarketTick
  limits: MarketLimits
  tickIndex: number
  tradingDay: TradingDay
  /**
   * T2.3: reference price the book clears around. Defaults to the previous
   * price (historical behaviour). The OPENING call auction passes the
   * prior close marked by the estimated overnight gap, which is the only way an
   * overnight gap can be expressed: the auction still discovers one clearing
   * price from the book, it just starts from an information-updated level
   * instead of the previous close. E-03 invariants unchanged — a single
   * clearing price, and unfilled residual still carries to the next tick.
   */
  referencePrice?: number
}

export interface ClosingAuctionOutput {
  fills: Fill[]
  rejections: Rejection[]
  netImbalance: number
  buyVolume: number
  sellVolume: number
  participants: number
  clearingPrice: number
  unfilled: OrderIntent[]
}

export function executeClosingAuction(input: ClosingAuctionInput): ClosingAuctionOutput {
  const byId = new Map(input.agents.map((agent) => [agent.profile.agentId, agent]))
  const eligible: OrderIntent[] = []
  const rejections: Rejection[] = []
  for (const order of input.orders) {
    const agent = byId.get(order.agentId)
    if (!agent) {
      rejections.push({ orderId: order.orderId, code: 'invalid_order', detail: 'Agent 不存在' })
      continue
    }
    const rejection = validateOrder(order, agent, { ...input.market, limitState: 'none' }, cashOf(agent), sellableOf(agent), input.limits)
    if (rejection) rejections.push(rejection)
    else eligible.push(order)
  }
  const reference = input.referencePrice !== undefined && Number.isFinite(input.referencePrice) ? input.referencePrice : input.market.last
  const auction = runAuction(eligible, reference, input.limits, input.market.symbol)
  const fills: Fill[] = []
  let buyVolume = 0
  let sellVolume = 0
  const touched = new Set<string>()
  const consumed = new Map<string, number>()
  for (const allocation of auction.allocations) {
    const agent = byId.get(allocation.order.agentId)
    if (!agent) continue
    const key = allocation.order.orderId
    const already = consumed.get(key) ?? 0
    let qty = allocation.qty
    if (allocation.order.side === 'buy') qty = Math.floor(qty / 100) * 100
    if (qty <= 0) continue
    if (allocation.order.side === 'sell') qty = Math.min(qty, sellableOf(agent))
    if (qty <= 0) continue
    const notional = Math.round(auction.price * qty * instrumentSpec(allocation.order.symbol).multiplier)
    if (allocation.order.side === 'buy' && notional + feeBreakdown('buy', notional, allocation.order.symbol).total > cashOf(agent)) {
      rejections.push({ orderId: key, code: 'insufficient_cash', detail: '竞价成交时现金不足' })
      continue
    }
    const fill: Fill = {
      fillId: `auction-${key}-${fills.length}`,
      orderId: key,
      agentId: allocation.order.agentId,
      tickIndex: input.tickIndex,
      symbol: allocation.order.symbol,
      side: allocation.order.side,
      qty,
      price: auction.price,
      notional,
      fees: feeBreakdown(allocation.order.side, notional, allocation.order.symbol),
      liquidity: 'auction',
      remainingQty: Math.max(0, allocation.order.qty - already - qty),
    }
    applyFill(agent, fill, input.tradingDay)
    consumed.set(key, already + qty)
    fills.push(fill)
    touched.add(allocation.order.agentId)
    if (allocation.order.side === 'buy') buyVolume += qty
    else sellVolume += qty
  }
  return {
    fills,
    rejections,
    netImbalance: buyVolume - sellVolume,
    buyVolume,
    sellVolume,
    participants: touched.size,
    clearingPrice: auction.price,
    unfilled: auction.unfilled,
  }
}
