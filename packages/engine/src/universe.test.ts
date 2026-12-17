import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { EtfNav, MarketSnapshot, PcfSnapshot, Sourced, StyleLaneRecord } from '@aby/contracts'
import {
  MISSING_CHANNELS,
  buildUniverse,
  buildUniverseDescriptor,
  crossSectionOf,
  laneCrossSectionOf,
  universeFromBundle,
  weightProvenanceOf,
  type UniverseInput,
} from './universe.ts'

const AS_OF = '2026-12-02T15:00:00+08:00'
const DAY = '2026-12-03'

function pcfDoc(overrides: Partial<PcfSnapshot> = {}): PcfSnapshot {
  return {
    asOf: '2026-11-01T09:00:00+08:00',
    etfSymbol: '510300',
    indexCode: '000300',
    nav: null,
    creationUnit: 900_000,
    constituents: [
      { symbol: '000001', weight: 0.00506, shares: null, cashComponent: null },
      { symbol: '000002', weight: 0.00083, shares: null, cashComponent: null },
    ],
    sourceMark: 'proxy',
    lagDays: 32,
    fallback: true,
    ...overrides,
  }
}

function navDoc(): EtfNav {
  return {
    asOf: '2026-12-02T15:00:00+08:00',
    etfSymbol: '510300',
    nav: 4.017,
    iopv: null,
    premiumDiscount: null,
    sourceMark: 'real',
  }
}

function input(overrides: Partial<UniverseInput> = {}): UniverseInput {
  return {
    tradingDay: DAY,
    asOf: AS_OF,
    symbol: '510300',
    pcf: pcfDoc(),
    nav: navDoc(),
    styleLanes: [],
    returns: {},
    ...overrides,
  }
}

/** A one-constituent document — the exact shape the audit's warning is about. */
function singleConstituent(): PcfSnapshot {
  return pcfDoc({
    constituents: [{ symbol: '600519', weight: 0.052, shares: 1200, cashComponent: 0 }],
    sourceMark: 'real',
    fallback: false,
    lagDays: 0,
    nav: 4.017,
  })
}

describe('universe descriptor: the honesty invariant', () => {
  it('a 1-constituent snapshot yields null cross-section, never zeros or breadth=1', () => {
    const descriptor = buildUniverseDescriptor(input({
      pcf: singleConstituent(),
      returns: { '600519': 0.021 },
    }))

    // The one constituent IS measured — that part is real data and is reported.
    expect(descriptor.measured).toBe(1)
    expect(descriptor.constituents).toHaveLength(1)
    expect(descriptor.constituents[0]!.returnToday).toBeCloseTo(0.021, 10)

    // ...but one observation is not a cross-section. Every statistic is null.
    expect(descriptor.crossSection.measured).toBe(1)
    expect(descriptor.crossSection.dispersion).toBeNull()
    expect(descriptor.crossSection.breadth).toBeNull()
    expect(descriptor.crossSection.medianReturn).toBeNull()
    expect(descriptor.crossSection.meanReturn).toBeNull()
    expect(descriptor.crossSection.provenance.smallSample).toBe(true)
    // The specific lie this test exists to prevent: a single up constituent is
    // not "breadth = 100%".
    expect(descriptor.crossSection.breadth).not.toBe(1)
    expect(descriptor.crossSection.dispersion).not.toBe(0)
  })

  it('zero measured constituents yields null cross-section, never a fabricated 0 breadth', () => {
    const descriptor = buildUniverseDescriptor(input({
      returns: {},
    }))

    expect(descriptor.measured).toBe(0)
    expect(descriptor.crossSection.dispersion).toBeNull()
    expect(descriptor.crossSection.breadth).toBeNull()
    expect(descriptor.crossSection.medianReturn).toBeNull()
    expect(descriptor.crossSection.breadth).not.toBe(0)
    expect(descriptor.crossSection.dispersion).not.toBe(0)
    expect(descriptor.missing).toContain('constituent-prices-missing')
  })

  it('two or more measured constituents produce real, correctly signed statistics', () => {
    const descriptor = buildUniverseDescriptor(input({
      pcf: pcfDoc({
        constituents: [
          { symbol: 'A', weight: 0.5, shares: 1, cashComponent: 0 },
          { symbol: 'B', weight: 0.3, shares: 1, cashComponent: 0 },
          { symbol: 'C', weight: 0.2, shares: 1, cashComponent: 0 },
        ],
        sourceMark: 'real',
        fallback: false,
        nav: 4,
      }),
      returns: { A: 0.02, B: -0.01, C: 0.03 },
    }))

    expect(descriptor.measured).toBe(3)
    expect(descriptor.crossSection.measured).toBe(3)
    expect(descriptor.crossSection.breadth).toBeCloseTo(2 / 3, 12)
    expect(descriptor.crossSection.medianReturn).toBeCloseTo(0.02, 12)
    expect(descriptor.crossSection.meanReturn).toBeCloseTo(0.04 / 3, 12)
    // sample sd of [0.02, -0.01, 0.03] with n-1
    expect(descriptor.crossSection.dispersion).toBeCloseTo(0.0208166, 6)
    expect(descriptor.crossSection.dispersion).toBeGreaterThan(0)
  })

  it('crossSectionOf is the invariant in isolation: 1 member => all null', () => {
    const one = crossSectionOf([{ id: 'X', ret: 0.05, source: 'real' }], AS_OF)
    expect(one.measured).toBe(1)
    expect([one.dispersion, one.breadth, one.medianReturn, one.meanReturn]).toEqual([null, null, null, null])

    const none = crossSectionOf([], AS_OF)
    expect(none.measured).toBe(0)
    expect([none.dispersion, none.breadth, none.medianReturn, none.meanReturn]).toEqual([null, null, null, null])
  })
})

describe('universe descriptor: names the missing channel instead of guessing', () => {
  it('no PCF at all => pcf-missing, no invented constituents', () => {
    const descriptor = buildUniverseDescriptor(input({ pcf: null }))
    expect(descriptor.missing).toContain('pcf-missing')
    expect(descriptor.constituents).toHaveLength(0)
    expect(descriptor.counts.total).toBe(0)
    expect(descriptor.degraded).toBe(true)
    expect(descriptor.crossSection.dispersion).toBeNull()
  })

  it('null NAV => nav-null (a creation unit cannot be priced)', () => {
    const descriptor = buildUniverseDescriptor(input({ pcf: pcfDoc({ nav: null }) }))
    expect(descriptor.missing).toContain('nav-null')
  })

  it('null share counts => shares-null (weights exist, basket shares cannot be derived)', () => {
    const descriptor = buildUniverseDescriptor(input())
    expect(descriptor.missing).toContain('shares-null')
    expect(descriptor.constituents.every((c) => c.sharesPerUnit === null)).toBe(true)
  })

  it('proxy monthly weights => weights-proxy-monthly, with the channel named', () => {
    const descriptor = buildUniverseDescriptor(input())
    expect(descriptor.missing).toContain('weights-proxy-monthly')
    expect(descriptor.constituents[0]!.weightProvenance).toContain('csindex-monthly-weights')
    expect(descriptor.constituents[0]!.weightProvenance).toContain('lagDays=32')
    // Every constituent inherits the document's provenance mark — none is upgraded.
    expect(descriptor.constituents.every((c) => c.source === 'proxy')).toBe(true)
    expect(descriptor.counts.real).toBe(0)
    expect(descriptor.counts.proxy).toBe(2)
  })

  it('a real, complete PCF is not marked degraded by the weight channels', () => {
    const descriptor = buildUniverseDescriptor(input({ pcf: singleConstituent() }))
    // A complete single-constituent PCF still cannot support a cross-section, but
    // the weight/nav/share channels themselves are not the reason.
    expect(descriptor.missing).not.toContain('pcf-missing')
    expect(descriptor.missing).not.toContain('weights-proxy-monthly')
    expect(descriptor.missing).not.toContain('nav-null')
    expect(descriptor.missing).not.toContain('shares-null')
    expect(descriptor.missing).toContain('constituent-prices-missing')
  })

  it('a missing style-lane file => style-lanes-missing and a null lane cross-section', () => {
    const descriptor = buildUniverseDescriptor(input({ styleLanes: null }))
    expect(descriptor.missing).toContain('style-lanes-missing')
    expect(descriptor.laneCrossSection).toBeNull()
  })

  it('never invents a weight: a non-finite weight becomes null', () => {
    const descriptor = buildUniverseDescriptor(input({
      pcf: pcfDoc({
        constituents: [{ symbol: 'X', weight: Number.NaN, shares: null, cashComponent: null }],
      }),
    }))
    expect(descriptor.constituents[0]!.weight).toBeNull()
  })

  it('missing channels are reported in a stable order for readable day-to-day diffs', () => {
    const descriptor = buildUniverseDescriptor(input({ styleLanes: null }))
    const indices = descriptor.missing.map((channel) => MISSING_CHANNELS.indexOf(channel))
    expect(indices).toEqual([...indices].sort((a, b) => a - b))
  })
})

describe('lane cross-section reuses style_lanes and is as-of safe', () => {
  // Daily lane records for the baseline day are published after its 15:00 close,
  // so the visibility cut is the next session's open — that is when a replay can
  // legitimately see them.
  const SESSION_OPEN = '2026-12-03T09:15:00+08:00'
  const record = (laneId: string, tradeDate: string, returnPct: number, availableAt: string): StyleLaneRecord => ({
    laneId: laneId as StyleLaneRecord['laneId'],
    tradeDate,
    indexCode: '000918',
    indexName: laneId,
    close: 5000,
    returnPct,
    availableAt,
    sourceMark: 'real',
  })

  it('computes breadth/dispersion/relative over 3 real lanes', () => {
    const lanes = laneCrossSectionOf(
      [
        record('large_value', '2026-12-02', 0.011, '2026-12-02T18:00:00+08:00'),
        record('large_growth', '2026-12-02', -0.004, '2026-12-02T18:00:00+08:00'),
        record('mid_small', '2026-12-02', 0.007, '2026-12-02T18:00:00+08:00'),
      ],
      SESSION_OPEN,
      DAY,
    )
    expect(lanes).not.toBeNull()
    expect(lanes!.measured).toBe(3)
    expect(lanes!.breadth).toBeCloseTo(2 / 3, 12)
    expect(lanes!.benchmark).toBeCloseTo((0.011 - 0.004 + 0.007) / 3, 12)
    // Relative performance is vs the equal-weight lane benchmark.
    const value = lanes!.relative.find((r) => r.laneId === 'large_value')!
    expect(value.relative).toBeCloseTo(0.011 - (0.011 - 0.004 + 0.007) / 3, 12)
    expect(lanes!.lanes.every((lane) => lane.source === 'real')).toBe(true)
  })

  it('excludes records that were not yet available at as-of (no future leak)', () => {
    const lanes = laneCrossSectionOf(
      [
        record('large_value', '2026-12-02', 0.011, '2026-12-02T18:00:00+08:00'),
        // Published AFTER the visibility cut: must not be used.
        record('large_value', '2026-12-03', 0.5, '2026-12-03T18:00:00+08:00'),
        record('large_growth', '2026-12-02', -0.004, '2026-12-02T18:00:00+08:00'),
      ],
      SESSION_OPEN,
      DAY,
    )
    expect(lanes).not.toBeNull()
    const value = lanes!.lanes.find((lane) => lane.laneId === 'large_value')!
    expect(value.returnPct).toBeCloseTo(0.011, 12)
    expect(lanes!.measured).toBe(2)
  })

  it('a baseline-close cut hides the same-day lane publication (strict as-of)', () => {
    // The identical records are invisible when cut at the 15:00 baseline close,
    // because they are published at 18:00. This is the behaviour the adapter's
    // `asOf` option exists for.
    const lanes = laneCrossSectionOf(
      [record('large_value', '2026-12-02', 0.011, '2026-12-02T18:00:00+08:00')],
      AS_OF,
      DAY,
    )
    expect(lanes).toBeNull()
  })

  it('returns null when no lane record is eligible', () => {
    expect(laneCrossSectionOf([], SESSION_OPEN, DAY)).toBeNull()
    expect(laneCrossSectionOf(
      [record('large_value', '2026-12-03', 0.01, '2026-12-03T18:00:00+08:00')],
      SESSION_OPEN,
      DAY,
    )).toBeNull()
  })
})

describe('adapters', () => {
  it('buildUniverse reads the as-of view of a MarketSnapshot', () => {
    const view = {
      symbol: '510300',
      pcf: { status: 'present', value: singleConstituent(), source: 'proxy', publishedAt: AS_OF, availableAt: AS_OF, ingestedAt: AS_OF, origin: 'test' } as Sourced<PcfSnapshot>,
      nav: { status: 'missing', reason: 'fetch_failed' } as Sourced<EtfNav>,
      styleLanes: { status: 'missing', reason: 'not_covered' } as Sourced<StyleLaneRecord[]>,
    }
    let slicedWith: unknown[] = []
    const snapshot = {
      manifest: { baselineTradeDate: DAY, baselineAsOf: AS_OF },
      slice: (asOf: string, tick: number) => {
        slicedWith = [asOf, tick]
        return view
      },
      readVisible: <T,>(record: T) => record,
    } as unknown as MarketSnapshot

    const descriptor = buildUniverse(snapshot, { returns: { '600519': 0.021 } })
    expect(slicedWith).toEqual([AS_OF, -1])
    expect(descriptor.tradingDay).toBe(DAY)
    expect(descriptor.tradableSymbols).toEqual(['510300'])
    expect(descriptor.measured).toBe(1)
    expect(descriptor.crossSection.dispersion).toBeNull()
    expect(descriptor.missing).toContain('etf-nav-missing')
  })

  it('universeFromBundle handles a missing nav.json (the real-day case)', () => {
    const descriptor = universeFromBundle({
      manifest: { baselineTradeDate: DAY, baselineAsOf: AS_OF },
      symbol: '510300',
      pcf: pcfDoc(),
      nav: null,
      styleLanes: null,
      returns: {},
    })
    expect(descriptor.counts.proxy).toBe(2)
    expect(descriptor.measured).toBe(0)
    expect(descriptor.crossSection.breadth).toBeNull()
    expect(descriptor.missing).toContain('etf-nav-missing')
  })
})

describe('evidence from the real snapshots (guarded)', () => {
  const dir = 'data/snapshots/2026-12-03'
  const present = existsSync(`${dir}/baseline/pcf.json`)

  it.skipIf(!present)('the real 2026-12-03 snapshot has 300 proxy weights and no cross-section', () => {
    const pcf = JSON.parse(readFileSync(`${dir}/baseline/pcf.json`, 'utf8')) as PcfSnapshot | null
    const navRaw = readFileSync(`${dir}/baseline/nav.json`, 'utf8').trim()
    const nav = navRaw === 'null' ? null : JSON.parse(navRaw) as EtfNav
    const descriptor = universeFromBundle({
      manifest: { baselineTradeDate: '2026-12-03', baselineAsOf: AS_OF },
      symbol: '510300',
      pcf,
      nav,
      styleLanes: null,
      returns: {},
    })

    // The honest shape of the real data.
    expect(descriptor.counts.total).toBe(300)
    expect(descriptor.counts.real).toBe(0)
    expect(descriptor.counts.proxy).toBe(300)
    expect(descriptor.measured).toBe(0)
    expect(descriptor.crossSection.breadth).toBeNull()
    expect(descriptor.crossSection.dispersion).toBeNull()
    expect(descriptor.missing).toContain('weights-proxy-monthly')
    expect(descriptor.missing).toContain('nav-null')
    expect(descriptor.missing).toContain('shares-null')
    expect(descriptor.missing).toContain('constituent-prices-missing')
    // No constituent was invented and none has a price series.
    expect(descriptor.constituents.every((c) => c.priceAvailable === false)).toBe(true)
    expect(descriptor.constituents.every((c) => c.sharesPerUnit === null)).toBe(true)
  })

  it('weightProvenanceOf distinguishes a real PCF from the monthly fallback', () => {
    expect(weightProvenanceOf(pcfDoc({ sourceMark: 'real', fallback: false, lagDays: 0 }))).toBe('exchange-pcf')
    expect(weightProvenanceOf(pcfDoc())).toContain('csindex-monthly-weights')
  })
})
