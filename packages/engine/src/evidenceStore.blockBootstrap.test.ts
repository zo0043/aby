import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { EvidenceStore, MIN_EFFECTIVE_DAYS } from './evidenceStore.ts'
import { autocorrelation } from './blockBootstrap.ts'

/**
 * The block-bootstrap verdict is the accept gate's decision input, so these tests are about
 * the gate's *failure modes* — specifically that it never reads better than an iid binomial.
 *
 * Kept in its own file (rather than appended to evidenceStore.test.ts) so the ledger/power
 * tests and the dependence-correction tests can evolve without colliding.
 */

let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aby-evidence-bb-'))
  path = join(dir, 'ledger.jsonl')
})

function draft(date: string) {
  return {
    date,
    runKey: `run-${date}`,
    paramsSha: 'a'.repeat(64),
    engineSha: 'b'.repeat(64),
    pUp: 0.5,
    pDown: 1 / 3,
    pFlat: 1 / 6,
    provenance: 'pre_session' as const,
  }
}

/** ISO date `offset` days after 2026-01-05 (arbitrary but stable, and always valid). */
function dayAt(offset: number): string {
  const date = new Date(Date.UTC(2026, 0, 5))
  date.setUTCDate(date.getUTCDate() + offset)
  return date.toISOString().slice(0, 10)
}

/**
 * Build a ledger whose hit/miss pattern is exactly `hits`.
 *
 * `reconcile` is the only writer of `hit`, and it derives the flag from the probabilities vs
 * the realised direction, so the pattern is driven by the outcome: bet 0.8 on 'up', then
 * realise up (hit) or down (miss). This exercises the real scoring path rather than stubbing it.
 */
function ledgerWithHits(hits: boolean[]): EvidenceStore {
  const store = new EvidenceStore(path, { now: () => '2026-01-01T00:00:00.000Z' })
  hits.forEach((hit, index) => {
    const date = dayAt(index)
    store.append({ ...draft(date), pUp: 0.8, pDown: 0.1, pFlat: 0.1 })
    store.reconcile({ date, realizedReturn: hit ? 0.01 : -0.01 })
  })
  return store
}

describe('summary exposes one authoritative verdict', () => {
  it('keeps the binomial as reference and marks the block bootstrap authoritative', () => {
    const store = ledgerWithHits([true, false, true, false, true, false, true, false, true, false,
      true, false, true, false, true, false, true, false, true, false, true, false, true])
    const summary = store.summarize()
    expect(summary.power.verdict).toBeDefined()
    expect(summary.blockBootstrap.authoritative).toBe(true)
    expect(summary.blockBootstrap.series).toBe('hit_indicator')
    expect(summary.authoritativeVerdict).toBe(summary.blockBootstrap.verdict)
    expect(summary.blockBootstrap.n).toBe(23)
  })

  it('reports insufficient_power for an empty ledger rather than a default pass', () => {
    const summary = new EvidenceStore(path).summarize()
    expect(summary.n).toBe(0)
    expect(summary.blockBootstrap.verdict).toBe('insufficient_power')
    expect(summary.authoritativeVerdict).toBe('insufficient_power')
    expect(Number.isNaN(summary.blockBootstrap.observed)).toBe(true)
  })

  it('is deterministic: two reads of the same ledger agree exactly', () => {
    const store = ledgerWithHits([true, true, false, true, false, false, true, true, false, true,
      false, true, false, false, true, false, true, true, false, false, true, false, true])
    const first = store.summarize().blockBootstrap
    const second = store.summarize().blockBootstrap
    expect(second.lower).toBe(first.lower)
    expect(second.upper).toBe(first.upper)
    expect(second.nEff).toBe(first.nEff)
    expect(second.note).toBe(first.note)
  })
})

describe('the block verdict never reads better than the binomial (anti-optimism)', () => {
  // THE KEY PROPERTY. 16/23 hits clears the exact one-sided binomial at alpha=.05
  // (P(X>=16 | n=23, p=.5) = 0.0466). If those 16 hits arrive as one consecutive run — the
  // maximally serially dependent arrangement — they carry far less independent information
  // than 16 scattered hits, and the block verdict must refuse to call it significant.
  it('refuses significance for 16/23 hits arriving as a single clustered run', () => {
    const clustered = [
      ...Array.from({ length: 16 }, () => true),
      ...Array.from({ length: 7 }, () => false),
    ]
    const store = ledgerWithHits(clustered)
    const summary = store.summarize()

    // The iid binomial — the reference — does clear alpha on this arrangement.
    expect(summary.n).toBe(23)
    expect(summary.hits).toBe(16)
    expect(summary.power.pValue!).toBeLessThan(0.05)

    // The authoritative verdict must not. High positive AC1 shrinks the effective sample
    // below the design floor, so the interval is far too wide to exclude the coin flip.
    expect(autocorrelation(clustered.map((hit) => (hit ? 1 : 0)), 1)).toBeGreaterThan(0.3)
    expect(summary.blockBootstrap.acf1).toBeGreaterThan(0.3)
    expect(summary.blockBootstrap.nEff).toBeLessThan(23)
    expect(summary.authoritativeVerdict).not.toBe('significant')
    expect(summary.blockBootstrap.excludesNull).toBe(false)
  })

  it('never reports significant while the effective sample is below the floor', () => {
    const store = ledgerWithHits([
      ...Array.from({ length: 14 }, () => true),
      ...Array.from({ length: 4 }, () => false),
    ])
    const summary = store.summarize()
    // n = 18 nominal, and the clustered arrangement only makes nEff lower.
    expect(summary.n).toBe(18)
    expect(summary.blockBootstrap.nEff).toBeLessThan(MIN_EFFECTIVE_DAYS)
    expect(summary.authoritativeVerdict).toBe('insufficient_power')
    expect(summary.blockBootstrap.note).toContain('不足以')
  })

  it('caps the effective sample at the nominal n (negative dependence earns nothing)', () => {
    // A perfectly alternating hit pattern is maximally negatively autocorrelated: an iid model
    // would (correctly, in principle) gain information from it. The verdict must not spend that
    // gain, because a 23-point rho estimate cannot be trusted to license optimism.
    const alternating = Array.from({ length: 24 }, (_, index) => index % 2 === 0)
    const summary = ledgerWithHits(alternating).summarize()
    expect(summary.blockBootstrap.nEff).toBeLessThanOrEqual(summary.n)
    expect(summary.blockBootstrap.inflation).toBeGreaterThanOrEqual(1)
  })

  it('does allow significance when the data are genuinely strong and reasonably independent', () => {
    // 85% hit rate over 200 alternating days: a real, well-powered improvement. If the gate
    // could never say "significant" it would be useless, not conservative.
    const strong = Array.from({ length: 200 }, (_, index) => (index % 7 === 0 ? false : true))
    const summary = ledgerWithHits(strong).summarize()
    expect(summary.n).toBe(200)
    expect(summary.blockBootstrap.nEff).toBeGreaterThan(MIN_EFFECTIVE_DAYS)
    expect(summary.blockBootstrap.excludesNull).toBe(true)
    expect(summary.authoritativeVerdict).toBe('significant')
  })
})

describe('verdict shape', () => {
  it('reports the measured autocorrelation, block length and interval it actually used', () => {
    const summary = ledgerWithHits(Array.from({ length: 40 }, (_, index) => index % 3 !== 0)).summarize()
    const verdict = summary.blockBootstrap
    expect(verdict.blockMean).toBeGreaterThanOrEqual(1)
    expect(verdict.level).toBe(0.95)
    expect(verdict.nullValue).toBe(0.5)
    expect(verdict.lower).toBeLessThanOrEqual(verdict.upper)
    expect(verdict.observed).toBeCloseTo(summary.hitRate!, 6)
    expect(verdict.inflation).toBeGreaterThanOrEqual(1)
    expect(verdict.note.length).toBeGreaterThan(0)
  })

  it('orders days chronologically before measuring autocorrelation', () => {
    // Append out of order; the verdict must still see the chronological sequence.
    const store = new EvidenceStore(path, { now: () => '2026-01-01T00:00:00.000Z' })
    const days = ['2026-04-03', '2026-04-01', '2026-04-02']
    for (const date of days) {
      store.append(draft(date))
      store.reconcile({ date, realizedReturn: 0.01 })
    }
    const summary = store.summarize()
    expect(summary.n).toBe(3)
    expect(summary.blockBootstrap.verdict).toBe('insufficient_power')
  })
})
