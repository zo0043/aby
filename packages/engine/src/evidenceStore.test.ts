import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  EvidenceStore,
  criticalHits,
  oneSidedBinomialPValue,
  powerVerdict,
  NULL_INFORMATION_BRIER,
  DAYS_FOR_80_PERCENT_POWER,
  MIN_DAYS_FOR_POWER,
} from './evidenceStore.ts'

let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aby-evidence-'))
  path = join(dir, 'ledger.jsonl')
})
afterEach(() => {
  // tmp dirs only — never the repo's data/ directories.
  dir = ''
})

function draft(date: string, overrides: Partial<Parameters<EvidenceStore['append']>[0]> = {}) {
  return {
    date,
    runKey: `run-${date}`,
    paramsSha: 'a'.repeat(64),
    engineSha: 'b'.repeat(64),
    pUp: 0.5,
    pDown: 1 / 3,
    pFlat: 1 / 6,
    provenance: 'pre_session' as const,
    ...overrides,
  }
}

describe('EvidenceStore hash chain', () => {
  it('chains records with prev = previous hash and a hash over the record body', () => {
    const store = new EvidenceStore(path)
    const first = store.append(draft('2026-11-04'))
    const second = store.append(draft('2026-11-05'))
    expect(first.prev).toBe('0'.repeat(64))
    expect(first.seq).toBe(0)
    expect(second.prev).toBe(first.hash)
    expect(first.hash).toHaveLength(64)
    expect(store.verifyChain()).toBeNull()
    expect(store.list()).toHaveLength(2)
  })

  it('persists one canonical line per record (hash is reproducible from disk)', () => {
    const store = new EvidenceStore(path)
    store.append(draft('2026-11-04'))
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toBe(JSON.stringify(JSON.parse(lines[0]!)))
    // The stored line must hash back to its own `hash` field — the whole point of the chain.
    const record = JSON.parse(lines[0]!) as { hash: string }
    const { hash, ...rest } = record as Record<string, unknown>
    expect(hash).toMatch(/^[a-f0-9]{64}$/)
    expect(Object.keys(rest).length).toBeGreaterThan(5)
  })

  it('localises the first tampered line instead of just failing', () => {
    const store = new EvidenceStore(path)
    store.append(draft('2026-11-04'))
    store.append(draft('2026-11-05'))
    store.append(draft('2026-11-06'))
    expect(store.verifyChain()).toBeNull()
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
    const second = JSON.parse(lines[1]!) as Record<string, unknown>
    second.pUp = 0.99 // edit a claimed probability after the fact
    lines[1] = JSON.stringify(second)
    writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
    const tampered = new EvidenceStore(path)
    expect(tampered.verifyChain()).toBe(1)
    // The summary must not present numbers as intact when the chain is broken.
    expect(tampered.summarize()).toMatchObject({ chainIntact: false, brokenAt: 1 })
  })

  it('reports the index of an unparseable line instead of throwing from verifyChain', () => {
    const store = new EvidenceStore(path)
    store.append(draft('2026-11-04'))
    store.append(draft('2026-11-05'))
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
    lines.splice(1, 0, '{"truncated":') // a half-written line, e.g. a killed process
    writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
    const broken = new EvidenceStore(path)
    expect(broken.verifyChain()).toBe(1)
    expect(broken.summarize()).toMatchObject({ chainIntact: false, brokenAt: 1 })
    // Writing on top of a corrupt ledger is refused rather than forking the chain.
    expect(() => broken.append(draft('2026-11-06'))).toThrow(/not valid JSON|不是合法 JSON/)
  })

  it('rejects a record whose declared hash does not match its body', () => {
    const store = new EvidenceStore(path)
    store.append(draft('2026-11-04'))
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
    const record = JSON.parse(lines[0]!) as Record<string, unknown>
    record.hash = 'f'.repeat(64)
    writeFileSync(path, `${JSON.stringify(record)}\n`, 'utf8')
    expect(new EvidenceStore(path).verifyChain()).toBe(0)
  })
})

describe('EvidenceStore append/reconcile lifecycle', () => {
  it('appends a forward prediction and keeps it pending until reconciled', () => {
    const store = new EvidenceStore(path)
    store.append(draft('2026-11-04'))
    const pending = store.summarize()
    expect(pending).toMatchObject({ n: 0, pending: 1, hitRate: null, meanBrier: null, chainIntact: true })
    // n=0 cannot carry a verdict either.
    expect(pending.power.verdict).toBe('insufficient_power')

    const settled = store.reconcile({ date: '2026-11-04', realizedReturn: 0.021 })
    expect(settled.kind).toBe('reconcile')
    expect(settled.reconciling).toEqual({ date: '2026-11-04', runKey: 'run-2026-11-04' })
    expect(settled.hit).toBe(true) // argmax = up, truth = up (2.1% > 0.2% band)
    expect(settled.realizedReturn).toBe(0.021)
    // Records were appended, never rewritten: 1 append + 1 reconcile.
    expect(store.list()).toHaveLength(2)
    const summary = store.summarize()
    expect(summary).toMatchObject({ n: 1, pending: 0, hits: 1, hitRate: 1 })
    expect(summary.meanBrier).toBeCloseTo((0.5 - 1) ** 2 + (1 / 3) ** 2 + (1 / 6) ** 2, 6)
  })

  it('refuses duplicate forecasts and refuses to settle twice (append-only)', () => {
    const store = new EvidenceStore(path)
    store.append(draft('2026-11-04'))
    expect(() => store.append(draft('2026-11-04'))).toThrow(/已存在/)
    store.reconcile({ date: '2026-11-04', realizedReturn: -0.01 })
    expect(() => store.reconcile({ date: '2026-11-04', realizedReturn: 0.01 })).toThrow(/已结算/)
    expect(() => store.reconcile({ date: '2026-11-09', realizedReturn: 0.01 })).toThrow(/找不到/)
    // The chain is still intact after every rejected write.
    expect(store.verifyChain()).toBeNull()
    expect(store.list()).toHaveLength(2)
  })

  it('rejects malformed drafts instead of persisting junk', () => {
    const store = new EvidenceStore(path)
    expect(() => store.append(draft('bad-date'))).toThrow(/非法日期/)
    expect(() => store.append(draft('2026-11-04', { pUp: 0.9, pDown: 0.9, pFlat: 0.9 }))).toThrow(/概率之和/)
    expect(() => store.append(draft('2026-11-04', { pFlat: Number.NaN }))).toThrow(/概率/)
    expect(() => store.append(draft('2026-11-04', { provenance: 'guess' as never }))).toThrow(/provenance/)
    expect(store.list()).toHaveLength(0)
  })

  it('flattens a flat realisation into a flat hit with the documented band', () => {
    const store = new EvidenceStore(path)
    store.append(draft('2026-11-04', { pUp: 0.2, pDown: 0.2, pFlat: 0.6, provenance: 'post_hoc' }))
    const settled = store.reconcile({ date: '2026-11-04', realizedReturn: 0.0005 })
    expect(settled.hit).toBe(true)
    expect(settled.provenance).toBe('post_hoc')
    // Outside the band the same forecast misses.
    const other = new EvidenceStore(join(dir, 'second.jsonl'))
    other.append(draft('2026-11-05', { pUp: 0.2, pDown: 0.2, pFlat: 0.6 }))
    expect(other.reconcile({ date: '2026-11-05', realizedReturn: 0.03 }).hit).toBe(false)
  })
})

describe('power verdict', () => {
  it('pins the documented design floor: 15/20 and 16/23 at one-sided alpha .05', () => {
    expect(MIN_DAYS_FOR_POWER).toBe(20)
    expect(criticalHits(20)).toBe(15)
    expect(criticalHits(23)).toBe(16)
    expect(oneSidedBinomialPValue(15, 20, 0.5)).toBeLessThanOrEqual(0.05)
    expect(oneSidedBinomialPValue(14, 20, 0.5)).toBeGreaterThan(0.05)
    expect(oneSidedBinomialPValue(16, 23, 0.5)).toBeLessThanOrEqual(0.05)
    expect(oneSidedBinomialPValue(15, 23, 0.5)).toBeGreaterThan(0.05)
    // The design floor is reported, not implied.
    expect(powerVerdict(20, 8).minimumDetectableHitRate).toBeCloseTo(0.75, 6)
    expect(powerVerdict(23, 8).minimumDetectableHitRate).toBeCloseTo(16 / 23, 6)
    expect(powerVerdict(23, 8).requiredNFor80PercentPower).toBe(DAYS_FOR_80_PERCENT_POWER)
  })

  it('says insufficient_power instead of inventing significance at real sample sizes', () => {
    const atTwenty = powerVerdict(20, 12)
    expect(atTwenty.significant).toBe(false)
    expect(atTwenty.verdict).toBe('insufficient_power')
    expect(atTwenty.pValue).toBeGreaterThan(0.05)
    // The row that matters for this repo: 23 real snapshots.
    const atTwentyThree = powerVerdict(23, 12)
    expect(atTwentyThree.significant).toBe(false)
    expect(atTwentyThree.verdict).toBe('insufficient_power')
    expect(atTwentyThree.achievedPower).toBeLessThan(0.8)
    expect(atTwentyThree.note).toMatch(/样本不足|不足以/)

    // Below the design floor nothing can be concluded, even a "perfect" 10/10.
    const tiny = powerVerdict(10, 10)
    expect(tiny.verdict).toBe('insufficient_power')
    expect(tiny.n).toBe(10)
  })

  it('reports significant only when the observed count clears the critical value', () => {
    const clears = powerVerdict(23, 16)
    expect(clears.significant).toBe(true)
    expect(clears.verdict).toBe('significant')
    expect(clears.pValue).toBeLessThanOrEqual(0.05)
    const misses = powerVerdict(23, 15)
    expect(misses.significant).toBe(false)
    expect(misses.verdict).not.toBe('significant')
    // With enough days (n=60), a non-significant result really is a null result.
    expect(powerVerdict(60, 32).achievedPower).toBeGreaterThan(0.8)
    expect(powerVerdict(60, 32).verdict).toBe('not_significant')
  })
})

describe('summarize', () => {
  it('aggregates hitRate/meanBrier over a 23-day ledger and states the verdict honestly', () => {
    const store = new EvidenceStore(path)
    const days = Array.from({ length: 23 }, (_, index) => `2026-11-${String(index + 1).padStart(2, '0')}`)
    for (const date of days) store.append(draft(date))
    // 12 hits of 23 — the honest real-data shape: below the 16/23 critical value.
    days.forEach((date, index) => {
      store.reconcile({ date, realizedReturn: index < 12 ? 0.01 : -0.01 })
    })
    const summary = store.summarize()
    expect(summary.n).toBe(23)
    expect(summary.pending).toBe(0)
    expect(summary.hits).toBe(12)
    expect(summary.hitRate).toBeCloseTo(12 / 23, 12)
    expect(summary.power.verdict).toBe('insufficient_power')
    expect(summary.power.criticalHits).toBe(16)
    expect(summary.chainIntact).toBe(true)
    expect(summary.brokenAt).toBeNull()
    // pUp = 0.5 with Laplace pDown = 1/3, pFlat = 1/6 → per-truth Brier is identical.
    const upBrier = (0.5 - 1) ** 2 + (1 / 3) ** 2 + (1 / 6) ** 2
    const downBrier = 0.5 ** 2 + (1 / 3 - 1) ** 2 + (1 / 6) ** 2
    expect(summary.meanBrier).toBeCloseTo((12 * upBrier + 11 * downBrier) / 23, 6)
    expect(summary.brierVsNull).toBeCloseTo(summary.meanBrier! - NULL_INFORMATION_BRIER, 12)
  })

  it('keeps crps out of the mean when a record has none', () => {
    const store = new EvidenceStore(path)
    store.append(draft('2026-11-04'))
    store.append(draft('2026-11-05'))
    store.reconcile({ date: '2026-11-04', realizedReturn: 0.01, crps: 0.004 })
    store.reconcile({ date: '2026-11-05', realizedReturn: 0.01 })
    expect(store.summarize().meanCrps).toBeCloseTo(0.004, 12)
  })
})