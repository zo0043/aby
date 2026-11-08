import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRefreshArgs, createPythonRefresher, replayDateFor } from './refresher.ts'

describe('python refresher', () => {
  it('builds fixed argv without a shell and includes the PCF history', () => {
    const args = buildRefreshArgs({
      date: '2026-01-06',
      outDir: '/tmp/snaps/2026-01-06',
      pcfHistoryDir: '/tmp/pcf history',
    })
    expect(args).toEqual([
      '-m', 'aby_data', 'refresh', '--symbol', '510300',
      '--replay-date', '2026-01-06', '--out', '/tmp/snaps/2026-01-06',
      '--pcf-history', '/tmp/pcf history',
    ])
    expect(buildRefreshArgs({ date: '2026-01-06', outDir: '/tmp/x' })).not.toContain('--pcf-history')
  })

  it('resolves latest on the +08 clock', () => {
    expect(replayDateFor(new Date('2026-01-05T16:30:00Z'))).toBe('2026-01-06')
    expect(replayDateFor(new Date('2026-01-06T07:10:00Z'))).toBe('2026-01-06')
  })

  it('skips the refresh when the snapshot already exists', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aby-refresh-skip-'))
    try {
      mkdirSync(join(root, '2026-01-06'), { recursive: true })
      writeFileSync(join(root, '2026-01-06', 'manifest.json'), JSON.stringify({ snapshotId: 'sha256:old' }))
      let calls = 0
      const refresher = createPythonRefresher(
        { snapshotRoot: root, moduleRoot: root, pythonPath: 'python3' },
        {
          run: async () => {
            calls += 1
            return { stdout: '', stderr: '' }
          },
          now: () => new Date('2026-01-06T07:10:00Z'),
        },
      )
      expect(await refresher({ date: 'latest' })).toEqual({
        date: '2026-01-06',
        skipped: true,
        path: join(root, '2026-01-06'),
        snapshotId: 'sha256:old',
      })
      expect(calls).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('runs the sidecar and validates its manifest', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aby-refresh-ok-'))
    try {
      const moduleRoot = join(root, 'python')
      mkdirSync(moduleRoot)
      let seen: { args: string[]; env: NodeJS.ProcessEnv } | undefined
      const refresher = createPythonRefresher(
        { snapshotRoot: join(root, 'snaps'), moduleRoot, pcfHistoryDir: join(root, 'pcf') },
        {
          now: () => new Date('2026-01-06T07:10:00Z'),
          run: async (args, options) => {
            seen = { args, env: options.env }
            const out = args[args.indexOf('--out') + 1]!
            mkdirSync(out, { recursive: true })
            writeFileSync(join(out, 'manifest.json'), JSON.stringify({ snapshotId: 'sha256:new' }))
            return { stdout: JSON.stringify({ ok: true, out, snapshotId: 'sha256:new' }) + '\n', stderr: '' }
          },
        },
      )
      const result = await refresher({ date: 'latest' })
      expect(result).toMatchObject({ date: '2026-01-06', skipped: false, snapshotId: 'sha256:new' })
      expect(seen?.args).toContain('--pcf-history')
      expect(seen?.env.PYTHONPATH).toContain(moduleRoot)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('throws with source details instead of falling back to an old snapshot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aby-refresh-fail-'))
    try {
      const refresher = createPythonRefresher(
        { snapshotRoot: root, moduleRoot: root },
        {
          now: () => new Date('2026-01-06T07:10:00Z'),
          run: async () => {
            throw Object.assign(new Error('exit 3'), {
              stderr: '{"code":"SOURCE_UNAVAILABLE","message":"guba down"}',
            })
          },
        },
      )
      await expect(refresher({ date: 'latest' })).rejects.toThrow(/data refresh failed for 2026-01-06.*guba down/s)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
