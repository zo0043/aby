import type { PcfSnapshot, Price } from '@aby/contracts'
import { clamp } from '@aby/contracts'

export interface BasketPrices {
  [symbol: string]: Price
}

export interface BasketNav {
  nav: number
  marketValueCents: number
  cashCents: number
  creationUnit: number
}

export interface ArbitragePlan {
  side: 'buy_etf' | 'sell_etf' | 'none'
  premium: number
  /** DS-8 S2: what actually gated this plan (premium is mechanical when no basket). */
  trigger: 'premium' | 'basis'
  units: number
  requestedUnits: number
  notionalCents: number
  partial: boolean
  constrainedBy: 'none' | 'capital' | 'units' | 'threshold' | 't0'
}

export function computeNav(pcf: PcfSnapshot, prices: BasketPrices): BasketNav {
  let marketValueCents = 0
  let cashCents = 0
  for (const constituent of pcf.constituents) {
    const price = prices[constituent.symbol]
    // A proxy weight list carries no share counts, so it cannot price a basket unit.
    if (price === undefined || constituent.shares === null) continue
    marketValueCents += Math.round(price * constituent.shares * 100)
    cashCents += constituent.cashComponent ?? 0
  }
  const total = marketValueCents + cashCents
  return {
    nav: pcf.creationUnit > 0 ? Math.round((total / pcf.creationUnit) * 1e6) / 1e6 / 100 : 0,
    marketValueCents,
    cashCents,
    creationUnit: pcf.creationUnit,
  }
}

export function computeIndex(
  weights: Record<string, number>,
  prices: BasketPrices,
  base?: { prices: BasketPrices; level: number },
): number {
  let weighted = 0
  let baseWeighted = 0
  for (const [symbol, weight] of Object.entries(weights)) {
    const price = prices[symbol]
    if (price === undefined) continue
    weighted += weight * price
    if (base) {
      const basePrice = base.prices[symbol]
      if (basePrice !== undefined) baseWeighted += weight * basePrice
    }
  }
  if (base && baseWeighted > 0) return Math.round((base.level * weighted / baseWeighted) * 1e6) / 1e6
  return Math.round(weighted * 1000 * 1e6) / 1e6
}

export function premiumOf(etfPrice: Price, nav: number): number {
  if (nav <= 0) return 0
  return Math.round((etfPrice / nav - 1) * 1e6) / 1e6
}

export function planArbitrage(input: {
  etfPrice: Price
  nav: number
  cashCents: number
  creationUnit: number
  maxUnits: number
  threshold?: number
  t0?: boolean
  etfHoldings?: number
  /**
   * DS-8 S2: synthetic futures basis (futures/spot - 1). When supplied it drives
   * the trigger, because the ETF premium is mechanically ~0 inside this sandbox.
   * Rich futures (basis > threshold) means the ETF leg is the cheap one: buy ETF.
   */
  basis?: number
}): ArbitragePlan {
  const threshold = input.threshold ?? 0.003
  const premium = premiumOf(input.etfPrice, input.nav)
  const trigger: 'premium' | 'basis' = input.basis === undefined ? 'premium' : 'basis'
  const signal = input.basis ?? premium
  if (Math.abs(signal) <= threshold) {
    return { side: 'none', premium, trigger, units: 0, requestedUnits: 0, notionalCents: 0, partial: false, constrainedBy: 'threshold' }
  }
  // basis > 0 (futures rich) => ETF leg is cheap => buy ETF; premium < 0 => buy ETF.
  const side = trigger === 'basis'
    ? (signal > 0 ? 'buy_etf' : 'sell_etf')
    : (signal < 0 ? 'buy_etf' : 'sell_etf')
  if (side === 'sell_etf' && input.t0 === false) {
    return { side, premium, trigger, units: 0, requestedUnits: 0, notionalCents: 0, partial: false, constrainedBy: 't0' }
  }
  const requestedUnits = Math.max(0, Math.floor(input.maxUnits))
  const costPerUnitCents = Math.max(1, Math.round(input.nav * 100))
  const capitalUnits = Math.floor(input.cashCents / costPerUnitCents)
  const holdingUnits = Math.max(0, Math.floor(input.etfHoldings ?? 0))
  const units = side === 'buy_etf'
    ? Math.max(0, Math.min(requestedUnits, capitalUnits))
    : Math.max(0, Math.min(requestedUnits, holdingUnits))
  const partial = units < requestedUnits && units > 0
  const capitalBound = side === 'buy_etf' && capitalUnits < requestedUnits
  const constrainedBy = units === 0
    ? (side === 'buy_etf' && capitalUnits <= 0 ? 'capital' : 'units')
    : partial
      ? (capitalBound ? 'capital' : 'units')
      : 'none'
  return {
    side,
    premium,
    trigger,
    units,
    requestedUnits,
    notionalCents: side === 'buy_etf' ? units * costPerUnitCents : units * Math.round(input.etfPrice * 100),
    partial,
    constrainedBy,
  }
}

export function applyArbOrderSide(plan: ArbitragePlan): 'buy' | 'sell' | null {
  if (plan.units <= 0) return null
  return clamp(plan.side === 'buy_etf' ? 1 : plan.side === 'sell_etf' ? -1 : 0, -1, 1) > 0 ? 'buy' : 'sell'
}
