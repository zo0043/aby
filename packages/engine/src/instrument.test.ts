import { describe, expect, it } from 'vitest'
import { instrumentSpec, isEtfSymbol, tickSizeFor } from './instrument.ts'
import { feeBreakdown, limitPrices } from './constraints.ts'

describe('instrument metadata (DS-8 S2)', () => {
  it('uses ETF, futures and stock contract units', () => {
    expect(instrumentSpec('510300')).toMatchObject({ kind: 'etf', multiplier: 100, tickSize: 0.001 })
    expect(instrumentSpec('IF')).toMatchObject({ kind: 'futures', multiplier: 30_000, tickSize: 0.2 })
    expect(instrumentSpec('600000')).toMatchObject({ kind: 'stock', multiplier: 100, tickSize: 0.01 })
    expect(isEtfSymbol('510050')).toBe(true)
    expect(tickSizeFor('IF')).toBe(0.2)
  })

  it('prices limits and fees with the instrument contract', () => {
    expect(limitPrices(4000, 'IF')).toEqual({ limitUp: 4400, limitDown: 3600 })
    const futuresFees = feeBreakdown('sell', 1_000_000, 'IF')
    expect(futuresFees.stampTax).toBe(0)
    expect(futuresFees.transferFee).toBe(0)
    const stockFees = feeBreakdown('sell', 1_000_000, '600000')
    expect(stockFees.stampTax).toBeGreaterThan(0)
  })
})
