import { describe, expect, it } from 'vitest'
import { planArbitrage } from './basket.ts'

const base = {
  etfPrice: 4,
  nav: 4,
  cashCents: 1_000_000_000,
  creationUnit: 1,
  maxUnits: 100_000,
  threshold: 0.0015,
  t0: true,
  etfHoldings: 100_000,
}

describe('basis-driven arbitrage (DS-8 S2)', () => {
  it('keeps premium as the trigger when no basis is supplied', () => {
    const flat = planArbitrage(base)
    expect(flat.trigger).toBe('premium')
    expect(flat.side).toBe('none')
    const rich = planArbitrage({ ...base, etfPrice: 4.02 })
    expect(rich.trigger).toBe('premium')
    expect(rich.side).toBe('sell_etf')
    const cheap = planArbitrage({ ...base, etfPrice: 3.98 })
    expect(cheap.side).toBe('buy_etf')
  })

  it('buys the ETF leg when futures are rich and sells it when futures are cheap', () => {
    const rich = planArbitrage({ ...base, basis: 0.004 })
    expect(rich.trigger).toBe('basis')
    expect(rich.side).toBe('buy_etf')
    expect(rich.units).toBeGreaterThan(0)
    const cheap = planArbitrage({ ...base, basis: -0.004 })
    expect(cheap.side).toBe('sell_etf')
    expect(cheap.units).toBeGreaterThan(0)
  })

  it('stays inside the basis threshold band', () => {
    const inside = planArbitrage({ ...base, basis: 0.001 })
    expect(inside.side).toBe('none')
    expect(inside.constrainedBy).toBe('threshold')
    expect(inside.trigger).toBe('basis')
  })

  it('respects T+0 limits on the sell leg', () => {
    const blocked = planArbitrage({ ...base, basis: -0.004, t0: false })
    expect(blocked.side).toBe('sell_etf')
    expect(blocked.units).toBe(0)
    expect(blocked.constrainedBy).toBe('t0')
  })
})
