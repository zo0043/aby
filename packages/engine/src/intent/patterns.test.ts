import { describe, expect, it } from 'vitest'
import type { Bar, FundFlow } from '@aby/contracts'
import {
  detectAccumulation,
  detectArbBasis,
  detectDistribution,
  detectHotMoneyPump,
  detectNationalTeamSupport,
  detectPatterns,
  detectRetailPanic,
  type PatternInput,
} from './patterns.ts'

let barSeq = 0

function bar(close: number, opts: Partial<Bar> = {}): Bar {
  barSeq += 1
  const i = barSeq
  return {
    barId: `bar-${i}`,
    symbol: '600519.SH',
    tradeDate: '2026-01-06',
    index: i,
    session: 'morning',
    start: `2026-01-06T09:35:00+08:00`,
    end: `2026-01-06T09:40:00+08:00`,
    open: opts.open ?? close,
    high: opts.high ?? close,
    low: opts.low ?? close,
    close,
    volume: opts.volume ?? 100_000,
    amount: (opts.volume ?? 100_000) * close,
    vwap: close,
    limitUp: close * 1.1,
    limitDown: close * 0.9,
    isAuction: false,
    sourceMark: 'fixture' as Bar['sourceMark'],
    availableAt: '2026-01-06T09:40:00+08:00',
    ...opts,
  }
}

function fundflow(fields: Partial<FundFlow>): FundFlow {
  return {
    asOf: '2026-01-06T15:00:00+08:00',
    mainNetInflow: null,
    superLarge: null,
    large: null,
    medium: null,
    small: null,
    northboundNet: null,
    marginBalance: null,
    dragonTigerNet: null,
    sourceMark: 'fixture' as FundFlow['sourceMark'],
    ...fields,
  }
}

function baseline(): Bar[] {
  return Array.from({ length: 48 }, () => bar(100))
}

function input(overrides: Partial<PatternInput> = {}): PatternInput {
  return {
    fundflow: undefined,
    bars5m: baseline(),
    outcomeBars5m: [],
    marginBalanceChange: null,
    dailyReturn: null,
    ...overrides,
  }
}

describe('detectDistribution', () => {
  it('detects large-outflow + small-inflow + grinding-down day', () => {
    const m = detectDistribution(
      input({
        fundflow: fundflow({ superLarge: -657_108_224, small: 247_945_392 }),
        dailyReturn: -0.021,
      }),
    )
    expect(m).not.toBeNull()
    expect(m!.name).toBe('distribution')
    expect(m!.strength).toBeGreaterThan(0)
    expect(m!.strength).toBeLessThanOrEqual(1)
    expect(m!.evidence.some((e) => e.field === 'superLarge' && e.value === -657_108_224)).toBe(true)
  })

  it('does not fire on inflow day', () => {
    const m = detectDistribution(
      input({ fundflow: fundflow({ superLarge: 500_000_000, small: -100_000_000 }), dailyReturn: -0.02 }),
    )
    expect(m).toBeNull()
  })

  it('does not treat null small as inflow', () => {
    const m = detectDistribution(
      input({ fundflow: fundflow({ superLarge: -657_108_224 }), dailyReturn: -0.02 }),
    )
    expect(m).toBeNull()
  })
})

describe('detectAccumulation', () => {
  it('detects inflow on a flat day', () => {
    const m = detectAccumulation(
      input({ fundflow: fundflow({ superLarge: 348_579_888 }), dailyReturn: 0.001 }),
    )
    expect(m).not.toBeNull()
    expect(m!.grade).toBe('hypothesis')
    expect(m!.strength).toBeGreaterThan(0)
  })

  it('does not fire when price moved beyond the flat band', () => {
    const m = detectAccumulation(
      input({ fundflow: fundflow({ superLarge: 348_579_888 }), dailyReturn: 0.03 }),
    )
    expect(m).toBeNull()
  })
})

describe('detectNationalTeamSupport', () => {
  it('detects inflow + late lift on a down day', () => {
    const outcome = [
      ...Array.from({ length: 36 }, (_, i) => bar(100 - i * 0.2)),
      ...Array.from({ length: 6 }, () => bar(92)),
      ...Array.from({ length: 6 }, (_, i) => bar(93 + i * 0.2)),
    ]
    const m = detectNationalTeamSupport(
      input({
        fundflow: fundflow({ superLarge: 548_579_888 }),
        outcomeBars5m: outcome,
        dailyReturn: -0.006,
      }),
    )
    expect(m).not.toBeNull()
    const lift = m!.evidence.find((e) => e.field === 'lateLift')
    expect(lift).toBeDefined()
    expect(lift!.value).toBeGreaterThan(0)
  })

  it('does not fire without late lift (continued decline)', () => {
    const outcome = Array.from({ length: 48 }, (_, i) => bar(100 - i * 0.2))
    const m = detectNationalTeamSupport(
      input({
        fundflow: fundflow({ superLarge: 548_579_888 }),
        outcomeBars5m: outcome,
        dailyReturn: -0.006,
      }),
    )
    expect(m).toBeNull()
  })
})

describe('detectRetailPanic', () => {
  it('detects small-outflow + margin plunge + heavy volume down day', () => {
    const outcome = Array.from({ length: 48 }, (_, i) =>
      bar(100 - i * 0.3, { volume: 200_000 }),
    )
    const m = detectRetailPanic(
      input({
        fundflow: fundflow({ small: -314_219_846 }),
        outcomeBars5m: outcome,
        marginBalanceChange: -1_200_000_000,
        dailyReturn: -0.031,
      }),
    )
    expect(m).not.toBeNull()
    expect(m!.grade).toBe('inferable')
    expect(m!.evidence.some((e) => e.field === 'volumeRatio' && e.value === 2)).toBe(true)
  })

  it('does not fire when margin balance is stable', () => {
    const outcome = Array.from({ length: 48 }, (_, i) =>
      bar(100 - i * 0.3, { volume: 200_000 }),
    )
    const m = detectRetailPanic(
      input({
        fundflow: fundflow({ small: -314_219_846 }),
        outcomeBars5m: outcome,
        marginBalanceChange: -100_000_000,
        dailyReturn: -0.031,
      }),
    )
    expect(m).toBeNull()
  })
})

describe('detectHotMoneyPump', () => {
  it('detects medium inflow + spike-and-fade', () => {
    const outcome = [
      bar(100, { open: 100, high: 104, low: 99, close: 100 }),
      ...Array.from({ length: 46 }, () => bar(100, { open: 100, high: 100.5, low: 99.5, close: 100 })),
      bar(100, { open: 100, high: 100.5, low: 91, close: 92 }),
    ]
    const m = detectHotMoneyPump(input({ fundflow: fundflow({ medium: 453_165_184 }), outcomeBars5m: outcome }))
    expect(m).not.toBeNull()
    expect(m!.name).toBe('hot_money_pump')
    const high = m!.evidence.find((e) => e.field === 'highReturn')!
    expect(high.value).toBeCloseTo(0.04, 10)
  })

  it('does not fire when the day ends near the high (no fade)', () => {
    const outcome = [
      bar(100, { open: 100, high: 104, low: 99, close: 103 }),
      ...Array.from({ length: 47 }, () => bar(103, { open: 103, high: 103.5, low: 102.5, close: 103 })),
    ]
    const m = detectHotMoneyPump(input({ fundflow: fundflow({ medium: 453_165_184 }), outcomeBars5m: outcome }))
    expect(m).toBeNull()
  })
})

describe('detectArbBasis', () => {
  it('detects near-zero main inflow with volume burst', () => {
    const outcome = Array.from({ length: 48 }, () => bar(100, { volume: 180_000 }))
    const m = detectArbBasis(
      input({ fundflow: fundflow({ mainNetInflow: 12_000_000 }), outcomeBars5m: outcome }),
    )
    expect(m).not.toBeNull()
    expect(m!.name).toBe('arb_basis')
    expect(m!.evidence.some((e) => e.field === 'volumeRatio' && e.value === 1.8)).toBe(true)
  })

  it('does not fire when main net inflow is large', () => {
    const outcome = Array.from({ length: 48 }, () => bar(100, { volume: 180_000 }))
    const m = detectArbBasis(
      input({ fundflow: fundflow({ mainNetInflow: 353_165_184 }), outcomeBars5m: outcome }),
    )
    expect(m).toBeNull()
  })
})

describe('detectPatterns', () => {
  it('returns an empty array for all-null input (honest unknown)', () => {
    expect(detectPatterns(input())).toEqual([])
  })

  it('returns matches sorted by strength descending', () => {
    const outcome = Array.from({ length: 48 }, () => bar(100, { volume: 180_000 }))
    const matches = detectPatterns(
      input({
        fundflow: fundflow({ mainNetInflow: 12_000_000 }),
        outcomeBars5m: outcome,
        dailyReturn: 0,
      }),
    )
    const strengths = matches.map((m) => m.strength)
    expect([...strengths].sort((a, b) => b - a)).toEqual(strengths)
    expect(matches.every((m) => m.strength >= 0 && m.strength <= 1)).toBe(true)
  })
})
