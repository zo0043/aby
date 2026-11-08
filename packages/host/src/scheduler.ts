import type { RunStatus, TradingDay } from '@aby/contracts'
import { nextTradingDay } from '@aby/engine'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { SandboxRuntime } from './runtime.ts'

export interface ScheduledJob {
  id: string
  label: string
  at: string
  date: TradingDay | 'latest'
  seed: number
  agentCount?: number
  enabled: boolean
  refresh: boolean
  lastRunDate?: TradingDay
  lastRunId?: string
  lastStatus?: RunStatus['status']
  lastError?: string
  lastAttemptAt?: string
  lastRefreshAt?: string
  lastRefreshDate?: TradingDay
  lastRefreshSkipped?: boolean
}

export interface SnapshotRefreshResult {
  date: TradingDay
  skipped: boolean
  snapshotId?: string
  path?: string
}

/** Refresh the local snapshot for a replay date; failures must throw. */
export type SnapshotRefresher = (input: { date: TradingDay | 'latest' }) => Promise<SnapshotRefreshResult>

interface SchedulerFile {
  version: 1
  jobs: ScheduledJob[]
}

export class SandboxScheduler {
  private readonly jobs = new Map<string, ScheduledJob>()
  private timer?: ReturnType<typeof setInterval>
  private busy = false

  constructor(
    private readonly runtime: SandboxRuntime,
    private readonly path: string,
    private readonly now: () => Date = () => new Date(),
    private readonly refresher?: SnapshotRefresher,
  ) {
    this.load()
  }

  list(): ScheduledJob[] {
    return [...this.jobs.values()].map((job) => ({ ...job }))
  }

  create(input: { at: string; date?: TradingDay | 'latest'; seed?: number; agentCount?: number; label?: string; refresh?: boolean }): ScheduledJob {
    if (!/^\d{2}:\d{2}$/.test(input.at)) throw new Error('at must be HH:MM')
    const id = `job-${this.jobs.size + 1}-${Date.now().toString(36)}`
    const job: ScheduledJob = {
      id,
      label: input.label ?? `收盘后预测 ${input.date ?? 'latest'}`,
      at: input.at,
      date: input.date ?? 'latest',
      seed: input.seed ?? 42,
      agentCount: input.agentCount,
      enabled: true,
      refresh: input.refresh ?? true,
    }
    this.jobs.set(id, job)
    this.persist()
    return { ...job }
  }

  update(id: string, patch: { enabled?: boolean; at?: string; date?: TradingDay | 'latest'; refresh?: boolean }): ScheduledJob {
    const job = this.jobs.get(id)
    if (!job) throw new Error(`job ${id} not found`)
    if (patch.enabled !== undefined) job.enabled = patch.enabled
    if (patch.refresh !== undefined) job.refresh = patch.refresh
    if (patch.at !== undefined) {
      if (!/^\d{2}:\d{2}$/.test(patch.at)) throw new Error('at must be HH:MM')
      job.at = patch.at
    }
    if (patch.date !== undefined) job.date = patch.date
    this.persist()
    return { ...job }
  }

  remove(id: string): boolean {
    const removed = this.jobs.delete(id)
    if (removed) this.persist()
    return removed
  }

  start(intervalMs = 30_000): () => void {
    if (this.timer) return () => this.stop()
    this.timer = setInterval(() => { void this.runDue() }, intervalMs)
    this.timer.unref?.()
    return () => this.stop()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  async runNow(id: string): Promise<RunStatus> {
    const job = this.jobs.get(id)
    if (!job) throw new Error(`job ${id} not found`)
    job.lastAttemptAt = this.now().toISOString()
    try {
      const target = await this.prepareTarget(job)
      const status = await this.runtime.startRun({ date: target, seed: job.seed, agentCount: job.agentCount })
      job.lastRunDate = target
      job.lastRunId = status.runId
      job.lastStatus = status.status
      job.lastError = undefined
      return status
    } catch (error) {
      job.lastStatus = 'failed'
      job.lastError = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      this.persist()
    }
  }

  async runDue(): Promise<RunStatus[]> {
    if (this.busy) return []
    this.busy = true
    const started: RunStatus[] = []
    try {
      const clock = shanghai(this.now())
      for (const job of this.jobs.values()) {
        if (!job.enabled || clock.time < job.at) continue
        if (job.lastAttemptAt) {
          const last = new Date(job.lastAttemptAt).getTime()
          if (Number.isFinite(last) && this.now().getTime() - last < 5 * 60 * 1000) continue
        }
        if (!job.refresh && job.date !== 'latest' && !this.runtime.listSnapshotDates().includes(job.date)) continue
        job.lastAttemptAt = this.now().toISOString()
        try {
          const target = await this.prepareTarget(job)
          if (job.lastRunDate === target) continue
          const status = await this.runtime.startRun({ date: target, seed: job.seed, agentCount: job.agentCount })
          job.lastRunDate = target
          job.lastRunId = status.runId
          job.lastStatus = status.status
          job.lastError = undefined
          started.push(status)
        } catch (error) {
          job.lastStatus = 'failed'
          job.lastError = error instanceof Error ? error.message : String(error)
        }
        this.persist()
      }
      return started
    } finally {
      this.busy = false
    }
  }

  private async prepareTarget(job: ScheduledJob): Promise<TradingDay> {
    let target = job.date === 'latest' ? scheduledTarget(this.now()) : job.date
    if (job.refresh && this.refresher) {
      job.lastRefreshAt = this.now().toISOString()
      const refreshed = await this.refresher({ date: target })
      if (refreshed.date !== target) {
        throw new Error(`refresh returned ${refreshed.date} for requested ${target}`)
      }
      job.lastRefreshDate = refreshed.date
      job.lastRefreshSkipped = refreshed.skipped
      target = refreshed.date
    }
    if (!target) throw new Error('no snapshot available')
    if (!this.runtime.listSnapshotDates().includes(target)) {
      throw new Error(`snapshot ${target} is not available after refresh`)
    }
    return target
  }

  private load(): void {
    if (!existsSync(this.path)) return
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as SchedulerFile
      for (const job of parsed.jobs ?? []) this.jobs.set(job.id, { ...job, refresh: job.refresh ?? true })
    } catch {
      // A corrupt scheduler file is ignored; the next write replaces it.
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const file: SchedulerFile = { version: 1, jobs: this.list() }
    writeFileSync(this.path, JSON.stringify(file, null, 2), 'utf8')
  }
}

export function shanghai(date: Date): { date: TradingDay; time: string } {
  const local = new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString()
  return { date: local.slice(0, 10) as TradingDay, time: local.slice(11, 16) }
}

/** After the close a job predicts the next session; before the open it predicts today. */
export function scheduledTarget(now: Date): TradingDay {
  const clock = shanghai(now)
  return clock.time >= '15:00' ? nextTradingDay(clock.date) : clock.date
}
