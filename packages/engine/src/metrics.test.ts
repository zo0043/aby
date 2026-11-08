import { describe, expect, it } from 'vitest'
import type { Fill, ProcessMetrics } from '@aby/contracts'
import { computeProcessMetrics, explainProcessDistortion } from './metrics.ts'

function sell(realizedPnl: number): Fill {
  return {
    fillId: `f-${realizedPnl}`,
    orderId: `o-${realizedPnl}`,
    agentId: 'a1',
    tickIndex: 1,
    symbol: '510300',
    side: 'sell',
    qty: 100,
    price: 4,
    notional: 40_000,
    fees: { commission: 0, stampTax: 0, transferFee: 0, total: 0 },
    liquidity: 'taker',
    remainingQty: 0,
    realizedPnl,
  }
}

describe('process metrics', () => {
  it('measures disposition from realized sell outcomes', () => {
    const metrics = computeProcessMetrics([], [], [sell(100), sell(-100), sell(0)], 10_000)
    expect(metrics.dispositionEffect).toBeCloseTo(2 / 3, 6)
  })

  it('returns zero disposition when nothing was sold', () => {
    expect(computeProcessMetrics([], [], [], 10_000).dispositionEffect).toBe(0)
  })
})

function metrics(over: Partial<ProcessMetrics>): ProcessMetrics {
  return {
    turnoverRate: 1.27, volatility: 0.001, limitUpCount: 0, volumeVolatilityCorr: 0.28,
    orderFlowAutocorr: -0.14, dispositionEffect: 0.3, herdingIndex: 0.38, sentimentDispersion: 0.01,
    ...over,
  }
}

describe('explainProcessDistortion', () => {
  it('reports the limit-up cap as the reason when no usable baseline exists', () => {
    expect(explainProcessDistortion(metrics({ limitUpCount: 10 }), 0)).toBeUndefined()
    const over = explainProcessDistortion(metrics({ limitUpCount: 11 }), 0)
    expect(over?.reason).toBe('limitUpCount')
    expect(over?.limitUpCount).toBe(11)
    expect(over?.volatilityRatio).toBeUndefined()
  })

  it('reports the ratio it actually judged, with the baseline it used', () => {
    const low = explainProcessDistortion(metrics({ volatility: 0.0004 }), 0.001)
    expect(low).toMatchObject({ reason: 'volatilityRatio', volatilityRatio: 0.4, baselineVolatility: 0.001 })
    expect(explainProcessDistortion(metrics({ volatility: 0.0021 }), 0.001)?.reason).toBe('volatilityRatio')
    expect(explainProcessDistortion(metrics({ volatility: 0.0012 }), 0.001)).toBeUndefined()
  })

  it('honours the snapshot thresholds instead of a hardcoded band', () => {
    const thresholds = { limitUpCountMax: 4, volatilityRatioMin: 0.9, volatilityRatioMax: 1.1 }
    expect(explainProcessDistortion(metrics({ limitUpCount: 5 }), 0.001, thresholds)?.thresholds).toEqual(thresholds)
    expect(explainProcessDistortion(metrics({ volatility: 0.0012 }), 0.001, thresholds)?.reason).toBe('volatilityRatio')
  })
})
