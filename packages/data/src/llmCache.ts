import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { LlmDecisionResponse } from '@aby/contracts'
import { sha256Hex } from '@aby/contracts'

interface CacheEntry {
  key: string
  model: string
  inputDigest: string
  promptHash: string
  createdAt: string
  response: LlmDecisionResponse
}

export interface LlmCacheOptions {
  path: string
  now?: () => Date
}

/**
 * File-backed LLM cache. Cache entries never include untrusted prompt text,
 * only hashes and the structured decision, so a poisoned news payload cannot
 * leak into future prompts through this store.
 */
export class FileLlmCache {
  private readonly entries = new Map<string, LlmDecisionResponse>()
  private readonly path: string
  private readonly now: () => Date

  constructor(options: LlmCacheOptions) {
    this.path = resolve(options.path)
    this.now = options.now ?? (() => new Date())
    this.load()
  }

  get size(): number {
    return this.entries.size
  }

  get(key: string): LlmDecisionResponse | undefined {
    return this.entries.get(key)
  }

  set(key: string, value: LlmDecisionResponse): void {
    this.entries.set(key, value)
  }

  keys(): IterableIterator<string> {
    return this.entries.keys()
  }

  digest(): string {
    return sha256Hex([...this.entries.keys()].sort().join('|'))
  }

  load(): void {
    if (!existsSync(this.path)) return
    const lines = readFileSync(this.path, 'utf8').split('\n').filter((line) => line.trim().length > 0)
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as CacheEntry
        if (entry.key && entry.response) this.entries.set(entry.key, entry.response)
      } catch {
        throw new Error(`llm cache corrupted at ${this.path}`)
      }
    }
  }

  save(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const lines: string[] = []
    for (const [key, response] of [...this.entries.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const entry: CacheEntry = {
        key,
        model: 'stored',
        inputDigest: '',
        promptHash: '',
        createdAt: this.now().toISOString(),
        response,
      }
      lines.push(JSON.stringify(entry))
    }
    writeFileSync(this.path, `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`)
  }
}
