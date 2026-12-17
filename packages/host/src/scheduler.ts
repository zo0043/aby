import type { RunStatus, TradingDay } from '@aby/contracts'
import { nextTradingDay } from '@aby/engine'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { SandboxRuntime } from './runtime.ts'
import { FORWARD_EVIDENCE_UNAVAILABLE } from './forecastStore.ts'

export type JobPhase = 'preopen' | 'postclose'

/** Why a job did not run although it was due. Never an exception, always a reason. */
export type SkipReason = 'cooldown' | 'backoff' | 'awaiting-refresh' | 'already-ran' | 'in-flight'

export interface ScheduledJob {
  id: string
  label: string
  at: string
  /** Select session timing; current scheduled runs are replay diagnostics, not evidence. */
  phase?: JobPhase
  date: TradingDay | 'latest'
  seed: number
  agentCount?: number
  enabled: boolean
  refresh: boolean
  /** Completed run artifacts can be recorded even when the attempt timed out. */
  lastRunDate?: TradingDay
  lastRunId?: string
  lastStatus?: RunStatus['status']
  lastError?: string
  lastAttemptAt?: string
  lastRefreshAt?: string
  lastRefreshDate?: TradingDay
  lastRefreshSkipped?: boolean
  /** T1.1b: consecutive failures, drives the exponential backoff. */
  consecutiveFailures?: number
  /** Earliest instant (ISO) at which a retry is allowed after a failure. */
  nextAttemptAt?: string
}

export interface SnapshotRefreshResult {
  date: TradingDay
  skipped: boolean
  snapshotId?: string
  path?: string
}

/** Refresh the local snapshot for a replay date; failures must throw. */
export type SnapshotRefresher = (input: { date: TradingDay | 'latest' }) => Promise<SnapshotRefreshResult>

/** One due-job outcome. Replaces the bare `RunStatus[]` so skips are visible. */
export interface JobOutcome {
  jobId: string
  ran: boolean
  reason?: SkipReason
  status?: RunStatus
  forwardEvidence?: typeof FORWARD_EVIDENCE_UNAVAILABLE
  error?: string
}

/** T1.1d: what `load()` found. A corrupt file is quarantined, not erased. */
export interface SchedulerHealth {
  degraded: boolean
  warnings: string[]
  quarantinedPath?: string
}

interface SchedulerFile {
  version: 1
  jobs: ScheduledJob[]
}

/** T1.1a: wall-clock ceiling for a single job, so one hung refresh cannot wedge the board. */
export const JOB_TIMEOUT_MS = 15 * 60_000
/** T1.1b: first retry delay after a failure. Doubles per consecutive failure. */
export const BACKOFF_BASE_MS = 5 * 60_000
/** T1.1b: documented cap — retries never back off beyond this. */
export const BACKOFF_CAP_MS = 60 * 60_000
/** Interval guard: a job never fires twice inside this window even if timers drift. */
const MIN_ATTEMPT_INTERVAL_MS = 5 * 60_000

/**
 * Delay before the next attempt, given how many consecutive failures occurred.
 * 1 failure -> 5 min, 2 -> 10, 3 -> 20, 4 -> 40, then the 60 min cap.
 */
export function backoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 0
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1))
}

export class SandboxScheduler {
  private readonly jobs = new Map<string, ScheduledJob>()
  /** T1.1a: per-job in-flight guard. A global flag let one job starve every other job. */
  private readonly inFlight = new Set<string>()
  private timer?: ReturnType<typeof setInterval>
  private health: SchedulerHealth = { degraded: false, warnings: [] }

  constructor(
    private readonly runtime: SandboxRuntime,
    private readonly path: string,
    private readonly now: () => Date = () => new Date(),
    private readonly refresher?: SnapshotRefresher,
    private readonly options: { jobTimeoutMs?: number } = {},
  ) {
    this.load()
  }

  list(): ScheduledJob[] {
    return [...this.jobs.values()].map((job) => ({ ...job }))
  }

  /** T1.1d: expose the load-time degradation instead of failing silently. */
  getHealth(): SchedulerHealth {
    return { ...this.health, warnings: [...this.health.warnings] }
  }

  create(input: { at: string; phase?: JobPhase; date?: TradingDay | 'latest'; seed?: number; agentCount?: number; label?: string; refresh?: boolean }): ScheduledJob {
    if (!/^\d{2}:\d{2}$/.test(input.at)) throw new Error('at must be HH:MM')
    const id = `job-${this.jobs.size + 1}-${Date.now().toString(36)}`
    const job: ScheduledJob = {
      id,
      label: input.label ?? `${input.phase === 'preopen' ? '盘前预测' : '收盘后预测'} ${input.date ?? 'latest'}`,
      phase: input.phase ?? 'postclose',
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
    if (patch.enabled !== undefined) {
      job.enabled = patch.enabled
      // Re-enabling clears the backoff: the operator asked for another go.
      if (patch.enabled) {
        job.consecutiveFailures = 0
        job.nextAttemptAt = undefined
      }
    }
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
    const outcome = await this.executeJob(job, { ignoreSchedule: true })
    if (outcome.status) return outcome.status
    throw new Error(outcome.error ?? `job ${id} did not run${outcome.reason ? `: ${outcome.reason}` : ''}`)
  }

  /**
   * T1.1a: iterate due jobs with a PER-JOB lock and timeout.
   *
   * The old implementation returned early while a single global `busy` flag was
   * set, so one slow refresh silently starved every other job — and the skipped
   * jobs left no trace. Each job now owns its own in-flight flag, its own
   * timeout, and reports why it was skipped.
   */
  async runDue(): Promise<JobOutcome[]> {
    const outcomes: JobOutcome[] = []
    const clock = shanghai(this.now())
    for (const job of [...this.jobs.values()]) {
      if (this.jobs.get(job.id) !== job || !job.enabled || clock.time < job.at) continue
      const outcome = await this.executeJob(job, { ignoreSchedule: false })
      outcomes.push(outcome)
    }
    return outcomes
  }

  /** Run one job under its own lock and timeout. Never throws: failures become outcomes. */
  private async executeJob(job: ScheduledJob, options: { ignoreSchedule: boolean }): Promise<JobOutcome> {
    if (this.inFlight.has(job.id)) return { jobId: job.id, ran: false, reason: 'in-flight' }
    const now = this.now()
    if (!options.ignoreSchedule) {
      if (job.nextAttemptAt) {
        const next = new Date(job.nextAttemptAt).getTime()
        if (Number.isFinite(next) && now.getTime() < next) return { jobId: job.id, ran: false, reason: 'backoff' }
      }
      if (job.lastAttemptAt) {
        const last = new Date(job.lastAttemptAt).getTime()
        // A backoff-aware cooldown: failures are spaced by backoff, successes by the guard.
        if (Number.isFinite(last) && now.getTime() - last < MIN_ATTEMPT_INTERVAL_MS) {
          return { jobId: job.id, ran: false, reason: 'cooldown' }
        }
      }
    }
    this.inFlight.add(job.id)
    job.lastAttemptAt = now.toISOString()
    const timeoutMs = this.options.jobTimeoutMs ?? JOB_TIMEOUT_MS
    const timeoutError = new Error(`job ${job.id} timed out after ${timeoutMs}ms`)
    let expired = false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          expired = true
          reject(timeoutError)
        }, timeoutMs)
        timer.unref?.()
      })
      const activity = (async () => {
        const target = await this.prepareTarget(job, options.ignoreSchedule, () => {
          if (expired) throw timeoutError
        })
        if (target === undefined) return undefined
        const status = await this.runtime.startRun({ date: target, seed: job.seed, agentCount: job.agentCount })
        if (expired && status.status === 'done' && this.jobs.get(job.id) === job) {
          // The runtime has committed artifacts. Dedup this target before unlocking,
          // but leave the timed-out attempt's status, error, and backoff untouched.
          job.lastRunDate = target
          job.lastRunId = status.runId
          this.persist()
        }
        return { target, status }
      })().finally(() => {
        // The deadline bounds the reported outcome, not the underlying work.
        if (expired) this.inFlight.delete(job.id)
      })
      const result = await Promise.race([activity, timeout])
      if (!result) {
        // Refresh is independent of the run (T1.1c): the snapshot may have been
        // refreshed successfully while today's run already happened.
        job.lastStatus = job.lastStatus ?? 'done'
        return { jobId: job.id, ran: false, reason: 'already-ran' }
      }
      const { target, status } = result
      job.lastRunDate = target
      job.lastRunId = status.runId
      job.lastStatus = status.status
      job.lastError = undefined
      job.consecutiveFailures = 0
      job.nextAttemptAt = undefined
      return { jobId: job.id, ran: true, status, forwardEvidence: FORWARD_EVIDENCE_UNAVAILABLE }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      job.lastStatus = 'failed'
      job.lastError = message
      job.consecutiveFailures = (job.consecutiveFailures ?? 0) + 1
      job.nextAttemptAt = new Date(this.now().getTime() + backoffMs(job.consecutiveFailures)).toISOString()
      return { jobId: job.id, ran: false, error: message }
    } finally {
      if (timer) clearTimeout(timer)
      if (!expired) this.inFlight.delete(job.id)
      this.persist()
    }
  }

  /**
   * T1.1c: resolve the target and refresh INDEPENDENTLY of whether the run
   * already happened. Returns `undefined` when the day's run is already done,
   * which tells the caller "nothing left to run" — but only AFTER the refresh.
   */
  private async prepareTarget(job: ScheduledJob, ignoreSchedule: boolean, assertActive: () => void): Promise<TradingDay | undefined> {
    const phase: JobPhase = job.phase ?? 'postclose'
    let target = job.date === 'latest' ? scheduledTarget(this.now(), phase) : job.date
    if (!target) throw new Error('no target date')
    if (job.refresh && this.refresher) {
      job.lastRefreshAt = this.now().toISOString()
      const refreshed = await this.refresher({ date: target })
      assertActive()
      if (refreshed.date !== target) {
        throw new Error(`refresh returned ${refreshed.date} for requested ${target}`)
      }
      job.lastRefreshDate = refreshed.date
      job.lastRefreshSkipped = refreshed.skipped
      target = refreshed.date
    }
    if (!this.runtime.listSnapshotDates().includes(target)) {
      throw new Error(`snapshot ${target} is not available after refresh`)
    }
    // The run-dedup check happens LAST, after the refresh. Previously it ran
    // first and `continue`d, so a post-close job that had already fired pre-open
    // skipped the day's refresh forever and the day's data was never sealed.
    if (!ignoreSchedule && job.lastRunDate === target) return undefined
    return target
  }

  /**
   * T1.1d: a corrupt job file is quarantined (`<path>.corrupt-<ts>`) and the
   * load is reported as degraded. The old code caught the parse error and let
   * the next `persist()` overwrite the file, erasing every job definition.
   */
  private load(): void {
    if (!existsSync(this.path)) return
    let parsed: SchedulerFile
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8')) as SchedulerFile
    } catch (error) {
      const stamp = this.now().toISOString().replace(/[:.]/g, '-')
      const quarantine = `${this.path}.corrupt-${stamp}`
      try {
        copyFileSync(this.path, quarantine)
      } catch {
        // Quarantine is best effort; the warning below is the contract.
      }
      this.health = {
        degraded: true,
        warnings: [
          `定时任务文件损坏，已隔离到 ${quarantine}，当前板为空：${error instanceof Error ? error.message : String(error)}`,
        ],
        quarantinedPath: quarantine,
      }
      return
    }
    const jobs = Array.isArray(parsed?.jobs) ? parsed.jobs : []
    if (!Array.isArray(parsed?.jobs)) {
      this.health = { degraded: true, warnings: ['定时任务文件缺少 jobs 数组，已按空板加载'] }
      return
    }
    for (const job of jobs) this.jobs.set(job.id, { ...job, refresh: job.refresh ?? true })
  }

  private persist(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const file: SchedulerFile = { version: 1, jobs: this.list() }
    const body = JSON.stringify(file, null, 2)
    // Atomic replace: a crash mid-write can no longer truncate the job board.
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, body, 'utf8')
    renameSync(tmp, this.path)
  }
}

export function shanghai(date: Date): { date: TradingDay; time: string } {
  const local = new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString()
  return { date: local.slice(0, 10) as TradingDay, time: local.slice(11, 16) }
}

/**
 * Target session by job phase.
 * - preopen (run before open): predict **today** — the refresh only has T-1 bars
 *   plus pre-open news, which is exactly the pre-open prediction contract.
 * - postclose (run after close): target **today** as well — the replay needs T's
 *   complete outcome bars, which only exist after T closes. (The old behaviour
 *   returned T+1 here, which made the refresh fail: T+1's bars are in the future.)
 */
export function scheduledTarget(now: Date, phase: JobPhase = 'postclose'): TradingDay {
  const clock = shanghai(now)
  return clock.date
}
