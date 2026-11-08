import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FutureDataError } from '@aby/contracts'
import { createMarketSnapshot, loadSnapshot, makeFixtureBundle, writeSnapshot } from './index.ts'

describe('snapshot pipeline', () => {
  it('writes a manifest with checksums, reloads it, and enforces as-of visibility', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-snapshot-'))
    try {
      const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
      expect(bundle.baselineBars).toHaveLength(48)
      expect(bundle.sealedBars).toHaveLength(48)
      const written = writeSnapshot(dir, bundle)
      expect(written.manifest.snapshotId).toMatch(/^sha256:[a-f0-9]{64}$/)
      expect(written.manifest.files.every((file) => /^[a-f0-9]{64}$/.test(file.sha256))).toBe(true)
      expect(written.manifest.readiness.market.state).toBe('ready')
      expect(existsSync(join(dir, 'checksums.sha256'))).toBe(true)

      const loaded = loadSnapshot(dir)
      expect(loaded.manifest.snapshotId).toBe(written.manifest.snapshotId)
      expect(loaded.baselineBars).toHaveLength(48)
      const snapshot = createMarketSnapshot(loaded)

      const beforeOpen = snapshot.slice('2026-01-06T09:30:00+08:00', 0)
      expect(beforeOpen.news.some((item) => item.newsId === 'n3')).toBe(false)
      expect(beforeOpen.news.some((item) => item.newsId === 'n1')).toBe(true)
      expect(beforeOpen.audit.rejectedFutureRecords).toBeGreaterThan(0)
      const beforePcf = snapshot.slice('2026-01-06T08:00:00+08:00', 0)
      expect(beforePcf.pcf).toBeUndefined()

      const afterClose = snapshot.slice('2026-01-06T15:00:00+08:00', 47)
      expect(afterClose.news.some((item) => item.newsId === 'n3')).toBe(true)
      expect(afterClose.news.some((item) => item.newsId === 'n4')).toBe(true)
      expect(afterClose.bars5m.status).toBe('present')
      expect(afterClose.bars5m.status === 'present' ? afterClose.bars5m.value.length : 0).toBe(48)

      writeFileSync(join(dir, 'stream/news.jsonl'), '\n', 'utf8')
      expect(() => loadSnapshot(dir)).toThrow(/checksum mismatch/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps missing data explicit instead of filling zero', () => {
    const bundle = makeFixtureBundle()
    const snapshot = createMarketSnapshot(bundle)
    const early = snapshot.slice('2026-01-05T09:00:00+08:00', 0)
    expect(early.social.status).toBe('missing')
    expect(early.fundFlow.status).toBe('missing')
    expect(early.readiness.sentiment.state).toBe('ready')
  })

  it('throws FutureData at pre-open, intraday and close for records after asOf', () => {
    const snapshot = createMarketSnapshot(makeFixtureBundle())
    const future = { availableAt: '2026-01-06T16:00:00+08:00' }
    for (const asOf of ['2026-01-06T09:00:00+08:00', '2026-01-06T10:30:00+08:00', '2026-01-06T15:00:00+08:00']) {
      expect(() => snapshot.readVisible(future, asOf)).toThrow(FutureDataError)
    }
    const visible = { availableAt: '2026-01-06T13:40:00+08:00' }
    expect(snapshot.readVisible(visible, '2026-01-06T13:40:00+08:00')).toBe(visible)
    expect(() => snapshot.readVisible(visible, '2026-01-06T10:30:00+08:00')).toThrow(FutureDataError)
  })

  it('does not fabricate a prior close when the baseline is empty', () => {
    const bundle = makeFixtureBundle()
    const snapshot = createMarketSnapshot({ ...bundle, baselineBars: [], baselineDaily: [] })
    expect(snapshot.slice('2026-01-06T09:00:00+08:00', 0).priorClose).toBe(0)
  })

  it('labels every view channel with the mark the records actually carry', () => {
    const bundle = makeFixtureBundle()
    const asOf = '2026-01-06T15:00:00+08:00'
    const fixtureView = createMarketSnapshot(bundle).slice(asOf, 47)
    if (fixtureView.bars5m.status !== 'present') throw new Error('fixture bars should be present')
    expect(fixtureView.bars5m.source).toBe('simulated')
    expect(fixtureView.bars5m.origin).toBe('fixture')

    // The same bytes written by a live refresh must not keep claiming to be simulated.
    const live = {
      ...bundle,
      manifest: { ...bundle.manifest, fixture: undefined },
      baselineBars: bundle.baselineBars.map((bar) => ({ ...bar, sourceMark: 'real' as const })),
      nav: bundle.nav ? { ...bundle.nav, sourceMark: 'real' as const } : bundle.nav,
    }
    const view = createMarketSnapshot(live).slice(asOf, 47)
    if (view.bars5m.status !== 'present' || view.nav?.status !== 'present') {
      throw new Error('live channels should stay present')
    }
    expect(view.bars5m.source).toBe('real')
    expect(view.bars5m.origin).toBe('aby_data')
    expect(view.nav.source).toBe('real')
    if (view.pcf?.status === 'present') expect(view.pcf.source).toBe(bundle.pcf?.sourceMark)
    if (view.holdings.status === 'present') expect(view.holdings.source).toBe('proxy')
  })

  it('reproduces the same snapshot id for identical fixture inputs', () => {
    const first = mkdtempSync(join(tmpdir(), 'aby-snapshot-gold-a-'))
    const second = mkdtempSync(join(tmpdir(), 'aby-snapshot-gold-b-'))
    try {
      const a = writeSnapshot(first, makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 }))
      const b = writeSnapshot(second, makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 }))
      expect(a.manifest.snapshotId).toBe(b.manifest.snapshotId)
      expect(a.manifest.checksum).toBe(b.manifest.checksum)
    } finally {
      rmSync(first, { recursive: true, force: true })
      rmSync(second, { recursive: true, force: true })
    }
  })
})
