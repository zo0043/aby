import { describe, expect, it } from 'vitest'
import type { RunStatus } from '@aby/contracts'
import type { PanelServer } from './panelServer.ts'
import { registerSandboxTools } from './tools.ts'

function harness() {
  const status: RunStatus = { runId: 'run-test', date: '2026-01-06', status: 'running', tick: -1, progress: 0, branchId: 'baseline' }
  let cancelled = false
  const runtime = {
    startRun: async () => ({ ...status }),
    getRunStatus: () => ({ ...status }),
    cancelRun: () => { cancelled = true; return true },
  }
  type Exec = (args: Record<string, unknown>, exec?: { signal?: AbortSignal }) => Promise<{ ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } }>
  const definitions = new Map<string, { execute: Exec }>()
  const ctx = {
    tools: { register: (definition: { name: string; execute: Exec }) => { definitions.set(definition.name, definition); return () => undefined } },
  }
  const panel = { runtime, scheduler: undefined } as unknown as PanelServer
  registerSandboxTools(ctx as never, panel)
  return { status, run: definitions.get('sandbox_run')!.execute, isCancelled: () => cancelled }
}

describe('sandbox_run waitMs', () => {
  it('returns done when the run finishes inside waitMs', async () => {
    const { status, run } = harness()
    setTimeout(() => {
      status.status = 'done'
      status.tick = 47
      status.progress = 1
    }, 40)
    const result = await run({ date: '2026-01-06', waitMs: 1_000 })
    expect(result.ok).toBe(true)
    expect(result.data).toMatchObject({ status: 'done', tick: 47, progress: 1 })
  })

  it('returns running with progress when waitMs expires', async () => {
    const { status, run } = harness()
    status.tick = 10
    status.progress = 10 / 48
    const result = await run({ date: '2026-01-06', waitMs: 0 })
    expect(result.ok).toBe(true)
    expect(result.data).toMatchObject({ status: 'running', tick: 10, progress: 10 / 48 })
  })

  it('cancels the run when the tool execution signal aborts', async () => {
    const { run, isCancelled } = harness()
    const controller = new AbortController()
    const pending = run({ date: '2026-01-06', waitMs: 10_000 }, { signal: controller.signal })
    setTimeout(() => controller.abort(), 30)
    const result = await pending
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('sandbox/cancelled')
    expect(isCancelled()).toBe(true)
  })
})
