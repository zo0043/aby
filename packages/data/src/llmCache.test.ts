import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileLlmCache } from './llmCache.ts'

describe('file LLM cache', () => {
  it('round-trips decisions and produces a stable digest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-cache-'))
    const path = join(dir, 'cache.jsonl')
    const cache = new FileLlmCache({ path, now: () => new Date('2026-01-06T16:00:00Z') })
    cache.set('key-a', { action: 'buy', qty: 100, reason: '看多', confidence: 0.6 })
    cache.set('key-b', { action: 'hold', qty: 0, reason: '观望', confidence: 0.4 })
    const digest = cache.digest()
    cache.save()
    const loaded = new FileLlmCache({ path })
    expect(loaded.size).toBe(2)
    expect(loaded.get('key-a')?.action).toBe('buy')
    expect(loaded.digest()).toBe(digest)
  })

  it('rejects a corrupted cache instead of silently skipping lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-cache-'))
    const path = join(dir, 'cache.jsonl')
    writeFileSync(path, '{not json}\n')
    expect(() => new FileLlmCache({ path })).toThrow(/corrupted/)
  })
})
