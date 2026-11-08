import type { Bar, MarketTick, Price, Session, Shares, TickIndex, TradingDay, Instant } from '@aby/contracts'
import { clamp } from '@aby/contracts'
import { roundPrice, tickSizeFor } from './constraints.ts'
import { Rng } from './rng.ts'

export interface MarketLimits {
  limitUp: Price
  limitDown: Price
}

export interface AdvanceMarketInput {
  previous: MarketTick
  symbol: string
  tickIndex: TickIndex
  session: Session
  asOf: Instant
  fills: Array<{ qty: Shares; notional: number; agentId: string }>
  netImbalance: number
  baselineVol: number
  volatility?: number
  limits: MarketLimits
  rng: Rng
  depthShares: number
  closingAuction?: boolean
  clearingPrice?: Price
  priceAdjustment?: number
}

export function createInitialMarket(
  symbol: string,
  priorClose: Price,
  limits: MarketLimits,
  asOf: Instant,
  nav?: Price,
): MarketTick {
  // The indicative value opens on the fund's published NAV when the snapshot has
  // one; only without NAV does it fall back to the previous close.
  const iopv = nav ?? priorClose
  return {
    tickIndex: -1,
    session: 'pre_open',
    asOf,
    symbol,
    open: priorClose,
    high: priorClose,
    low: priorClose,
    last: priorClose,
    volume: 0,
    amount: 0,
    netImbalance: 0,
    spread: tickSizeFor(symbol) * 2,
    depthTop: 0,
    limitState: 'none',
    iopv,
    premium: iopv > 0 ? Math.round((priorClose / iopv - 1) * 1e6) / 1e6 : 0,
    participants: 0,
  }
}

export function advanceMarket(input: AdvanceMarketInput): MarketTick {
  const { previous, symbol, limits, rng } = input
  const vol = clamp(input.volatility ?? input.baselineVol, 0.0002, 0.04)
  const depth = Math.max(10_000, input.depthShares)
  const imbalanceRatio = clamp(input.netImbalance / depth, -1, 1)
  // Square-root market impact: large orders move price sublinearly but materially.
  const impact = Math.sign(imbalanceRatio) * 1.5 * vol * Math.sqrt(Math.abs(imbalanceRatio))
  const noise = input.closingAuction ? 0 : rng.normal() * vol * 0.4
  const raw = input.clearingPrice ?? previous.last * (1 + impact + noise + (input.priceAdjustment ?? 0))
  let last = roundPrice(clamp(raw, limits.limitDown, limits.limitUp), symbol)
  let limitState: 'none' | 'up' | 'down' = 'none'
  if (last >= limits.limitUp) {
    last = limits.limitUp
    limitState = 'up'
  } else if (last <= limits.limitDown) {
    last = limits.limitDown
    limitState = 'down'
  }
  const volume = input.fills.reduce((sum, fill) => sum + fill.qty, 0)
  const amount = input.fills.reduce((sum, fill) => sum + fill.notional, 0)
  const participants = new Set(input.fills.map((fill) => fill.agentId)).size
  // Basket NAV tracks the traded ETF with a small lag and basis noise; it is not
  // an independent random walk, otherwise the premium drifts for mechanical reasons.
  const marketReturn = previous.last > 0 ? last / previous.last - 1 : 0
  const iopv = previous.iopv
    ? roundPrice(previous.iopv * (1 + marketReturn * 0.92 + rng.normal() * 0.00025), symbol)
    : last
  return {
    tickIndex: input.tickIndex,
    session: input.session,
    asOf: input.asOf,
    symbol,
    open: previous.last,
    high: Math.max(previous.last, last),
    low: Math.min(previous.last, last),
    last,
    volume,
    amount,
    netImbalance: input.netImbalance,
    spread: tickSizeFor(symbol) * 2,
    depthTop: Math.round(depth),
    limitState,
    sealedVolume: limitState === 'up' && input.netImbalance > 0 ? input.netImbalance : 0,
    iopv,
    premium: Math.round(((last - iopv) / iopv) * 1e6) / 1e6,
    participants,
  }
}

export function estimateBaselineVol(bars: Bar[]): number {
  if (bars.length < 3) return 0.0012
  const returns: number[] = []
  for (let i = 1; i < bars.length; i++) returns.push(bars[i]!.close / bars[i - 1]!.close - 1)
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, returns.length - 1)
  return clamp(Math.sqrt(variance), 0.0003, 0.03)
}

export function estimateDepth(bars: Bar[]): number {
  if (bars.length === 0) return 500_000
  const averageVolume = bars.reduce((sum, bar) => sum + bar.volume, 0) / bars.length
  return Math.max(500_000, Math.round(averageVolume * 3))
}

/** Realized volatility of the most recent prices, used to blend baseline and current regimes. */
export function recentVolatility(prices: number[], window = 13): number {
  const values = prices.slice(-Math.max(3, window))
  if (values.length < 3) return 0.0012
  const returns: number[] = []
  for (let i = 1; i < values.length; i++) returns.push(values[i]! / values[i - 1]! - 1)
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, returns.length - 1)
  return clamp(Math.sqrt(variance), 0.0004, 0.03)
}

export function roundToTick(price: Price, symbol: string): Price {
  return roundPrice(price, symbol)
}

export function tradingDayOf(asOf: Instant): TradingDay {
  return asOf.slice(0, 10)
}
