import type { RunResult, Scenario } from '@aby/contracts'
import { canonicalJson, sha256Hex } from '@aby/contracts'

export class IdempotentRunner {
  private readonly results = new Map<string, Promise<RunResult>>()

  run(key: string, factory: () => Promise<RunResult>): Promise<RunResult> {
    const existing = this.results.get(key)
    if (existing) return existing
    const pending = factory()
    this.results.set(key, pending)
    pending.catch(() => this.results.delete(key))
    return pending
  }

  has(key: string): boolean {
    return this.results.has(key)
  }

  clear(): void {
    this.results.clear()
  }
}

export function runKey(scenario: Scenario, snapshotId: string, seedCount = 3): string {
  return sha256Hex(canonicalJson({
    scenario,
    snapshotId,
    seedCount,
  }))
}
