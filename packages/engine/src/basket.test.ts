import { describe, expect, it } from 'vitest'
import type { PcfSnapshot } from '@aby/contracts'
import { computeIndex, computeNav, planArbitrage, premiumOf } from './basket.ts'

const pcf: PcfSnapshot = {
  asOf: '2026-01-05T15:00:00+08:00',
  etfSymbol: '510300',
  indexCode: '000300',
  nav: 9,
  creationUnit: 1000,
  constituents: [
    { symbol: '600000', weight: 0.5, shares: 1000, cashComponent: 0 },
    { symbol: '600519', weight: 0.5, shares: 1000, cashComponent: 0 },
  ],
  sourceMark: 'real',
  lagDays: 0,
  fallback: false,
}

describe('basket, index and arbitrage', () => {
  it('computes NAV from constituent shares and cash', () => {
    const nav = computeNav(pcf, { '600000': 4, '600519': 5 })
    expect(nav.nav).toBeCloseTo(9, 3)
    expect(nav.marketValueCents).toBe(900_000)
  })

  it('computes a normalized index level', () => {
    const level = computeIndex({ '600000': 0.5, '600519': 0.5 }, { '600000': 4.5, '600519': 5.5 }, {
      prices: { '600000': 4, '600519': 5 },
      level: 4000,
    })
    expect(level).toBeCloseTo(4444.444444, 4)
  })

  it('flags premium and plans a discount buy within capital', () => {
    expect(premiumOf(9.2, 9)).toBeCloseTo(0.022222, 6)
    const buy = planArbitrage({ etfPrice: 8.8, nav: 9, cashCents: 1_000_000, creationUnit: 1000, maxUnits: 500 })
    expect(buy.side).toBe('buy_etf')
    expect(buy.units).toBe(500)
    expect(buy.partial).toBe(false)
    const constrained = planArbitrage({ etfPrice: 8.8, nav: 9, cashCents: 1_000_000, creationUnit: 1000, maxUnits: 2000 })
    expect(constrained.units).toBe(1111)
    expect(constrained.partial).toBe(true)
    expect(constrained.constrainedBy).toBe('capital')
  })

  it('requires ETF holdings for a premium sale and respects T+0 flag', () => {
    const noHoldings = planArbitrage({ etfPrice: 9.2, nav: 9, cashCents: 10_000_000, creationUnit: 1000, maxUnits: 1000 })
    expect(noHoldings.units).toBe(0)
    expect(noHoldings.side).toBe('sell_etf')
    const t1 = planArbitrage({ etfPrice: 9.2, nav: 9, cashCents: 10_000_000, creationUnit: 1000, maxUnits: 1000, t0: false })
    expect(t1.constrainedBy).toBe('t0')
    const sell = planArbitrage({ etfPrice: 9.2, nav: 9, cashCents: 0, creationUnit: 1000, maxUnits: 1000, etfHoldings: 800 })
    expect(sell.units).toBe(800)
    expect(sell.side).toBe('sell_etf')
  })
})
