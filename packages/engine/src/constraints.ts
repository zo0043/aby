import type { Agent, Fill, MarketTick, Money, OrderIntent, Price, Rejection, Shares, TradingDay } from '@aby/contracts'
import { clamp } from '@aby/contracts'

export function isEtfSymbol(symbol: string): boolean {
  return symbol === '510300' || symbol.startsWith('51') || symbol.startsWith('15')
}

export function tickSizeFor(symbol: string): number {
  return isEtfSymbol(symbol) ? 0.001 : 0.01
}

export function roundPrice(price: Price, symbol: string): Price {
  const tick = tickSizeFor(symbol)
  return Math.max(tick, Math.round(price / tick) * tick)
}

export function limitPrices(priorClose: Price, symbol: string): { limitUp: Price; limitDown: Price } {
  const isEtf = isEtfSymbol(symbol)
  const pct = isEtf ? 0.1 : 0.1
  return {
    limitUp: roundPrice(priorClose * (1 + pct), symbol),
    limitDown: roundPrice(priorClose * (1 - pct), symbol),
  }
}

export function commissionCents(notionalCents: number): number {
  return Math.max(500, Math.round(notionalCents * 0.00025))
}

export function feeBreakdown(side: 'buy' | 'sell', notionalCents: number, symbol: string): Fill['fees'] {
  const commission = commissionCents(notionalCents)
  const stampTax = side === 'sell' && !isEtfSymbol(symbol) ? Math.round(notionalCents * 0.0005) : 0
  // ETF (510300 etc.) is exempt from transfer fee per A-share market rules
  const transferFee = isEtfSymbol(symbol) ? 0 : Math.round(notionalCents * 0.00001)
  return { commission, stampTax, transferFee, total: commission + stampTax + transferFee }
}

export function validateOrder(
  order: OrderIntent,
  agent: Agent,
  market: MarketTick,
  cashCents: number,
  sellableShares: number,
  limits: { limitUp: Price; limitDown: Price },
): Rejection | null {
  if (!Number.isInteger(order.qty) || order.qty <= 0) return reject(order, 'invalid_order', '数量必须为正整数')
  if (order.side === 'buy' && order.qty % 100 !== 0) return reject(order, 'lot_size', '买入必须是 100 股整数倍')
  if (order.side === 'sell' && order.qty > sellableShares) return reject(order, 'insufficient_position', `可卖 ${sellableShares} 股，委托 ${order.qty} 股`)
  const price = order.limitPrice ?? market.last
  if (!Number.isFinite(price) || price <= 0) return reject(order, 'invalid_order', '价格无效')
  if (order.side === 'buy' && price > limits.limitUp) {
    return reject(order, 'price_limit', '买入价高于涨停价')
  }
  if (order.side === 'sell' && price < limits.limitDown) {
    return reject(order, 'price_limit', '卖出价低于跌停价')
  }
  if (order.side === 'buy') {
    if (market.limitState === 'up') return reject(order, 'price_limit', '涨停无法买入')
    const notional = Math.round(price * order.qty * 100)
    const fees = feeBreakdown('buy', notional, order.symbol).total
    if (notional + fees > cashCents) return reject(order, 'insufficient_cash', `现金不足：需要 ${notional + fees} 分`)
  } else {
    if (market.limitState === 'down') return reject(order, 'price_limit', '跌停无法卖出')
  }
  return null
}

function reject(order: OrderIntent, code: Rejection['code'], detail: string): Rejection {
  return { orderId: order.orderId, code, detail }
}

export function applyFill(agent: Agent, fill: Fill, tradingDay: TradingDay): void {
  const portfolio = agent.state.portfolio
  if (fill.side === 'buy') {
    const notionalCents = Math.round(fill.price * fill.qty * 100)
    portfolio.cash -= notionalCents + fill.fees.total
    portfolio.feesPaidDay = (portfolio.feesPaidDay ?? 0) + fill.fees.total
    const feesPerShare = fill.fees.total / 100 / fill.qty
    const lot = portfolio.lots.find((item) => item.symbol === fill.symbol)
    if (lot) {
      const totalQty = lot.qty + fill.qty
      lot.costPrice = Math.round(((lot.costPrice * lot.qty + fill.price * fill.qty + fill.fees.total / 100) / totalQty) * 1000) / 1000
      lot.qty = totalQty
      lot.peakPrice = Math.max(lot.peakPrice ?? fill.price, fill.price)
    } else {
      portfolio.lots.push({
        symbol: fill.symbol,
        qty: fill.qty,
        sellable: 0,
        costPrice: Math.round((fill.price + feesPerShare) * 1000) / 1000,
        acquiredDay: tradingDay,
        peakPrice: fill.price,
      })
    }
  } else {
    const notionalCents = Math.round(fill.price * fill.qty * 100)
    portfolio.cash += notionalCents - fill.fees.total
    portfolio.feesPaidDay = (portfolio.feesPaidDay ?? 0) + fill.fees.total
    let remaining = fill.qty
    let realizedPnl = 0
    for (const lot of portfolio.lots) {
      if (remaining <= 0) break
      const take = Math.min(lot.sellable, remaining)
      if (take <= 0) continue
      realizedPnl += Math.round((fill.price - lot.costPrice) * take * 100) - Math.round((fill.fees.total * take) / fill.qty)
      lot.qty -= take
      lot.sellable -= take
      remaining -= take
    }
    portfolio.realizedPnlDay += realizedPnl
    fill.realizedPnl = realizedPnl
    portfolio.lots = portfolio.lots.filter((lot) => lot.qty > 0)
  }
  agent.state.memory.recentPnl.push(fill.side === 'buy' ? 0 : Math.round((fill.price - (agent.state.beliefs.anchorPrice || fill.price)) * fill.qty * 100))
  if (agent.state.memory.recentPnl.length > 10) agent.state.memory.recentPnl.shift()
}

export function portfolioMarketValue(agent: Agent, price: Price): Money {
  return agent.state.portfolio.lots.reduce((sum, lot) => sum + Math.round(lot.qty * price * 100), 0)
}

/** Cash + market value - margin debt. This is the only equity definition used by behavior. */
export function portfolioEquity(agent: Agent, price: Price): Money {
  return agent.state.portfolio.cash + portfolioMarketValue(agent, price) - (agent.state.portfolio.marginDebt ?? 0)
}

export function markToMarket(agent: Agent, price: Price): { marketValue: number; equity: number; pnlRatio: number; drawdown: number; peakEquity: number } {
  const portfolio = agent.state.portfolio
  for (const lot of portfolio.lots) {
    lot.peakPrice = Math.max(lot.peakPrice ?? price, price)
  }
  const marketValue = portfolioMarketValue(agent, price)
  const equity = portfolio.cash + marketValue - (portfolio.marginDebt ?? 0)
  const peak = Math.max(portfolio.equityPeak ?? equity, equity)
  portfolio.equityPeak = peak
  const pnlRatio = (equity - agent.profile.initialCash) / Math.max(1, agent.profile.initialCash)
  const drawdown = peak > 0 ? clamp((peak - equity) / peak, 0, 1) : 0
  return { marketValue, equity, pnlRatio, drawdown, peakEquity: peak }
}

/** Maintenance collateral ratio per exchange rule: (cash + market value) / margin debt. */
export function marginRatio(agent: Agent, price: Price): number | undefined {
  const debt = agent.state.portfolio.marginDebt ?? 0
  if (debt <= 0) return undefined
  return (agent.state.portfolio.cash + portfolioMarketValue(agent, price)) / debt
}

/** Daily margin interest in cents; unpaid interest is capitalized into debt. */
export function accrueMarginInterest(agent: Agent, bpsPerDay = 1.5): Money {
  const portfolio = agent.state.portfolio
  const debt = portfolio.marginDebt ?? 0
  if (debt <= 0) return 0
  const interest = Math.max(1, Math.round(debt * bpsPerDay / 10_000))
  if (portfolio.cash >= interest) portfolio.cash -= interest
  else {
    portfolio.marginDebt = debt + interest
    portfolio.cash = 0
  }
  return interest
}

export function rollToNextDay(agent: Agent): void {
  for (const lot of agent.state.portfolio.lots) lot.sellable = lot.qty
  agent.state.portfolio.realizedPnlDay = 0
  agent.state.portfolio.feesPaidDay = 0
}

export function cashOf(agent: Agent): number {
  return agent.state.portfolio.cash
}

export function sellableOf(agent: Agent): Shares {
  return agent.state.portfolio.lots.reduce((sum, lot) => sum + lot.sellable, 0)
}
