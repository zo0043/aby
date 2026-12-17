import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Bar } from '@aby/contracts'
import { buildReport, computeDayFacts, computePooled, renderTable, snapshotDates } from './stylized-facts.ts'

/** Deterministic bar helper: 5-minute bars with the given returns. */
function barsFromReturns(returns: number[], volumes: number[], date: string): Bar[] {
  const bars: Bar[] = []
  let price = 4
  for (let index = 0; index < volumes.length; index += 1) {
    const previous = price
    if (index > 0) price = price * Math.exp(returns[index - 1]!)
    bars.push({
      barId: `bar-${date}-${index}`,
      symbol: '510300',
      tradeDate: date,
      index,
      session: 'morning',
      start: `${date}T09:${String(index).padStart(2, '0')}:00+08:00`,
      end: `${date}T09:${String(index).padStart(2, '0')}:30+08:00`,
      open: previous,
      high: Math.max(previous, price),
      low: Math.min(previous, price),
      close: price,
      volume: volumes[index]!,
      amount: price * volumes[index]!,
      vwap: price,
      limitUp: 4.5,
      limitDown: 3.5,
      isAuction: false,
      sourceMark: 'real',
      availableAt: `${date}T09:${String(index).padStart(2, '0')}:30+08:00`,
      recordId: `r-${index}`,
    } as unknown as Bar)
  }
  return bars
}

/** Recursive listing of a directory tree (paths + sizes + mtimes). */
function treeFingerprint(root: string): string {
  const hash = createHash('sha256')
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name)
      const stats = statSync(full)
      hash.update(`${full}|${stats.size}|${stats.mtimeMs}\n`)
      if (entry.isDirectory()) walk(full)
      else hash.update(readFileSync(full))
    }
  }
  walk(root)
  return hash.digest('hex')
}

describe('stylized-facts script', () => {
  it('computes AC1, overnight gap share, Amihud, sqrt elasticity and vol↔|r| for a day', () => {
    // Alternating ±0.001 returns ⇒ perfectly negative AC1 (-1) and a known gap.
    const returns = Array.from({ length: 47 }, (_, index) => (index % 2 === 0 ? 1 : -1) * 0.001)
    const volumes = Array.from({ length: 48 }, (_, index) => 10_000_000 + index * 250_000)
    const bars = barsFromReturns(returns, volumes, '2026-11-17')
    const priorClose = bars[0]!.open // zero gap
    const facts = computeDayFacts('2026-11-17', bars, priorClose)
    expect(facts.bars).toBe(48)
    // n = 47 alternating returns (odd) ⇒ AC1 = -(n-1)/n exactly, not -1.
    expect(facts.ac1).toBeCloseTo(-46 / 47, 12)
    expect(facts.overnightGapBp).toBeCloseTo(0, 9)
    expect(facts.gapVarianceShare).toBeCloseTo(0, 12)
    expect(facts.meanAbsReturnBp).toBeCloseTo(10, 9)
    // Population sd: a 47-term alternating ±10bp series has mean 10/47 bp, so
    // sd = 10·√(1 − 1/47²) ≈ 9.998 bp (not exactly 10).
    expect(facts.sdReturnBp).toBeCloseTo(10, 2)
    expect(facts.amihudN).toBe(47)
    expect(facts.amihud).toBeGreaterThan(0)
    expect(facts.sqrtN).toBe(47)
    expect(Number.isFinite(facts.sqrtBetaBp)).toBe(true)
    expect(Number.isFinite(facts.volumePriceCorr)).toBe(true)
    expect(['sqrt-elasticity', 'default']).toContain(facts.calibrationSource)
  })

  it('puts the overnight gap into the daily variance share it belongs in', () => {
    const returns = Array.from({ length: 47 }, (_, index) => (index % 2 === 0 ? 1 : -1) * 0.0002)
    const volumes = Array.from({ length: 48 }, (_, index) => 10_000_000 + index * 100_000)
    const flat = barsFromReturns(returns, volumes, '2026-11-17')
    const noGap = computeDayFacts('2026-11-17', flat, flat[0]!.open)
    // Same bars, but the session opens 2% above the prior close.
    const gapped = computeDayFacts('2026-11-17', flat, flat[0]!.open / 1.02)
    expect(noGap.gapVarianceShare).toBeLessThan(0.01)
    expect(gapped.overnightGapBp).toBeGreaterThan(190)
    expect(gapped.gapVarianceShare).toBeGreaterThan(0.9)
  })

  it('renders a table with a POOLED row and a NAIVE POOL row', () => {
    const returns = Array.from({ length: 47 }, (_, index) => Math.sin(index) * 0.001)
    const volumes = Array.from({ length: 48 }, (_, index) => 5_000_000 * (1 + (index % 3)))
    const dayBars = [barsFromReturns(returns, volumes, '2026-11-17'), barsFromReturns(returns, volumes, '2026-11-18')]
    const days = [
      computeDayFacts('2026-11-17', dayBars[0]!, 4),
      computeDayFacts('2026-11-18', dayBars[1]!, 4),
    ]
    const pooled = computePooled(days, dayBars)
    const table = renderTable(days, pooled)
    expect(pooled.days).toBe(2)
    expect(pooled.observations).toBe(94)
    expect(table.split('\n')[0]).toContain('AC1')
    expect(table).toContain('POOLED')
    expect(table).toContain('NAIVE POOL')
    expect(table).toContain('2026-11-17')
    expect(table).toContain('2026-11-18')
  })

  it('skips snapshots that cannot produce facts instead of inventing them', () => {
    const root = mkdtempSync(join(tmpdir(), 'aby-facts-'))
    try {
      mkdirSync(join(root, '2026-01-06', 'baseline'), { recursive: true })
      mkdirSync(join(root, '2026-01-06', 'sealed'), { recursive: true })
      // One day with bars + prior close, one day with an empty sealed file.
      const returns = Array.from({ length: 46 }, (_, index) => (index % 2 === 0 ? 1 : -1) * 0.001)
      const volumes = Array.from({ length: 47 }, (_, index) => 9_000_000 + index * 50_000)
      const bars = barsFromReturns(returns, volumes, '2026-01-06')
      writeFileSync(join(root, '2026-01-06', 'sealed', 'outcome_bars_5m.jsonl'), bars.map((bar) => JSON.stringify(bar)).join('\n'))
      writeFileSync(join(root, '2026-01-06', 'baseline', 'daily.jsonl'), JSON.stringify({ tradeDate: '2026-01-05', close: bars[0]!.open }))
      mkdirSync(join(root, '2026-01-07', 'baseline'), { recursive: true })
      mkdirSync(join(root, '2026-01-07', 'sealed'), { recursive: true })
      writeFileSync(join(root, '2026-01-07', 'sealed', 'outcome_bars_5m.jsonl'), '')
      writeFileSync(join(root, '2026-01-07', 'baseline', 'daily.jsonl'), JSON.stringify({ tradeDate: '2026-01-06', close: 4 }))
      const report = buildReport(root)
      expect(report.days.map((day) => day.date)).toEqual(['2026-01-06'])
      expect(report.skipped).toHaveLength(1)
      expect(report.skipped[0]!.date).toBe('2026-01-07')
      expect(report.skipped[0]!.reason).toContain('sealed')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('is READ-ONLY: reading the real snapshots leaves data/ byte-identical', () => {
    if (!existsSync('data/snapshots')) return
    const dates = snapshotDates()
    expect(dates.length).toBeGreaterThan(0)
    const before = treeFingerprint('data/snapshots')
    const report = buildReport()
    const table = renderTable(report.days, report.pooled)
    const after = treeFingerprint('data/snapshots')
    // Nothing under data/snapshots was created, modified or deleted.
    expect(after).toBe(before)
    expect(report.days.length).toBe(dates.length)
    expect(table).toContain('POOLED')
  })
})