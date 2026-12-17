import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { keyFor, ResearchArtifactCache } from './artifacts.ts'

const identity = { kind: 'features', version: 'window/v2', dependencies: { source: 'hash-a', window: ['2026-01-05', '2026-01-06'], formula: { b: 2, a: 1 } } }

describe('research artifact cache', () => {
  let root: string
  let cache: ResearchArtifactCache

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'aby-research-cache-'))
    cache = new ResearchArtifactCache(root)
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  async function committedFile(): Promise<string> {
    const dir = join(root, 'research-artifacts-v1')
    const files = await readdir(dir)
    expect(files).toHaveLength(1)
    return join(dir, files[0]!)
  }

  it('keys unordered records canonically but invalidates changed dependencies, versions and stage', () => {
    expect(keyFor(identity)).toMatch(/^[a-f0-9]{64}$/)
    expect(keyFor({ ...identity, dependencies: { formula: { a: 1, b: 2 }, window: identity.dependencies.window, source: 'hash-a' } })).toBe(keyFor(identity))
    expect(keyFor({ ...identity, version: 'window/v3' })).not.toBe(keyFor(identity))
    expect(keyFor({ ...identity, kind: 'predictions' })).not.toBe(keyFor(identity))
    expect(keyFor({ ...identity, dependencies: { ...identity.dependencies, window: [...identity.dependencies.window].reverse() } })).not.toBe(keyFor(identity))
  })

  it('reuses a verified commit after reopening and misses on an input-version change', async () => {
    const miss = await cache.getOrCompute(identity, () => ({ features: [2, 3] }))
    expect(miss).toEqual({ hit: false, key: keyFor(identity), value: { features: [2, 3] } })
    const reopened = new ResearchArtifactCache(root)
    await expect(reopened.getOrCompute(identity, () => { throw new Error('recomputed a hit') })).resolves
      .toEqual({ ...miss, hit: true })
    await expect(reopened.read({ ...identity, version: 'window/v3' })).resolves.toBeUndefined()
  })

  it('coalesces concurrent same-key requests across instances and publishes only one commit', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const first = cache.getOrCompute(identity, async () => { await gate; return [42] })
    const second = new ResearchArtifactCache(root).getOrCompute(identity, () => {
      throw new Error('duplicate same-key computation')
    })
    release()
    const outcomes = await Promise.all([first, second])
    expect(outcomes.map(({ value }) => value)).toEqual([[42], [42]])
    await committedFile()
  })

  it('converges on one verified value across independently cancelable writers', async () => {
    const first = cache.getOrCompute(identity, () => [1], { signal: new AbortController().signal })
    const second = new ResearchArtifactCache(root).getOrCompute(identity, () => [2], { signal: new AbortController().signal })
    const [a, b] = await Promise.all([first, second])
    expect(a.value).toEqual(b.value)
    expect([a.hit, b.hit].filter(hit => !hit)).toHaveLength(1)
    await expect(cache.read(identity)).resolves.toMatchObject({ value: a.value, hit: true })
    await committedFile()
  })

  it.each(['tampered payload', 'tampered identity', 'wrong format', 'wrong key', 'truncated bytes'])('misses on %s and can publish a verified repair', async (damage) => {
    await cache.getOrCompute(identity, () => ({ features: [1] }))
    const path = await committedFile()
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    if (damage === 'tampered payload') parsed.value.features = [999]
    if (damage === 'tampered identity') parsed.identity.version = 'other'
    if (damage === 'wrong format') parsed.formatVersion = 0
    if (damage === 'wrong key') parsed.key = 'a'.repeat(64)
    const badBytes = damage === 'truncated bytes' ? '{"formatVersion":' : JSON.stringify(parsed)
    await writeFile(path, badBytes)
    await expect(cache.read(identity)).resolves.toBeUndefined()
    await expect(cache.getOrCompute(identity, () => ({ features: [2] }))).resolves.toMatchObject({ hit: false, value: { features: [2] } })
    await expect(new ResearchArtifactCache(root).read(identity)).resolves.toMatchObject({ hit: true, value: { features: [2] } })
    // The invalid bytes are never rewritten in place.
    await expect(readFile(path, 'utf8')).resolves.toBe(badBytes)
  })

  it('ignores even valid bytes in an unpublished staging file after interruption', async () => {
    await cache.getOrCompute(identity, () => [1])
    const path = await committedFile()
    const bytes = await readFile(path)
    const dir = await mkdtemp(join(tmpdir(), 'aby-artifact-interrupted-'))
    try {
      await mkdir(join(dir, 'research-artifacts-v1'))
      await writeFile(join(dir, 'research-artifacts-v1', keyFor(identity) + '.tmp'), bytes)
      await expect(new ResearchArtifactCache(dir).read(identity)).resolves.toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('does not commit canceled computation and allows the next caller to retry', async () => {
    const controller = new AbortController()
    const active = cache.getOrCompute(identity, () => {
      controller.abort()
      return [1]
    }, { signal: controller.signal })
    await expect(active).rejects.toMatchObject({ name: 'AbortError' })
    await expect(cache.read(identity)).resolves.toBeUndefined()
    await expect(cache.getOrCompute(identity, () => [2])).resolves.toMatchObject({ hit: false, value: [2] })
  })

  it('does not expose failed or non-JSON computations as hits', async () => {
    await expect(cache.getOrCompute(identity, () => { throw new Error('failed computation') })).rejects.toThrow('failed computation')
    await expect(cache.getOrCompute(identity, () => [Number.NaN])).rejects.toThrow()
    await expect(cache.read(identity)).resolves.toBeUndefined()
  })

  it('rejects oversize payloads without publishing a cache hit', async () => {
    await expect(cache.getOrCompute(identity, () => 'x'.repeat(16 * 1024 * 1024 + 1))).rejects.toThrow(/size/i)
    await expect(cache.read(identity)).resolves.toBeUndefined()
  })
})
