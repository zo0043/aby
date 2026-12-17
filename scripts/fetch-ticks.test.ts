/**
 * Tests for the signed-tick accumulator's pure logic.
 *
 * No network: the fetch path is exercised by running the script, and what is
 * pinned here is everything that could silently corrupt a stored day —
 * parsing, session bar mapping, signed-flow aggregation, the reconciliation
 * gate, the OLS/λ fit, the bootstrap CI, and the store round-trip.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  MIN_DAYS_FOR_FIT,
  aggregateBars,
  analyseStore,
  barIndexOf,
  blockBootstrapCI,
  fitDay,
  ols,
  parseTick,
  pearson,
  readDay,
  rng,
  storedDates,
  verifyCapture,
  writeDay,
  type QuoteSnapshot,
  type Tick,
  type TickManifest,
} from './fetch-ticks.ts'

const quote = (over: Partial<QuoteSnapshot> = {}): QuoteSnapshot => ({
  date: '2026-12-08',
  clock: '16:14:44',
  open: 4.06,
  prevClose: 4.063,
  last: 4.088,
  amountYuan: 3_503_950_000,
  afterHoursYuan: 3_292_308,
  ...over,
})

describe('parseTick', () => {
  it('parses the feed record into typed fields', () => {
    const tick = parseTick('4693/15:28:56/4.088/0.000/2/818/S')
    expect(tick).toEqual({ seq: 4693, time: '15:28:56', price: 4.088, volume: 2, amount: 818, side: 'S' })
  })

  it('rejects a record whose fields are not exactly seven', () => {
    expect(() => parseTick('1/09:30:01/4.0')).toThrow(/expected 7/)
  })

  it('rejects a malformed time, a non-integer seq and an unknown side', () => {
    expect(() => parseTick('1/9:30:01/4.0/0/1/400/B')).toThrow(/time malformed/)
    expect(() => parseTick('a/09:30:01/4.0/0/1/400/B')).toThrow(/seq is not an integer/)
    expect(() => parseTick('1/09:30:01/4.0/0/1/400/X')).toThrow(/side must be B\/S\/M/)
  })

  it('rejects a non-finite numeric field instead of storing NaN', () => {
    expect(() => parseTick('1/09:30:01/abc/0/1/400/B')).toThrow(/price is not a finite number/)
  })
})

describe('barIndexOf', () => {
  it('maps the continuous session onto exactly 48 bars', () => {
    const seen = new Set<number>()
    for (let h = 9; h <= 15; h += 1) {
      for (let m = 0; m < 60; m += 1) {
        const index = barIndexOf(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`)
        if (index !== null) seen.add(index)
      }
    }
    expect([...seen].sort((a, b) => a - b)).toEqual(Array.from({ length: 48 }, (_, i) => i))
  })

  it('excludes the auction, the noon break and after-hours prints', () => {
    expect(barIndexOf('09:25:01')).toBeNull()      // opening call auction
    expect(barIndexOf('09:29:59')).toBeNull()
    expect(barIndexOf('11:31:00')).toBeNull()      // noon break
    expect(barIndexOf('12:59:00')).toBeNull()
    expect(barIndexOf('15:00:30')).toBeNull()      // after the close
    expect(barIndexOf('15:28:56')).toBeNull()      // after-hours fixed price
  })

  it('puts the first continuous print in bar 0 and the last in bar 47', () => {
    expect(barIndexOf('09:30:01')).toBe(0)
    expect(barIndexOf('09:35:00')).toBe(1)
    expect(barIndexOf('11:30:00')).toBe(23)
    expect(barIndexOf('13:00:00')).toBe(24)
    expect(barIndexOf('15:00:00')).toBe(47)
  })
})

describe('aggregateBars', () => {
  const tick = (seq: number, time: string, side: 'B' | 'S' | 'M', amount: number, volume = amount / 4): Tick =>
    ({ seq, time, price: 4, volume, amount, side })

  it('accumulates signed flow from aggressor side', () => {
    const bars = aggregateBars([
      tick(0, '09:30:01', 'B', 1000),
      tick(1, '09:30:05', 'S', 400),
      tick(2, '09:30:09', 'M', 100),
    ])
    expect(bars).toHaveLength(1)
    expect(bars[0]!.buyAmount).toBe(1000)
    expect(bars[0]!.sellAmount).toBe(400)
    // M is neutral: it adds to gross but not to signed flow.
    expect(bars[0]!.amount).toBe(1500)
    expect(bars[0]!.signedAmount).toBe(600)
    expect(bars[0]!.ticks).toBe(3)
  })

  it('keeps bars sorted and drops out-of-session ticks', () => {
    const bars = aggregateBars([
      tick(0, '09:25:01', 'M', 9999),   // auction: dropped
      tick(1, '09:36:00', 'B', 100),
      tick(2, '09:30:10', 'S', 200),
      tick(3, '15:28:00', 'S', 9999),   // after-hours: dropped
    ])
    expect(bars.map((b) => b.bar)).toEqual([0, 1])
    expect(bars.reduce((s, b) => s + b.amount, 0)).toBe(300)
  })
})

describe('ols', () => {
  it('recovers an exact linear relationship', () => {
    const fit = ols([1, 2, 3, 4], [2 * 1 + 5, 2 * 2 + 5, 2 * 3 + 5, 2 * 4 + 5])!
    expect(fit.slope).toBeCloseTo(2, 12)
    expect(fit.intercept).toBeCloseTo(5, 12)
    expect(fit.r2).toBeCloseTo(1, 12)
  })

  it('returns null when x has no variance or the sample is too small', () => {
    expect(ols([1, 1, 1], [1, 2, 3])).toBeNull()
    expect(ols([1, 2], [1, 2])).toBeNull()
  })
})

describe('pearson / blockBootstrapCI / rng', () => {
  it('is +1 for a monotone pair and null for a constant series', () => {
    expect(pearson([1, 2, 3], [10, 20, 30])).toBeCloseTo(1, 12)
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeNull()
  })

  it('rng is deterministic for a seed and stays in [0,1)', () => {
    const a = rng(7)
    const b = rng(7)
    for (let i = 0; i < 5; i += 1) {
      const value = a()
      expect(value).toBe(b())
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1)
    }
  })

  it('bootstrap CI brackets the sample mean', () => {
    const mean = 2
    const values = Array.from({ length: 30 }, (_, i) => mean + (i % 2 === 0 ? 1 : -1))
    const ci = blockBootstrapCI(values, { draws: 500, seed: 3 })!
    expect(ci.low).toBeLessThanOrEqual(mean)
    expect(ci.high).toBeGreaterThanOrEqual(mean)
  })

  it('refuses a sample too small to bootstrap', () => {
    expect(blockBootstrapCI([1, 2])).toBeNull()
  })
})

describe('verifyCapture — the gate that refuses a partial day', () => {
  const tick = (seq: number, time: string, amount: number): Tick =>
    ({ seq, time, price: 4, volume: 1, amount, side: 'B' })

  it('accepts a reconciled, gap-free capture', () => {
    const ticks = [tick(0, '09:30:01', 1_000_000), tick(1, '14:00:00', 2_000_000)]
    const check = verifyCapture(ticks, quote({ amountYuan: 3_000_000 }))
    expect(check.complete).toBe(true)
    expect(check.diffYuan).toBe(0)
    expect(check.seqGaps).toBe(0)
  })

  it('rejects a capture whose amount misses the snapshot', () => {
    // 5.8% short — exactly the failure mode of stitching the day backwards.
    const ticks = [tick(0, '09:30:01', 942_000_000)]
    const check = verifyCapture(ticks, quote())
    expect(check.complete).toBe(false)
    expect(check.diffYuan).toBeLessThan(-1e8)
  })

  it('rejects a capture with a sequence gap even when the amount roughly matches', () => {
    const ticks = [tick(0, '09:30:01', 1_500_000), tick(2, '14:00:00', 1_500_000)]
    const check = verifyCapture(ticks, quote({ amountYuan: 3_000_000 }))
    expect(check.seqGaps).toBe(1)
    expect(check.complete).toBe(false)
  })

  it('excludes after-hours prints from the reconciliation', () => {
    const ticks = [tick(0, '09:30:01', 3_000_000), tick(1, '15:28:56', 5_000_000)]
    const check = verifyCapture(ticks, quote({ amountYuan: 3_000_000 }))
    expect(check.complete).toBe(true)
  })
})

describe('fitDay', () => {
  function session(pricePath: number[], flowPath: number[], side: (i: number) => 'B' | 'S'): Tick[] {
    const out: Tick[] = []
    let seq = 0
    for (let bar = 0; bar < pricePath.length; bar += 1) {
      const minute = 30 + bar * 5
      const hour = 9 + Math.floor((30 + bar * 5) / 60)
      const mm = (30 + bar * 5) % 60
      const time = `${String(9 + Math.floor((bar * 5 + 0) / 60)).padStart(2, '0')}:${String((30 + bar * 5) % 60).padStart(2, '0')}:00`
      out.push({
        seq: seq, time: bar < 24 ? `${String(9 + Math.floor((30 + bar * 5) / 60)).padStart(2, '0')}:${String((30 + bar * 5) % 60).padStart(2, '0')}:00` : `${String(13 + Math.floor(((bar - 24) * 5) / 60)).padStart(2, '0')}:${String(((bar - 24) * 5) % 60).padStart(2, '0')}:00`,
        price: pricePath[bar]!, volume: 100, amount: Math.abs(flowPath[bar]!), side: side(bar),
      })
      seq += 1
      void minute
      void hour
      void mm
      void time
    }
    return out
  }

  it('recovers the sign of a synthetic λ when flow drives price', () => {
    // Price rises on buy ticks and falls on sell ticks → λ must be positive.
    const prices: number[] = [4]
    const flows: number[] = []
    for (let bar = 0; bar < 48; bar += 1) {
      const up = bar % 2 === 0
      prices.push(prices.at(-1)! * (up ? 1.002 : 0.9985))
      flows.push(up ? 1_000_000 : -900_000)
    }
    const ticks = session(prices.slice(1), flows, (bar) => (bar % 2 === 0 ? 'B' : 'S'))
    const fit = fitDay('2026-12-08', ticks, quote({ open: prices[0]!, last: prices.at(-1)! }))
    expect(fit.bars).toBe(48)
    expect(fit.lambdaLinearBp).not.toBeNull()
    expect(fit.lambdaLinearBp!).toBeGreaterThan(0)
    expect(fit.signedFlowCorr!).toBeGreaterThan(0.5)
  })

  it('reports nulls rather than a fabricated fit on a too-short session', () => {
    const ticks = session([4, 4.01], [1e6, -1e6], () => 'B')
    const fit = fitDay('2026-12-08', ticks, quote())
    expect(fit.bars).toBeLessThan(3)
    expect(fit.lambdaLinearBp).toBeNull()
    expect(fit.lambdaSqrtBp).toBeNull()
  })
})

describe('store round-trip and the power gate', () => {
  const manifestFor = (date: string): TickManifest => ({
    symbol: 'sh510300', date, capturedAt: '2026-12-08T08:00:00.000Z', ticks: 1, seqGaps: 0,
    firstTime: '09:30:01', lastTime: '14:00:00', continuousAmountYuan: 1, snapshotAmountYuan: 1,
    amountDiffYuan: 0, afterHoursAmountYuan: 0, snapshotAfterHoursYuan: 0,
    sideMix: { B: 1, S: 0, M: 0 }, quoteOpen: 4, quotePrevClose: 4, quoteLast: 4.01,
    complete: true, source: 'tencent:getMingxiV2(aggregated~3s)',
  })

  it('writes and reads a day back byte-identically', () => {
    const root = mkdtempSync(join(tmpdir(), 'aby-ticks-'))
    try {
      const ticks: Tick[] = [{ seq: 0, time: '09:30:01', price: 4, volume: 1, amount: 400, side: 'B' }]
      writeDay(root, '2026-12-08', 'sh510300', ticks, manifestFor('2026-12-08'))
      expect(storedDates(root, 'sh510300')).toEqual(['2026-12-08'])
      const back = readDay(root, '2026-12-08', 'sh510300')!
      expect(back.ticks).toEqual(ticks)
      expect(back.manifest.complete).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reports insufficient_power until MIN_DAYS_FOR_FIT days are stored', () => {
    const root = mkdtempSync(join(tmpdir(), 'aby-ticks-'))
    try {
      const analysis = analyseStore(root, 'sh510300')
      expect(analysis.usableDays).toBe(0)
      expect(analysis.verdict).toBe('insufficient_power')
      expect(analysis.daysStillNeeded).toBe(MIN_DAYS_FOR_FIT)
      expect(analysis.pooledLinearBp).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('still refuses the verdict with a few days stored — cheap to satisfy, not to pretend', () => {
    const root = mkdtempSync(join(tmpdir(), 'aby-ticks-'))
    try {
      const ticks: Tick[] = Array.from({ length: 48 }, (_, bar) => ({
        seq: bar,
        time: bar < 24
          ? `09:${String(30 + bar * 5 > 59 ? 0 : 30 + bar * 5).padStart(2, '0')}:00`
          : `13:${String((bar - 24) * 5).padStart(2, '0')}:00`,
        price: 4 + bar * 0.0001,
        volume: 100,
        amount: 40_000,
        side: bar % 2 === 0 ? 'B' : 'S',
      }))
      for (const date of ['2026-12-01', '2026-12-02', '2026-12-03']) {
        writeDay(root, date, 'sh510300', ticks, manifestFor(date))
      }
      const analysis = analyseStore(root, 'sh510300')
      expect(analysis.usableDays).toBe(3)
      expect(analysis.verdict).toBe('insufficient_power')
      expect(analysis.daysStillNeeded).toBe(MIN_DAYS_FOR_FIT - 3)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
