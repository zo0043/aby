import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCycle, parseArgs, formatReport, engineShaOf, paramsShaOf, realizedReturnOf, clipProvenance, type CycleOptions } from './aby-cycle.ts'

/**
 * These tests drive the whole cycle against SYNTHETIC snapshot roots so they are
 * fast, deterministic and cannot touch `data/snapshots/`, `.aby-runs/`,
 * `forecasts/` or `.aby-cache/` (all protected generated dirs).
 */

const DATE = '2026-12-03'
const PRIOR_CLOSE = 4.0

interface FixtureOptions {
  /** Sealed close, which fixes the realised return sign against PRIOR_CLOSE. */
  sealedClose?: number
  /** Include the sealed outcome file at all (false simulates an unsealed day). */
  sealed?: boolean
}

/** Previous calendar day; the manifest requires replayDate > baselineTradeDate. */
function previousDay(date: string): string {
  const at = new Date(`${date}T00:00:00Z`)
  at.setUTCDate(at.getUTCDate() - 1)
  return at.toISOString().slice(0, 10)
}

function writeSnapshot(root: string, date: string, options: FixtureOptions = {}): string {
  const sealedClose = options.sealedClose ?? PRIOR_CLOSE * 0.995
  const priorDate = previousDay(date)
  const dir = join(root, date)
  mkdirSync(join(dir, 'baseline'), { recursive: true })
  mkdirSync(join(dir, 'sealed'), { recursive: true })
  mkdirSync(join(dir, 'stream'), { recursive: true })
  // Baseline bars belong to the PRIOR session and must be visible at baselineAsOf
  // (priorDate 15:00), otherwise the market view has no priorClose and the engine
  // refuses to run with MissingCritical.
  const bars = [0, 1, 2, 3].map((index) => ({
    symbol: '510300',
    at: `${priorDate}T${String(9 + index).padStart(2, '0')}:35:00+08:00`,
    open: PRIOR_CLOSE, high: PRIOR_CLOSE, low: PRIOR_CLOSE, close: PRIOR_CLOSE,
    volume: 1000, amount: PRIOR_CLOSE * 1000,
    availableAt: `${priorDate}T${String(9 + index).padStart(2, '0')}:35:00+08:00`,
    sourceMark: 'simulated',
  }))
  const sealedBars = [0, 1, 2, 3].map((index) => ({
    ...bars[index],
    close: index === 3 ? sealedClose : PRIOR_CLOSE,
    at: `${date}T${String(10 + index).padStart(2, '0')}:35:00+08:00`,
    availableAt: `${date}T${String(10 + index).padStart(2, '0')}:35:00+08:00`,
  }))
  writeFileSync(join(dir, 'baseline', 'bars_5m.jsonl'), bars.map((bar) => JSON.stringify(bar)).join('\n') + '\n', 'utf8')
  writeFileSync(join(dir, 'baseline', 'daily.jsonl'), `${JSON.stringify({ ...bars[0], at: `${priorDate}T15:00:00+08:00`, availableAt: `${priorDate}T15:00:00+08:00`, close: PRIOR_CLOSE })}\n`, 'utf8')
  writeFileSync(join(dir, 'baseline', 'calendar.jsonl'), '', 'utf8')
  writeFileSync(join(dir, 'baseline', 'holdings.jsonl'), '', 'utf8')
  writeFileSync(join(dir, 'baseline', 'style_lanes.jsonl'), '', 'utf8')
  // `null` for both: the loader reads these unconditionally and treats null as absent.
  // A real PcfSnapshot needs constituents/creationUnit, which this fixture does not model.
  writeFileSync(join(dir, 'baseline', 'pcf.json'), 'null', 'utf8')
  writeFileSync(join(dir, 'baseline', 'nav.json'), 'null', 'utf8')
  for (const name of ['news', 'social', 'fundflow']) writeFileSync(join(dir, 'stream', `${name}.jsonl`), '', 'utf8')
  // loadSnapshot always reads this file, so "unsealed" is an EMPTY file, not an absent one.
  writeFileSync(
    join(dir, 'sealed', 'outcome_bars_5m.jsonl'),
    options.sealed === false ? '' : sealedBars.map((bar) => JSON.stringify(bar)).join('\n') + '\n',
    'utf8',
  )
  const readiness = (asOf: string) => ({
    state: 'ready' as const, asOf, detail: 'ok', sourceMark: 'simulated' as const,
  })
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    manifestVersion: 1,
    schemaVersion: '1.0.0',
    datasetVersion: '1.0.0',
    snapshotId: `sha256:${date.replace(/-/g, '')}${'f'.repeat(52)}`,
    createdAt: `${date}T18:30:00+08:00`,
    generator: { name: 'test', version: '0.0.0', python: '3' },
    market: { symbols: ['510300'], indexCode: '000300', timezone: 'Asia/Shanghai' },
    replayDate: date,
    baselineTradeDate: priorDate,
    baselineAsOf: `${priorDate}T15:00:00+08:00`,
    readinessAsOf: `${date}T09:15:00+08:00`,
    flatBand: 0.002,
    sources: [{ id: 'test:fixture', datasets: ['bars_5m', 'bars_daily'], fetchedAt: `${date}T18:30:00+08:00` }],
    coverage: { bars_5m: { from: priorDate, to: date, fetchedAt: `${date}T18:30:00+08:00`, lagDays: 0, source: 'simulated', expectedBars: 4 } },
    files: [],
    counts: {
      real: 0,
      proxy: 0,
      simulated: bars.length + sealedBars.length,
      byDataset: {
        bars_5m: { real: 0, proxy: 0, simulated: bars.length },
        outcome_bars_5m: { real: 0, proxy: 0, simulated: sealedBars.length },
      },
    },
    missing: [],
    versions: { engine: '0.1.0', features: 'feat-1.0.0', parameters: 'psy-2026.02', agents: 'roster-8' },
    parameters: { path: 'config/psychology.json', sha256: '' },
    compat: { engineMin: '0.1.0', featuresMin: 'feat-1.0.0' },
    readiness: {
      market: readiness(`${date}T09:15:00+08:00`),
      weights: readiness(`${date}T09:15:00+08:00`),
      moneyflow: readiness(`${date}T09:15:00+08:00`),
      holdings_proxy: readiness(`${date}T09:15:00+08:00`),
      news: readiness(`${date}T09:15:00+08:00`),
      sentiment: readiness(`${date}T09:15:00+08:00`),
    },
    sealed: { paths: ['sealed/outcome_bars_5m.jsonl'], scoringAllowed: options.sealed !== false },
    fixture: { synthetic: true, seed: 42, generator: 'test' },
  }, null, 1), 'utf8')
  return dir
}

describe('aby-cycle', () => {
  let root: string
  let snapshots: string
  let store: string
  let out: string
  let ledger: string

  const baseOptions = (overrides: Partial<CycleOptions> = {}): CycleOptions => ({
    date: DATE,
    snapshotRoot: snapshots,
    runStorePath: store,
    forecastRoot: out,
    ledgerPath: ledger,
    seed: 42,
    agentCount: 8,
    refresh: false,
    now: () => new Date('2026-12-03T12:00:00Z'), // 20:00 Shanghai: post-close
    ...overrides,
  })

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aby-cycle-'))
    snapshots = join(root, 'snapshots')
    store = join(root, 'runs')
    out = join(root, 'forecasts')
    ledger = join(out, 'evidence-ledger.jsonl')
    mkdirSync(snapshots, { recursive: true })
    mkdirSync(out, { recursive: true })
    writeSnapshot(snapshots, DATE)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('T1.2: runs one full cycle and prints a report with a power verdict', async () => {
    const report = await runCycle(baseOptions())
    expect(report.date).toBe(DATE)
    expect(report.run.runId).toContain(DATE)
    expect(report.run.reused).toBe(false)
    expect(report.snapshot.skippedRefresh).toBe(true)
    expect(report.forecast.provenance).toBe('post_hoc')
    // pUp/pDown/pFlat come from the ensemble vote and must sum to 1.
    const total = report.forecast.pUp + report.forecast.pDown + report.forecast.pFlat
    expect(total).toBeCloseTo(1, 6)
    // The cycle reconciled its own day (the forecast it just froze).
    expect(report.reconciliations).toHaveLength(1)
    expect(report.reconciliations[0]!.date).toBe(DATE)
    // A post_hoc forecast is settled for the record but must NOT enter the ledger.
    expect(report.reconciliations[0]!.enteredLedger).toBe(false)
    expect(report.evidence.n).toBe(0)
    expect(report.evidence.power.verdict).toBe('insufficient_power')
    expect(report.evidence.chainIntact).toBe(true)
    // The frozen payload and the settlement both exist on disk.
    expect(existsSync(join(out, DATE, 'preopen-forecast.json'))).toBe(true)
    expect(existsSync(join(out, DATE, 'reconciliation.json'))).toBe(true)

    const text = formatReport(report)
    expect(text).toContain('ABY cycle')
    expect(text).toContain('insufficient_power')
    expect(text).toContain('post_hoc')
  })

  it('T1.2: is idempotent for a date — a second run reuses the forecast and adds no evidence rows', async () => {
    const first = await runCycle(baseOptions())
    const ledgerBytesAfterFirst = existsSync(ledger) ? readFileSync(ledger, 'utf8') : ''
    const forecastBytes = readFileSync(join(out, DATE, 'preopen-forecast.json'), 'utf8')

    const second = await runCycle(baseOptions())
    expect(second.run.reused).toBe(true)
    expect(second.run.runId).toBe(first.run.runId)
    // No new forecast file, no rewritten canonical bytes, no extra ledger lines.
    expect(readFileSync(join(out, DATE, 'preopen-forecast.json'), 'utf8')).toBe(forecastBytes)
    expect(readdirSync(join(out, DATE)).filter((name) => name.startsWith('preopen-forecast.'))).toHaveLength(1)
    const ledgerBytesAfterSecond = existsSync(ledger) ? readFileSync(ledger, 'utf8') : ''
    expect(ledgerBytesAfterSecond).toBe(ledgerBytesAfterFirst)
    expect(second.evidence.n).toBe(first.evidence.n)
  })

  it('does not confer forward eligibility or settle same-day truth from an 08:30 replay clock', async () => {
    // This fixture already contains the day's synthetic outcomes on disk.
    const preSession = await runCycle(baseOptions({
      now: () => new Date('2026-12-03T00:30:00Z'),
    }))
    expect(preSession.clock.provenance).toBe('pre_session')
    expect(preSession.forecast.provenance).toBe('pre_session')
    expect(preSession.forwardEvidence).toEqual({ available: false, reason: 'trusted-preopen-capture-unavailable' })
    expect(preSession.reconciliations).toEqual([])
    expect(preSession.evidence.n).toBe(0)
    expect(preSession.evidence.pending).toBe(0)
    expect(existsSync(ledger)).toBe(false)
    expect(existsSync(join(out, DATE, 'reconciliation.json'))).toBe(false)
  })

  it('T1.4: the same cycle after the close is tagged post_hoc and excluded from scoring', async () => {
    const postHoc = await runCycle(baseOptions())
    expect(postHoc.clock.provenance).toBe('post_hoc')
    expect(postHoc.reconciliations[0]!.enteredLedger).toBe(false)
    expect(postHoc.reconciliations[0]!.note).toContain('不进入证据账本')
    expect(postHoc.evidence.n).toBe(0)
    // Crucially no ledger file is created at all: nothing was appended.
    expect(existsSync(ledger)).toBe(false)
  })

  it('T1.2: reconciles a previously frozen pre-session forecast when its truth arrives', async () => {
    // Day 1 forecast frozen pre-session, no outcome yet.
    writeSnapshot(snapshots, '2026-12-02', { sealed: false })
    const day1 = await runCycle(baseOptions({ date: '2026-12-02', now: () => new Date('2026-12-02T00:30:00Z') }))
    expect(day1.forecast.provenance).toBe('pre_session')
    expect(day1.reconciliations).toHaveLength(0) // nothing to settle yet
    expect(day1.evidence.pending).toBe(0) // it has not been appended without a settlement

    // Now the day-1 outcome arrives, and the next cycle settles it.
    writeSnapshot(snapshots, '2026-12-02', { sealed: true })
    const day2 = await runCycle(baseOptions({ date: DATE }))
    const settled = day2.reconciliations.find((item) => item.date === '2026-12-02')
    expect(settled).toBeDefined()
    expect(settled!.provenance).toBe('pre_session')
    expect(settled!.enteredLedger).toBe(false)
    expect(day2.evidence.n).toBe(0)
    expect(existsSync(ledger)).toBe(false)
    const ownDay = day2.reconciliations.find((item) => item.date === DATE)
    expect(ownDay!.enteredLedger).toBe(false)

    const sidecar = join(out, '2026-12-02', 'reconciliation.json')
    const bytes = readFileSync(sidecar, 'utf8')
    const retried = await runCycle(baseOptions())
    expect(retried.reconciliations).toEqual([])
    expect(readFileSync(sidecar, 'utf8')).toBe(bytes)
    expect(existsSync(ledger)).toBe(false)
  })

  it('recovers a failed diagnostic sidecar write without rerunning or duplicating it', async () => {
    const dir = join(out, DATE)
    const path = join(dir, 'reconciliation.json')
    const blocked = `${path}.tmp`
    mkdirSync(blocked, { recursive: true })
    const failed = await runCycle(baseOptions())
    expect(failed.reconciliations).toEqual([])
    expect(failed.warnings.join(' ')).toContain('结算失败')
    expect(existsSync(path)).toBe(false)

    rmSync(blocked, { recursive: true })
    const repaired = await runCycle(baseOptions())
    expect(repaired.run.reused).toBe(true)
    expect(repaired.reconciliations).toMatchObject([{ date: DATE, enteredLedger: false }])
    const settledBytes = readFileSync(path, 'utf8')
    expect((await runCycle(baseOptions())).reconciliations).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe(settledBytes)
    expect(existsSync(ledger)).toBe(false)
  })

  it('T1.2: warns instead of inventing truth when a day has no sealed outcome', async () => {
    writeSnapshot(snapshots, '2026-12-02', { sealed: false })
    const report = await runCycle(baseOptions({ date: '2026-12-02', now: () => new Date('2026-12-02T12:00:00Z') }))
    expect(report.reconciliations).toHaveLength(0)
    expect(report.warnings.join(' ')).toContain('无 sealed 真值')
    expect(report.evidence.n).toBe(0)
  })

  it('T1.2: refuses to run when the snapshot is missing and refresh is disabled', async () => {
    await expect(runCycle(baseOptions({ date: '2026-01-09', refresh: false })))
      .rejects.toThrow(/不存在/)
  })

  it('T1.2: realizedReturnOf refuses a non-positive prior close rather than emitting Infinity', () => {
    expect(realizedReturnOf({ sealedClose: 3.98, priorClose: 4 })).toBeCloseTo(-0.005, 10)
    expect(() => realizedReturnOf({ sealedClose: 4, priorClose: 0 })).toThrow(/priorClose/)
    expect(() => realizedReturnOf({ sealedClose: Number.NaN, priorClose: 4 })).toThrow(/priorClose/)
  })

  it('clipProvenance agrees with the store resolver at the boundary', () => {
    expect(clipProvenance(new Date('2026-12-03T14:59:00+08:00'), DATE)).toBe('post_hoc')
    expect(clipProvenance(new Date('2026-12-03T09:00:00+08:00'), DATE)).toBe('pre_session')
    expect(clipProvenance(new Date('2026-12-02T22:00:00+08:00'), DATE)).toBe('pre_session')
  })

  it('engineShaOf and paramsShaOf are stable and content-addressed', () => {
    const engineDir = join(process.cwd(), 'packages', 'engine', 'src')
    const first = engineShaOf(engineDir)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(engineShaOf(engineDir)).toBe(first)
    expect(engineShaOf(join(root, 'nope'))).toBe('engine-src-missing')
    const configPath = join(process.cwd(), 'config', 'psychology.json')
    expect(paramsShaOf(configPath)).toMatch(/^[0-9a-f]{64}$/)
    expect(paramsShaOf(join(root, 'nope'))).toMatch(/^[0-9a-f]{64}$/)
  })

  it('parseArgs accepts the documented flags and rejects junk', () => {
    expect(parseArgs(['--date', DATE])).toMatchObject({ date: DATE, snapshotRoot: 'data/snapshots', store: '.aby-runs', out: 'forecasts', seed: 42, refresh: true })
    expect(parseArgs(['--date', DATE, '--store', '/tmp/x/runs', '--out', '/tmp/x/fc', '--no-refresh']))
      .toMatchObject({ store: '/tmp/x/runs', out: '/tmp/x/fc', refresh: false })
    expect(() => parseArgs(['--nope'])).toThrow(/未知参数/)
    expect(() => parseArgs(['--date'])).toThrow(/需要一个值/)
  })
})