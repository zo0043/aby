import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RunRequest, RunStatus, TradingDay } from '@aby/contracts'
import { BACKOFF_CAP_MS, BACKOFF_BASE_MS, SandboxScheduler, backoffMs, scheduledTarget, shanghai, type JobOutcome } from './scheduler.ts'
import type { SandboxRuntime } from './runtime.ts'

function fakeRuntime(dates: TradingDay[], fail = false): { runtime: SandboxRuntime; calls: RunRequest[] } {
  const calls: RunRequest[] = []
  const runtime = {
    listSnapshotDates: () => dates,
    startRun: async (request: RunRequest): Promise<RunStatus> => {
      calls.push(request)
      if (fail) throw new Error('simulated failure')
      return { runId: `run-${request.date}`, date: request.date as TradingDay, status: 'done', tick: 47, progress: 1, branchId: 'baseline' }
    },
  } as unknown as SandboxRuntime
  return { runtime, calls }
}

/** A job that never resolves, to exercise the per-job timeout. */
function hangingRuntime(dates: TradingDay[]): SandboxRuntime {
  return {
    listSnapshotDates: () => dates,
    startRun: () => new Promise<RunStatus>(() => { /* never settles */ }),
  } as unknown as SandboxRuntime
}

function deferred() {
  let finish!: () => void
  const promise = new Promise<void>((resolve) => { finish = resolve })
  return { promise, resolve: finish }
}

function deferredFirstRun() {
  const activity = deferred()
  const { runtime, calls } = fakeRuntime(['2026-01-06'])
  const startRun = runtime.startRun.bind(runtime)
  runtime.startRun = async (request) => {
    const result = startRun(request)
    if (calls.length === 1) await activity.promise
    return result
  }
  return { runtime, calls, activity }
}

const ran = (outcomes: Array<{ ran: boolean }>): number => outcomes.filter((item) => item.ran).length

describe('scheduler', () => {
  it('reports an early scheduled run as diagnostic when trusted capture is unavailable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-evidence-'))
    try {
      const path = join(dir, 'scheduler.json')
      const { runtime } = fakeRuntime(['2026-01-06'])
      const scheduler = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T00:30:00Z'))
      scheduler.create({ at: '08:25', phase: 'preopen', date: '2026-01-06', refresh: false })
      expect(await scheduler.runDue()).toMatchObject([{
        ran: true,
        status: { status: 'done' },
        forwardEvidence: { available: false, reason: 'trusted-preopen-capture-unavailable' },
      }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs a post-close job once per latest snapshot date and persists it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-'))
    try {
      const path = join(dir, 'scheduler.json')
      const { runtime, calls } = fakeRuntime(['2026-01-05', '2026-01-06', '2026-01-07'])
      const scheduler = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T07:10:00Z'))
      const job = scheduler.create({ at: '15:00', phase: 'postclose' })
      const before = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T06:50:00Z'))
      // Before the job's clock time nothing is even due: no outcome row at all.
      expect(await before.runDue()).toHaveLength(0)
      const started = await scheduler.runDue()
      expect(ran(started)).toBe(1)
      expect(calls[0]?.date).toBe('2026-01-06')
      expect(scheduler.list()[0]?.lastRunDate).toBe('2026-01-06')
      // Second pass at the same instant: the interval guard reports `cooldown`
      // (cheap check, runs before target resolution). The important regression is
      // that the tick REPORTS something instead of returning a silent empty array.
      const second = await scheduler.runDue()
      expect(ran(second)).toBe(0)
      expect(second[0]).toMatchObject({ ran: false, reason: 'cooldown' })
      const reloaded = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T07:10:00Z'))
      expect(reloaded.list()[0]).toMatchObject({ id: job.id, lastRunDate: '2026-01-06', lastStatus: 'done' })
      expect(reloaded.remove(job.id)).toBe(true)
      expect(reloaded.list()).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('records failures and retries after a five-minute backoff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-fail-'))
    try {
      const path = join(dir, 'scheduler.json')
      let now = new Date('2026-01-06T07:10:00Z')
      const { runtime, calls } = fakeRuntime(['2026-01-06', '2026-01-07'], true)
      const scheduler = new SandboxScheduler(runtime, path, () => now)
      scheduler.create({ at: '15:00' })
      const first = await scheduler.runDue()
      expect(ran(first)).toBe(0)
      expect(scheduler.list()[0]?.lastStatus).toBe('failed')
      expect(scheduler.list()[0]?.lastError).toContain('simulated failure')
      // Immediately again: a retry is scheduled, so the reason is `backoff`.
      const second = await scheduler.runDue()
      expect(second[0]).toMatchObject({ ran: false, reason: 'backoff' })
      expect(calls).toHaveLength(1)
      now = new Date(now.getTime() + 6 * 60 * 1000)
      await scheduler.runDue()
      expect(calls).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // ── T1.1b regression: exponential backoff replaces the fixed 5-minute cooldown.
  it('T1.1b: backs off exponentially with a documented cap instead of a fixed five-minute retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-backoff-'))
    try {
      const path = join(dir, 'scheduler.json')
      let now = new Date('2026-01-06T07:10:00Z')
      // Always-failing startRun: every attempt increments consecutiveFailures.
      const calls: RunRequest[] = []
      const runtime = {
        listSnapshotDates: () => ['2026-01-06'],
        startRun: async (request: RunRequest) => {
          calls.push(request)
          throw new Error('always fails')
        },
      } as unknown as SandboxRuntime
      const scheduler = new SandboxScheduler(runtime, path, () => now)
      scheduler.create({ at: '15:00' })

      const delays: number[] = []
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await scheduler.runDue()
        const job = scheduler.list()[0]!
        expect(job.consecutiveFailures).toBe(attempt + 1)
        const next = new Date(job.nextAttemptAt!).getTime()
        delays.push(next - now.getTime())
        now = new Date(next)
      }
      // 5, 10, 20, 40 min then the 60 min cap — the old code retried at a flat 5 min forever.
      expect(delays).toEqual([5, 10, 20, 40, 60].map((minutes) => minutes * 60_000))
      expect(delays.every((delay) => delay <= BACKOFF_CAP_MS)).toBe(true)
      // A retry scheduled BEFORE its nextAttemptAt is refused (old code had no such gate).
      const blockedNow = new Date(now.getTime() - 1)
      const blocked = new SandboxScheduler(runtime, path, () => blockedNow)
      const outcome = await blocked.runDue()
      expect(outcome[0]).toMatchObject({ ran: false, reason: 'backoff' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('T1.1b: backoffMs is bounded and monotone', () => {
    expect(backoffMs(0)).toBe(0)
    expect(backoffMs(1)).toBe(BACKOFF_BASE_MS)
    expect(backoffMs(2)).toBe(BACKOFF_BASE_MS * 2)
    expect(backoffMs(3)).toBe(BACKOFF_BASE_MS * 4)
    expect(backoffMs(20)).toBe(BACKOFF_CAP_MS)
    for (let count = 1; count < 30; count += 1) {
      expect(backoffMs(count)).toBeLessThanOrEqual(BACKOFF_CAP_MS)
    }
  })

  // ── T1.1a regression: one hung job must not starve the others.
  it('T1.1a: a hung job does not block a second job (per-job lock + timeout)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-starve-'))
    try {
      const path = join(dir, 'scheduler.json')
      const healthyCalls: RunRequest[] = []
      // The first job's run hangs forever; the second's is fine. The old global
      // `busy` flag made the second run return [] on that tick, and because the
      // tick re-entered while `busy` was still set the healthy job never ran.
      const runtime = {
        listSnapshotDates: () => ['2026-01-06'],
        startRun: async (request: RunRequest) => {
          if (request.seed === 7) return new Promise<RunStatus>(() => { /* hang */ })
          healthyCalls.push(request)
          return { runId: 'ok', date: request.date as TradingDay, status: 'done' as const, tick: 47, progress: 1, branchId: 'baseline' }
        },
      } as unknown as SandboxRuntime
      const scheduler = new SandboxScheduler(
        runtime,
        path,
        () => new Date('2026-01-06T07:10:00Z'),
        undefined,
        { jobTimeoutMs: 50 },
      )
      scheduler.create({ at: '15:00', seed: 7, label: 'hung' })
      scheduler.create({ at: '15:00', seed: 8, label: 'healthy' })
      const outcomes = await scheduler.runDue()
      // The hung job fails on its own timeout; the healthy job still runs.
      const hung = outcomes.find((item) => item.error?.includes('timed out'))
      expect(hung).toBeDefined()
      expect(healthyCalls).toHaveLength(1)
      expect(ran(outcomes)).toBe(1)
      // And the board is not wedged: a later tick runs the healthy job again once due.
      expect(scheduler.list().map((job) => job.label)).toEqual(['hung', 'healthy'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('T1.1a: reports in-flight rather than silently returning an empty list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-inflight-'))
    try {
      const path = join(dir, 'scheduler.json')
      let release: (() => void) | undefined
      const runtime = {
        listSnapshotDates: () => ['2026-01-06'],
        startRun: async (request: RunRequest): Promise<RunStatus> => {
          await new Promise<void>((resolve) => { release = resolve })
          return { runId: 'slow', date: request.date as TradingDay, status: 'done', tick: 47, progress: 1, branchId: 'baseline' }
        },
      } as unknown as SandboxRuntime
      const scheduler = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T07:10:00Z'))
      scheduler.create({ at: '15:00' })
      const firstTick = scheduler.runDue()
      // Let the first tick enter startRun, then tick again while it is in flight.
      await new Promise((resolve) => setTimeout(resolve, 10))
      const second = await scheduler.runDue()
      expect(second).toEqual([expect.objectContaining({ ran: false, reason: 'in-flight' })])
      release?.()
      const settled = await firstTick
      expect(ran(settled)).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not execute a queued due job removed while an earlier job runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-removed-queued-'))
    const { runtime, calls, activity } = deferredFirstRun()
    const scheduler = new SandboxScheduler(runtime, join(dir, 'scheduler.json'), () => new Date('2026-01-06T07:10:00Z'))
    scheduler.create({ at: '15:00', seed: 7 })
    const queued = scheduler.create({ at: '15:00', seed: 8 })
    const pending = scheduler.runDue()
    try {
      expect(scheduler.remove(queued.id)).toBe(true)
      activity.resolve()
      await pending
      expect(calls.map(request => request.seed)).toEqual([7])
    } finally {
      activity.resolve()
      await pending
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['manual', 'scheduled'])('shares the lock when the pending attempt is %s', async (trigger) => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-shared-lock-'))
    const { runtime, calls, activity } = deferredFirstRun()
    const scheduler = new SandboxScheduler(runtime, join(dir, 'scheduler.json'), () => new Date('2026-01-06T07:10:00Z'))
    const job = scheduler.create({ at: '15:00' })
    const first = trigger === 'manual' ? scheduler.runNow(job.id) : scheduler.runDue()
    try {
      expect(await scheduler.runDue()).toEqual([{ jobId: job.id, ran: false, reason: 'in-flight' }])
      await expect(scheduler.runNow(job.id)).rejects.toThrow('in-flight')
      expect(calls).toHaveLength(1)
    } finally {
      activity.resolve()
      await first
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([0, 30])('deduplicates a late success after retaining the physical lock (refresh takes %dms)', async (refreshMs) => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-expired-run-'))
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-06T07:10:00Z'))
    const { runtime, calls, activity } = deferredFirstRun()
    const path = join(dir, 'scheduler.json')
    const refresher = async () => {
      if (refreshMs) await new Promise((resolve) => setTimeout(resolve, refreshMs))
      return { date: '2026-01-06' as const, skipped: false }
    }
    const scheduler = new SandboxScheduler(runtime, path, undefined, refresher, { jobTimeoutMs: 50 })
    const job = scheduler.create({ at: '15:00' })
    let outcomes: JobOutcome[] | undefined
    const first = scheduler.runDue().then((result) => { outcomes = result })
    try {
      await vi.advanceTimersByTimeAsync(50)
      expect(outcomes).toEqual([{ jobId: job.id, ran: false, error: expect.stringContaining('timed out') }])
      const expired = scheduler.list()[0]
      expect(expired).toMatchObject({ lastStatus: 'failed', consecutiveFailures: 1 })
      expect(calls).toHaveLength(1)
      // Backoff must not mask (or substitute for) the physical in-flight guard.
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(await scheduler.runDue()).toEqual([{ jobId: job.id, ran: false, reason: 'in-flight' }])
      await expect(scheduler.runNow(job.id)).rejects.toThrow('in-flight')
      expect(calls).toHaveLength(1)

      activity.resolve()
      await vi.advanceTimersByTimeAsync(0)
      const completed = { ...expired, lastRunDate: '2026-01-06', lastRunId: 'run-2026-01-06' }
      expect(scheduler.list()[0]).toEqual(completed)
      const reloaded = new SandboxScheduler(runtime, path, undefined, refresher)
      expect(reloaded.list()[0]).toMatchObject({ lastRunDate: '2026-01-06', lastRunId: 'run-2026-01-06' })
      for (const board of [scheduler, reloaded]) {
        const retry = board.runDue()
        await vi.advanceTimersByTimeAsync(refreshMs)
        await expect(retry).resolves.toEqual([{ jobId: job.id, ran: false, reason: 'already-ran' }])
        expect(board.list()[0]).toMatchObject({
          lastStatus: 'failed', lastError: expired?.lastError,
          consecutiveFailures: 1, nextAttemptAt: expired?.nextAttemptAt,
        })
      }
      expect(calls).toHaveLength(1)

      // An explicit rerun bypasses both target dedup and the recent-attempt cooldown.
      const manual = scheduler.runNow(job.id)
      await vi.advanceTimersByTimeAsync(refreshMs)
      await expect(manual).resolves.toMatchObject({ status: 'done' })
      expect(calls).toHaveLength(2)
    } finally {
      activity.resolve()
      await first
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['failure', 'timeout'])('starts five- and ten-minute backoffs at the observed %s', async (failure) => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-failure-time-'))
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-06T07:10:00Z'))
    const { runtime, calls } = fakeRuntime(['2026-01-06'])
    const startRun = runtime.startRun.bind(runtime)
    runtime.startRun = async (request) => {
      await startRun(request)
      // A timeout reports at 15m; the physical run rejects 1ms later.
      await new Promise((resolve) => setTimeout(resolve, 15 * 60_000 + (failure === 'timeout' ? 1 : 0)))
      throw new Error('run failed after 15 minutes')
    }
    const scheduler = new SandboxScheduler(runtime, join(dir, 'scheduler.json'), undefined, undefined, {
      jobTimeoutMs: failure === 'timeout' ? 15 * 60_000 : 16 * 60_000,
    })
    const job = scheduler.create({ at: '15:00' })
    let attempt = scheduler.runDue()
    try {
      for (const [count, failedAt, retryAt] of [
        [1, '07:25:00', '07:30:00'],
        [2, '07:45:00', '07:55:00'],
      ] as const) {
        await vi.advanceTimersByTimeAsync(15 * 60_000)
        expect(await attempt).toEqual([{
          jobId: job.id, ran: false,
          error: expect.stringContaining(failure === 'timeout' ? 'timed out' : 'run failed'),
        }])
        expect(new Date().toISOString()).toBe(`2026-01-06T${failedAt}.000Z`)
        const retryMs = Date.parse(`2026-01-06T${retryAt}.000Z`)
        expect(scheduler.list()[0]).toMatchObject({
          consecutiveFailures: count, nextAttemptAt: new Date(retryMs).toISOString(),
        })
        await vi.advanceTimersByTimeAsync(retryMs - Date.now() - 1)
        expect(await scheduler.runDue()).toEqual([{ jobId: job.id, ran: false, reason: 'backoff' }])
        expect(calls).toHaveLength(count)
        await vi.advanceTimersByTimeAsync(1)
        attempt = scheduler.runDue()
        await vi.advanceTimersByTimeAsync(0)
        expect(calls).toHaveLength(count + 1)
      }
    } finally {
      await vi.advanceTimersByTimeAsync(16 * 60_000)
      await attempt
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([false, true])('does not apply late success to a removed job (replace same ID: %s)', async (replace) => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-replaced-'))
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-06T07:10:00Z'))
    const { runtime, calls, activity } = deferredFirstRun()
    const path = join(dir, 'scheduler.json')
    const scheduler = new SandboxScheduler(runtime, path, undefined, undefined, { jobTimeoutMs: 50 })
    const removed = scheduler.create({ at: '15:00', seed: 7 })
    const first = scheduler.runDue()
    try {
      await vi.advanceTimersByTimeAsync(50)
      expect(await first).toMatchObject([{ ran: false, error: expect.stringContaining('timed out') }])
      expect(scheduler.remove(removed.id)).toBe(true)
      if (replace) {
        vi.setSystemTime(new Date('2026-01-06T07:10:00Z'))
        const replacement = scheduler.create({ at: '15:00', seed: 8 })
        expect(replacement.id).toBe(removed.id)
        expect(await scheduler.runDue()).toEqual([{ jobId: replacement.id, ran: false, reason: 'in-flight' }])
      }
      const persisted = readFileSync(path, 'utf8')
      activity.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(readFileSync(path, 'utf8')).toBe(persisted)
      const outcome = await scheduler.runDue()
      if (replace) {
        expect(outcome).toMatchObject([{ jobId: removed.id, ran: true }])
        expect(calls.map((request) => request.seed)).toEqual([7, 8])
      } else {
        expect(scheduler.list()).toEqual([])
        expect(outcome).toEqual([])
      }
    } finally {
      activity.resolve()
      await first
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('times out a hung refresh and runs the next job in the same pass', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-hung-refresh-'))
    vi.useFakeTimers()
    const activity = deferred()
    const { runtime, calls } = fakeRuntime(['2026-01-06'])
    const scheduler = new SandboxScheduler(runtime, join(dir, 'scheduler.json'), () => new Date('2026-01-06T07:10:00Z'), async () => {
      await activity.promise
      return { date: '2026-01-06', skipped: false }
    }, { jobTimeoutMs: 50 })
    const hung = scheduler.create({ at: '15:00', seed: 7 })
    const healthy = scheduler.create({ at: '15:00', seed: 8, refresh: false })
    let outcomes: JobOutcome[] | undefined
    const tick = scheduler.runDue().then((result) => { outcomes = result })
    try {
      await vi.advanceTimersByTimeAsync(50)
      expect(calls.map((request) => request.seed)).toEqual([8])
      expect(outcomes).toMatchObject([
        { jobId: hung.id, ran: false, error: expect.stringContaining('timed out') },
        { jobId: healthy.id, ran: true },
      ])
      expect(await scheduler.runDue()).toEqual([
        { jobId: hung.id, ran: false, reason: 'in-flight' },
        { jobId: healthy.id, ran: false, reason: 'cooldown' },
      ])
    } finally {
      activity.resolve()
      await tick
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not start a run or record refresh success after an expired refresh settles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-late-refresh-'))
    vi.useFakeTimers()
    const activity = deferred()
    const { runtime, calls } = fakeRuntime(['2026-01-06'])
    const path = join(dir, 'scheduler.json')
    const scheduler = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T07:10:00Z'), async () => {
      await activity.promise
      return { date: '2026-01-06', skipped: false }
    }, { jobTimeoutMs: 50 })
    const job = scheduler.create({ at: '15:00' })
    const first = scheduler.runNow(job.id).catch((error: unknown) => error)
    try {
      await vi.advanceTimersByTimeAsync(50)
      const expired = scheduler.list()[0]
      const persistedTimeout = readFileSync(path, 'utf8')
      activity.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toEqual([])
      expect(await first).toMatchObject({ message: expect.stringContaining('timed out') })
      expect(expired).toMatchObject({ lastStatus: 'failed', consecutiveFailures: 1 })
      expect(scheduler.list()[0]).toEqual(expired)
      expect(readFileSync(path, 'utf8')).toBe(persistedTimeout)
      await expect(scheduler.runNow(job.id)).resolves.toMatchObject({ status: 'done' })
      expect(calls).toHaveLength(1)
    } finally {
      activity.resolve()
      await first
      vi.useRealTimers()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // ── T1.1c regression: refresh must not be skipped because the run already happened.
  it('T1.1c: still refreshes the day after the run already ran for that date', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-refresh-after-'))
    try {
      const path = join(dir, 'scheduler.json')
      const dates: TradingDay[] = ['2026-01-05']
      const { runtime, calls } = fakeRuntime(dates)
      let refreshes = 0
      let now = new Date('2026-01-06T01:30:00Z') // 09:30 Shanghai: the 09:00 job is due
      const scheduler = new SandboxScheduler(runtime, path, () => now, async ({ date }) => {
        refreshes += 1
        if (!dates.includes(date)) dates.push(date)
        return { date, skipped: false }
      })
      scheduler.create({ at: '09:00' })
      expect(ran(await scheduler.runDue())).toBe(1)
      expect(refreshes).toBe(1)
      expect(calls).toHaveLength(1)

      // Post-close on the SAME date: the run is already done, but the refresh must
      // still happen so the day's bars get sealed. The old code hit
      // `if (lastRunDate === target) continue` before refreshing and skipped it forever.
      now = new Date('2026-01-06T07:10:00Z') // 15:10 Shanghai
      const second = await scheduler.runDue()
      expect(ran(second)).toBe(0)
      expect(second[0]).toMatchObject({ ran: false, reason: 'already-ran' })
      expect(refreshes).toBe(2)
      expect(scheduler.list()[0]?.lastRefreshDate).toBe('2026-01-06')
      expect(calls).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // ── T1.1d regression: a corrupt job file is quarantined, not silently erased.
  it('T1.1d: quarantines a corrupt job file instead of erasing every job', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-corrupt-'))
    try {
      const path = join(dir, 'scheduler.json')
      writeFileSync(path, '{ this is not json', 'utf8')
      const { runtime } = fakeRuntime(['2026-01-06'])
      const scheduler = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T07:10:00Z'))
      const health = scheduler.getHealth()
      expect(health.degraded).toBe(true)
      expect(health.warnings.join(' ')).toContain('损坏')
      expect(health.quarantinedPath).toBeTruthy()
      // The original bytes survive for forensics — the old code let the next
      // persist() overwrite the file, destroying the job definitions.
      expect(readFileSync(health.quarantinedPath!, 'utf8')).toBe('{ this is not json')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('T1.1d: a valid file loads without degrading', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-healthy-'))
    try {
      const path = join(dir, 'scheduler.json')
      const { runtime } = fakeRuntime(['2026-01-06'])
      const seed = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T07:10:00Z'))
      seed.create({ at: '15:00' })
      const loaded = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T07:10:00Z'))
      expect(loaded.getHealth()).toMatchObject({ degraded: false, warnings: [] })
      expect(loaded.list()).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('converts UTC to the +08 trading clock', () => {
    expect(shanghai(new Date('2026-01-06T07:10:00Z'))).toEqual({ date: '2026-01-06', time: '15:10' })
    expect(shanghai(new Date('2026-01-06T16:30:00Z'))).toEqual({ date: '2026-01-07', time: '00:30' })
  })

  it('targets today for both phases: refresh only has T-1 bars at preopen, and the postclose seal needs T\'s own completed bars', () => {
    // P1-3: the old contract returned T+1 after 15:00, which made the refresh
    // fail on real data (T+1's bars are in the future). Target is always today;
    // the phase decides when the job runs, not which day it points at.
    expect(scheduledTarget(new Date('2026-01-06T07:10:00Z'), 'preopen')).toBe('2026-01-06')
    expect(scheduledTarget(new Date('2026-01-06T00:30:00Z'), 'postclose')).toBe('2026-01-06')
    expect(scheduledTarget(new Date('2026-01-09T07:10:00Z'), 'postclose')).toBe('2026-01-09')
  })

  it('refreshes the target snapshot before a scheduled run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-refresh-'))
    try {
      const path = join(dir, 'scheduler.json')
      const { runtime, calls } = fakeRuntime(['2026-01-05'])
      const dates = runtime.listSnapshotDates()
      const refreshed: string[] = []
      const scheduler = new SandboxScheduler(
        runtime,
        path,
        () => new Date('2026-01-06T07:10:00Z'),
        async ({ date }) => {
          refreshed.push(date)
          dates.push(date)
          return { date, skipped: false }
        },
      )
      const job = scheduler.create({ at: '15:00' })
      const started = await scheduler.runDue()
      expect(ran(started)).toBe(1)
      expect(refreshed).toEqual(['2026-01-06'])
      expect(calls[0]?.date).toBe('2026-01-06')
      expect(scheduler.list()[0]).toMatchObject({
        id: job.id,
        lastRefreshDate: '2026-01-06',
        lastRefreshSkipped: false,
        lastRunDate: '2026-01-06',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not run a prediction when the refresh fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-refresh-fail-'))
    try {
      const path = join(dir, 'scheduler.json')
      const { runtime, calls } = fakeRuntime(['2026-01-05'])
      const scheduler = new SandboxScheduler(
        runtime,
        path,
        () => new Date('2026-01-06T07:10:00Z'),
        async () => {
          throw new Error('refresh source unavailable')
        },
      )
      scheduler.create({ at: '15:00' })
      const outcomes = await scheduler.runDue()
      expect(ran(outcomes)).toBe(0)
      expect(outcomes[0]?.error).toContain('refresh source unavailable')
      expect(calls).toEqual([])
      expect(scheduler.list()[0]?.lastStatus).toBe('failed')
      expect(scheduler.list()[0]?.lastError).toContain('refresh source unavailable')
      expect(scheduler.list()[0]?.lastRunDate).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('skips refresh when the job disables it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-no-refresh-'))
    try {
      const path = join(dir, 'scheduler.json')
      const { runtime, calls } = fakeRuntime(['2026-01-06', '2026-01-07'])
      let refreshes = 0
      const scheduler = new SandboxScheduler(
        runtime,
        path,
        () => new Date('2026-01-06T07:10:00Z'),
        async () => {
          refreshes += 1
          return { date: '2026-01-07', skipped: true }
        },
      )
      scheduler.create({ at: '15:00', refresh: false })
      expect(ran(await scheduler.runDue())).toBe(1)
      expect(refreshes).toBe(0)
      expect(calls[0]?.date).toBe('2026-01-06')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})