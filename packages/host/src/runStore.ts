import type { Checkpoint, EngineEvent, RunResult, Scenario, TradingDay } from '@aby/contracts'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface StoredRunMeta {
  runId: string
  date: TradingDay
  createdAt: string
  status: 'running' | 'done' | 'failed' | 'cancelled'
  scenario: Scenario
  seedCount: number
  recovered?: boolean
  error?: string
}

export class RunStore {
  constructor(readonly root: string) {}

  begin(meta: StoredRunMeta): void {
    const dir = this.dir(meta.runId)
    mkdirSync(dir, { recursive: true })
    this.writeMeta(meta)
    writeFileSync(join(dir, 'events.jsonl'), '', 'utf8')
    writeFileSync(join(dir, 'checkpoints.jsonl'), '', 'utf8')
  }

  appendEvent(runId: string, event: EngineEvent): void {
    appendFileSync(join(this.dir(runId), 'events.jsonl'), `${JSON.stringify(event)}\n`, 'utf8')
  }

  appendCheckpoint(runId: string, checkpoint: Checkpoint): void {
    appendFileSync(join(this.dir(runId), 'checkpoints.jsonl'), `${JSON.stringify(checkpoint)}\n`, 'utf8')
  }

  finish(runId: string, result: RunResult): void {
    const dir = this.dir(runId)
    writeFileSync(join(dir, 'result.json'), JSON.stringify(result), 'utf8')
    const meta = this.readMeta(runId)
    this.writeMeta({ ...meta, status: 'done', error: undefined })
  }

  fail(runId: string, error: string): void {
    const meta = this.readMeta(runId)
    this.writeMeta({ ...meta, status: 'failed', error })
  }

  cancel(runId: string): void {
    const meta = this.readMeta(runId)
    this.writeMeta({ ...meta, status: 'cancelled' })
  }

  markResumed(runId: string): void {
    const meta = this.readMeta(runId)
    this.writeMeta({ ...meta, status: 'running', recovered: true, error: undefined })
  }

  truncate(runId: string, eventSeq: number, tickIndex: number): void {
    const dir = this.dir(runId)
    const events = this.readJsonl<EngineEvent>(join(dir, 'events.jsonl')).filter((event) => event.seq <= eventSeq)
    const checkpoints = this.readJsonl<Checkpoint>(join(dir, 'checkpoints.jsonl')).filter((checkpoint) => checkpoint.tickIndex <= tickIndex)
    writeFileSync(join(dir, 'events.jsonl'), events.map((event) => `${JSON.stringify(event)}\n`).join(''), 'utf8')
    writeFileSync(join(dir, 'checkpoints.jsonl'), checkpoints.map((checkpoint) => `${JSON.stringify(checkpoint)}\n`).join(''), 'utf8')
  }

  partial(runId: string): { events: EngineEvent[]; checkpoints: Checkpoint[] } {
    const dir = this.dir(runId)
    return {
      events: this.readJsonl<EngineEvent>(join(dir, 'events.jsonl')),
      checkpoints: this.readJsonl<Checkpoint>(join(dir, 'checkpoints.jsonl')),
    }
  }

  readMeta(runId: string): StoredRunMeta {
    const path = join(this.dir(runId), 'meta.json')
    if (!existsSync(path)) throw new Error(`run meta not found: ${runId}`)
    return JSON.parse(readFileSync(path, 'utf8')) as StoredRunMeta
  }

  readResult(runId: string): RunResult | undefined {
    const path = join(this.dir(runId), 'result.json')
    if (!existsSync(path)) return undefined
    return JSON.parse(readFileSync(path, 'utf8')) as RunResult
  }

  listMetas(): StoredRunMeta[] {
    if (!existsSync(this.root)) return []
    return readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[A-Za-z0-9._-]+$/.test(entry.name))
      .flatMap((entry) => {
        try {
          return [this.readMeta(entry.name)]
        } catch {
          return []
        }
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  private writeMeta(meta: StoredRunMeta): void {
    writeFileSync(join(this.dir(meta.runId), 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
  }

  private dir(runId: string): string {
    if (!/^[A-Za-z0-9._-]+$/.test(runId)) throw new Error(`invalid run id: ${runId}`)
    return join(this.root, runId)
  }

  private readJsonl<T>(path: string): T[] {
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as T)
  }
}
