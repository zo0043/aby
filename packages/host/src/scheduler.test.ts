import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RunRequest, RunStatus, TradingDay } from '@aby/contracts'
import { SandboxScheduler, scheduledTarget, shanghai } from './scheduler.ts'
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

describe('scheduler', () => {
  it('runs a post-close job once per latest snapshot date and persists it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-scheduler-'))
    try {
      const path = join(dir, 'scheduler.json')
      const { runtime, calls } = fakeRuntime(['2026-01-05', '2026-01-06', '2026-01-07'])
      const scheduler = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T07:10:00Z'))
      const job = scheduler.create({ at: '15:00' })
      const before = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T06:50:00Z'))
      expect(await before.runDue()).toHaveLength(0)
      const started = await scheduler.runDue()
      expect(started).toHaveLength(1)
      expect(calls[0]?.date).toBe('2026-01-07')
      expect(scheduler.list()[0]?.lastRunDate).toBe('2026-01-07')
      expect(await scheduler.runDue()).toHaveLength(0)
      const reloaded = new SandboxScheduler(runtime, path, () => new Date('2026-01-06T07:10:00Z'))
      expect(reloaded.list()[0]).toMatchObject({ id: job.id, lastRunDate: '2026-01-07', lastStatus: 'done' })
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
      expect(await scheduler.runDue()).toHaveLength(0)
      expect(scheduler.list()[0]?.lastStatus).toBe('failed')
      expect(scheduler.list()[0]?.lastError).toContain('simulated failure')
      await scheduler.runDue()
      expect(calls).toHaveLength(1)
      now = new Date(now.getTime() + 6 * 60 * 1000)
      await scheduler.runDue()
      expect(calls).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('converts UTC to the +08 trading clock', () => {
    expect(shanghai(new Date('2026-01-06T07:10:00Z'))).toEqual({ date: '2026-01-06', time: '15:10' })
    expect(shanghai(new Date('2026-01-06T16:30:00Z'))).toEqual({ date: '2026-01-07', time: '00:30' })
  })

  it('targets the next session after the close and today before the open', () => {
    expect(scheduledTarget(new Date('2026-01-06T07:10:00Z'))).toBe('2026-01-07')
    expect(scheduledTarget(new Date('2026-01-06T00:30:00Z'))).toBe('2026-01-06')
    expect(scheduledTarget(new Date('2026-01-09T07:10:00Z'))).toBe('2026-01-12')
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
          dates.push('2026-01-07')
          return { date: '2026-01-07', skipped: false }
        },
      )
      const job = scheduler.create({ at: '15:00' })
      const started = await scheduler.runDue()
      expect(started).toHaveLength(1)
      expect(refreshed).toEqual(['2026-01-07'])
      expect(calls[0]?.date).toBe('2026-01-07')
      expect(scheduler.list()[0]).toMatchObject({
        id: job.id,
        lastRefreshDate: '2026-01-07',
        lastRefreshSkipped: false,
        lastRunDate: '2026-01-07',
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
      expect(await scheduler.runDue()).toHaveLength(0)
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
      expect(await scheduler.runDue()).toHaveLength(1)
      expect(refreshes).toBe(0)
      expect(calls[0]?.date).toBe('2026-01-07')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
