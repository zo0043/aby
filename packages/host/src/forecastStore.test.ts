import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ForecastStore, PRE_SESSION_CUTOFF, isScorable, resolveProvenance, shanghaiClock } from './forecastStore.ts'

const PAYLOAD = {
  runId: 'run-a',
  date: '2026-12-03',
  model: {
    pUp: 1 / 6,
    pDown: 4 / 6,
    pFlat: 1 / 6,
    quantiles: { p10: -0.02, p50: -0.0123, p90: -0.004 },
    iterations: 576,
  },
}

describe('forecast freeze store', () => {
  it('freezes the first forecast as canonical and never overwrites it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-'))
    try {
      const store = new ForecastStore(dir)
      const first = store.freeze('2026-11-17', 'run-a', { pDown: 0.667 })
      expect(first.frozenAt).toBeTruthy()
      expect(first.contentHash).toBeTruthy()
      const originalBytes = readFileSync(join(dir, '2026-11-17', 'preopen-forecast.json'), 'utf-8')
      // 第二次冻结必须写新文件，canonical 保持原样
      store.freeze('2026-11-17', 'run-b', { pDown: 0.9 })
      expect(readFileSync(join(dir, '2026-11-17', 'preopen-forecast.json'), 'utf-8')).toBe(originalBytes)
      expect(existsSync(join(dir, '2026-11-17', 'preopen-forecast.run-b.json'))).toBe(true)
      const canonical = store.first('2026-11-17')
      expect(canonical?.runId).toBe('run-a')
      expect(canonical?.payload).toEqual({ pDown: 0.667 })
      expect(store.list('2026-11-17')).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('never installs a counterfactual as the canonical forecast for a day', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-branch-'))
    try {
      const store = new ForecastStore(dir)
      const date = '2026-12-03'
      const options = { branchId: 'B1' }
      const branch = store.freeze(date, 'run-a', { pDown: 0.9 }, options)
      expect(store.first(date)).toBeUndefined()
      expect(store.unreconciledDates()).toEqual([])
      const baseline = store.freeze(date, 'run-a', { pDown: 0.1 })
      expect(store.first(date)).toEqual(baseline)
      expect(store.list(date)).toEqual([baseline])
      expect(branch.forecastId).not.toBe(baseline.forecastId)
      expect(new ForecastStore(dir).freeze(date, 'run-a', { pDown: 0.5 }, options)).toEqual(branch)
      expect(store.first(date)).toEqual(baseline)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps branch-ambiguous archives readable without reusing or overwriting their bytes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-ambiguous-'))
    try {
      const store = new ForecastStore(dir)
      const date = '2026-12-03'
      store.freeze(date, 'run-a', PAYLOAD)
      store.freezeBeliefCurve(date, 'run-a', [])
      const archive = new Map<string, string>()
      for (const file of ['preopen-forecast.json', 'belief-curve.json']) {
        const path = join(dir, date, file)
        const record = JSON.parse(readFileSync(path, 'utf8'))
        delete record.branchId
        if (file === 'preopen-forecast.json') record.forecastId = 'fc-2026-12-03-1c0b84be3281'
        const bytes = JSON.stringify(record)
        writeFileSync(path, bytes)
        archive.set(path, bytes)
      }

      expect(store.first(date)?.payload).toEqual(PAYLOAD)
      expect(store.beliefCurve(date, 'run-a')?.snapshots).toEqual([])
      expect(store.beliefCurve(date, 'run-a', 'baseline')).toBeUndefined()
      expect(store.beliefCurve(date, 'run-a', 'B1')).toBeUndefined()

      const fresh = store.freeze(date, 'run-a', { pDown: 0.1 })
      const freshCurve = store.freezeBeliefCurve(date, 'run-a', [], 'baseline')
      const reloaded = new ForecastStore(dir)
      expect(reloaded.freeze(date, 'run-a', { pDown: 0.5 })).toEqual(fresh)
      expect(reloaded.beliefCurve(date, 'run-a', 'baseline')).toEqual(freshCurve)
      expect(reloaded.first(date)?.forecastId).not.toBe(fresh.forecastId)
      for (const [path, bytes] of archive) expect(readFileSync(path, 'utf8')).toBe(bytes)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses to settle an edited frozen payload under its original hash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-edited-'))
    try {
      const store = new ForecastStore(dir)
      const date = '2026-12-03'
      const { forecastId } = store.freeze(date, 'run-a', PAYLOAD)
      const path = join(dir, date, 'preopen-forecast.json')
      const edited = JSON.parse(readFileSync(path, 'utf8'))
      edited.payload.model.pUp = 4 / 6
      edited.payload.model.pDown = 1 / 6
      writeFileSync(path, JSON.stringify(edited))

      expect(() => store.reconcile(date, { forecastId, realizedReturn: 0.01, flatBand: 0.002 })).toThrow()
      expect(store.readReconciliation(date)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not reuse an edited belief curve under its original hash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-belief-edited-'))
    try {
      const store = new ForecastStore(dir)
      const date = '2026-12-03'
      store.freezeBeliefCurve(date, 'run-a', [])
      const path = join(dir, date, 'belief-curve.json')
      const edited = JSON.parse(readFileSync(path, 'utf8'))
      edited.snapshots.push({ tick: 0 })
      writeFileSync(path, JSON.stringify(edited))

      expect(store.beliefCurve(date, 'run-a', 'baseline')).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns undefined for days without a forecast', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-'))
    try {
      const store = new ForecastStore(dir)
      expect(store.first('2026-01-01')).toBeUndefined()
      expect(store.list('2026-01-01')).toEqual([])
      expect(store.unreconciledDates()).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // ── T1.4: provenance ───────────────────────────────────────────────────────
  it('T1.4: classifies a freeze before 09:15 on the replay date as pre_session', () => {
    // 2026-12-03 09:14 Shanghai == 01:14Z
    const at = new Date('2026-12-03T01:14:00Z')
    expect(shanghaiClock(at)).toEqual({ date: '2026-12-03', time: '09:14' })
    expect(resolveProvenance({ frozenAt: at.toISOString(), replayDate: '2026-12-03' })).toBe('pre_session')
    expect(isScorable('pre_session')).toBe(true)
  })

  it('T1.4: classifies the audit\'s real 19:43-22:15 freeze times as post_hoc, not pre-open', () => {
    // The audit found stored "pre-open" forecasts written at 19:43-22:15 Shanghai.
    for (const local of ['19:43', '22:15']) {
      const at = new Date(`${'2026-11-17'}T${local}:00+08:00`)
      expect(resolveProvenance({ frozenAt: at.toISOString(), replayDate: '2026-11-17' })).toBe('post_hoc')
    }
    // Exactly at the cut-off is already too late.
    const atCutoff = new Date(`${'2026-12-03'}T${PRE_SESSION_CUTOFF}:00+08:00`)
    expect(resolveProvenance({ frozenAt: atCutoff.toISOString(), replayDate: '2026-12-03' })).toBe('post_hoc')
    // Strictly before it is fine.
    const justBefore = new Date(`${'2026-12-03'}T09:14:59+08:00`)
    expect(resolveProvenance({ frozenAt: justBefore.toISOString(), replayDate: '2026-12-03' })).toBe('pre_session')
    expect(isScorable('post_hoc')).toBe(false)
  })

  it('T1.4: a freeze on an earlier date is a genuine forward forecast; a later date is not', () => {
    expect(resolveProvenance({ frozenAt: '2026-12-02T20:00:00+08:00', replayDate: '2026-12-03' })).toBe('pre_session')
    expect(resolveProvenance({ frozenAt: '2026-12-04T08:00:00+08:00', replayDate: '2026-12-03' })).toBe('post_hoc')
    expect(resolveProvenance({ frozenAt: 'not-a-date', replayDate: '2026-12-03' })).toBe('unmarked')
  })

  it('T1.4: persists the tag on the frozen record and derives it when absent (legacy artifacts)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-prov-'))
    try {
      const store = new ForecastStore(dir)
      const record = store.freeze('2026-12-03', 'run-a', PAYLOAD, { now: () => new Date('2026-12-03T00:30:00Z') })
      expect(record.provenance).toBe('pre_session')
      const onDisk = JSON.parse(readFileSync(join(dir, '2026-12-03', 'preopen-forecast.json'), 'utf8')) as { provenance?: string }
      expect(onDisk.provenance).toBe('pre_session')

      // A record written before this field existed: provenance absent on disk.
      const legacyDir = mkdtempSync(join(tmpdir(), 'aby-forecast-legacy-'))
      try {
        const legacyStore = new ForecastStore(legacyDir)
        legacyStore.freeze('2026-12-03', 'run-a', PAYLOAD)
        const path = join(legacyDir, '2026-12-03', 'preopen-forecast.json')
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
        delete parsed.provenance
        // Re-stamp frozenAt to the audit's post-close time so the derivation is exercised.
        parsed.frozenAt = '2026-12-03T14:15:00Z' // 22:15 Shanghai
        writeFileSync(path, JSON.stringify(parsed, null, 1), 'utf8')
        expect(legacyStore.first('2026-12-03')?.provenance).toBe('post_hoc')
      } finally {
        rmSync(legacyDir, { recursive: true, force: true })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('T1.4: an explicit provenance argument wins over the clock classification', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-explicit-'))
    try {
      const store = new ForecastStore(dir)
      // Clock says post_hoc, caller declares pre_session: the stored tag is what counts
      // (the cycle only does this when it genuinely froze before the session).
      const record = store.freeze('2026-12-03', 'run-a', PAYLOAD, {
        provenance: 'pre_session',
        now: () => new Date('2026-12-03T12:00:00Z'),
      })
      expect(record.provenance).toBe('pre_session')
      expect(store.first('2026-12-03')?.provenance).toBe('pre_session')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // ── T1.3: reconciliation ───────────────────────────────────────────────────
  it('T1.3: reconciles against the realised outcome without rewriting the frozen payload', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-recon-'))
    try {
      const store = new ForecastStore(dir)
      const frozen = store.freeze('2026-12-03', 'run-a', PAYLOAD, { now: () => new Date('2026-12-03T01:00:00Z') })
      const forecastPath = join(dir, '2026-12-03', 'preopen-forecast.json')
      const bytesBefore = readFileSync(forecastPath, 'utf-8')

      const settlement = store.reconcile('2026-12-03', {
        forecastId: frozen.forecastId,
        realizedReturn: -0.005299927728258269,
        flatBand: 0.002,
        crps: 0.0123,
        now: () => new Date('2026-12-03T09:00:00Z'),
      })

      // The immutable forecast is byte-identical; the settlement lives beside it.
      expect(readFileSync(forecastPath, 'utf-8')).toBe(bytesBefore)
      expect(existsSync(join(dir, '2026-12-03', 'reconciliation.json'))).toBe(true)
      expect(existsSync(join(dir, '2026-12-03', 'reconciliation.json.tmp'))).toBe(false)

      // pDown (4/6) is the top class and the realised direction is down -> hit.
      expect(settlement.realizedDirection).toBe('down')
      expect(settlement.hit).toBe(true)
      expect(settlement.brier).toBeCloseTo((1 / 6 - 0) ** 2 + (4 / 6 - 1) ** 2 + (1 / 6 - 0) ** 2, 10)
      expect(settlement.magnitudeError).toBeCloseTo(-0.005299927728258269 - (-0.0123), 10)
      expect(settlement.crps).toBe(0.0123)
      expect(settlement.frozenContentHash).toBe(frozen.contentHash)
      expect(settlement.provenance).toBe('pre_session')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('T1.3: a miss is recorded as a miss under the flat band', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-miss-'))
    try {
      const store = new ForecastStore(dir)
      const frozen = store.freeze('2026-12-03', 'run-a', PAYLOAD, { now: () => new Date('2026-12-03T01:00:00Z') })
      // +0.5%: direction up, while the frozen top class is down.
      const settlement = store.reconcile('2026-12-03', { forecastId: frozen.forecastId, realizedReturn: 0.005, flatBand: 0.002 })
      expect(settlement.realizedDirection).toBe('up')
      expect(settlement.hit).toBe(false)
      // Inside the flat band the three-class truth is `flat`, which is neither up nor down.
      const flatDir = mkdtempSync(join(tmpdir(), 'aby-forecast-flat-'))
      try {
        const flatStore = new ForecastStore(flatDir)
        const flatFrozen = flatStore.freeze('2026-12-03', 'run-a', PAYLOAD, { now: () => new Date('2026-12-03T01:00:00Z') })
        const flat = flatStore.reconcile('2026-12-03', { forecastId: flatFrozen.forecastId, realizedReturn: 0.0005, flatBand: 0.002 })
        expect(flat.realizedDirection).toBe('flat')
        expect(flat.hit).toBe(false)
      } finally {
        rmSync(flatDir, { recursive: true, force: true })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('T1.3: refuses to settle a forecast that has no frozen payload yet', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-nofreeze-'))
    try {
      const store = new ForecastStore(dir)
      expect(() => store.reconcile('2026-12-03', { forecastId: 'fc-x', realizedReturn: 0.01, flatBand: 0.002 }))
        .toThrow(/没有已冻结的预测/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('T1.3: refuses a mismatched forecastId and a changed settlement', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-refuse-'))
    try {
      const store = new ForecastStore(dir)
      const frozen = store.freeze('2026-12-03', 'run-a', PAYLOAD, { now: () => new Date('2026-12-03T01:00:00Z') })
      expect(() => store.reconcile('2026-12-03', { forecastId: 'fc-other', realizedReturn: 0.01, flatBand: 0.002 }))
        .toThrow(/forecastId 不匹配/)
      expect(() => store.reconcile('2026-12-03', { forecastId: frozen.forecastId, realizedReturn: Number.NaN, flatBand: 0.002 }))
        .toThrow(/有限数/)

      const first = store.reconcile('2026-12-03', { forecastId: frozen.forecastId, realizedReturn: 0.01, flatBand: 0.002 })
      // Idempotent replay of the SAME settlement returns the stored record.
      expect(store.reconcile('2026-12-03', { forecastId: frozen.forecastId, realizedReturn: 0.01, flatBand: 0.002 })).toEqual(first)
      // A different truth for an already-settled day is refused, not silently applied.
      expect(() => store.reconcile('2026-12-03', { forecastId: frozen.forecastId, realizedReturn: -0.02, flatBand: 0.002 }))
        .toThrow(/已结算且结果不同/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('T1.3: unreconciledDates lists frozen-but-unsettled days only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-pending-'))
    try {
      const store = new ForecastStore(dir)
      const a = store.freeze('2026-12-01', 'run-a', PAYLOAD, { now: () => new Date('2026-12-01T01:00:00Z') })
      store.freeze('2026-12-02', 'run-b', PAYLOAD, { now: () => new Date('2026-12-02T01:00:00Z') })
      expect(store.unreconciledDates()).toEqual(['2026-12-01', '2026-12-02'])
      store.reconcile('2026-12-01', { forecastId: a.forecastId, realizedReturn: 0.01, flatBand: 0.002 })
      expect(store.unreconciledDates()).toEqual(['2026-12-02'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('T1.3: list() ignores non-forecast neighbours such as belief-curve files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-forecast-list-'))
    try {
      const store = new ForecastStore(dir)
      store.freeze('2026-12-03', 'run-a', PAYLOAD, { now: () => new Date('2026-12-03T01:00:00Z') })
      store.freezeBeliefCurve('2026-12-03', 'run-a', [])
      const names = readdirSync(join(dir, '2026-12-03'))
      expect(names).toContain('belief-curve.json')
      // Only the two forecast files count; the belief curve must not inflate the list.
      expect(store.list('2026-12-03')).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})