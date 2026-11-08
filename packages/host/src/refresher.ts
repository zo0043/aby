import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { TradingDay } from '@aby/contracts'
import type { SnapshotRefreshResult, SnapshotRefresher } from './scheduler.ts'
import { shanghai } from './scheduler.ts'

const execFileAsync = promisify(execFile)

export interface PythonRefresherConfig {
  snapshotRoot: string
  pythonPath?: string
  moduleRoot?: string
  pcfHistoryDir?: string
  symbol?: string
  timeoutMs?: number
}

interface ExecResult {
  stdout: string
  stderr: string
}

export interface PythonRefresherDeps {
  run?: (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }) => Promise<ExecResult>
  now?: () => Date
}

export function buildRefreshArgs(input: {
  date: TradingDay
  outDir: string
  pcfHistoryDir?: string
  symbol?: string
}): string[] {
  const args = [
    '-m',
    'aby_data',
    'refresh',
    '--symbol',
    input.symbol ?? '510300',
    '--replay-date',
    input.date,
    '--out',
    input.outDir,
  ]
  if (input.pcfHistoryDir) args.push('--pcf-history', input.pcfHistoryDir)
  return args
}

export function replayDateFor(now: Date): TradingDay {
  return shanghai(now).date
}

/**
 * Refresh the local snapshot with the Python sidecar before a scheduled run.
 * A failed refresh throws: the scheduler records the failure and never falls
 * back to the last snapshot or a fabricated prediction.
 */
export function createPythonRefresher(
  config: PythonRefresherConfig,
  deps: PythonRefresherDeps = {},
): SnapshotRefresher {
  const moduleRoot = resolve(config.moduleRoot ?? join(process.cwd(), 'python'))
  const snapshotRoot = resolve(config.snapshotRoot)
  const pythonPath = config.pythonPath ?? 'python3'
  const timeout = config.timeoutMs ?? 10 * 60_000
  const run = deps.run ?? (async (args, options) => execFileAsync(pythonPath, args, options))
  const now = deps.now ?? (() => new Date())

  return async ({ date }): Promise<SnapshotRefreshResult> => {
    const target = date === 'latest' ? replayDateFor(now()) : date
    const outDir = join(snapshotRoot, target)
    const manifestPath = join(outDir, 'manifest.json')
    if (existsSync(manifestPath)) {
      let snapshotId: string | undefined
      try {
        snapshotId = (JSON.parse(readFileSync(manifestPath, 'utf8')) as { snapshotId?: string }).snapshotId
      } catch {
        snapshotId = undefined
      }
      return { date: target, skipped: true, path: outDir, snapshotId }
    }

    const args = buildRefreshArgs({
      date: target,
      outDir,
      pcfHistoryDir: config.pcfHistoryDir,
      symbol: config.symbol,
    })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONPATH: [moduleRoot, process.env.PYTHONPATH].filter(Boolean).join(':'),
    }
    let stdout: string
    try {
      ;({ stdout } = await run(args, { cwd: moduleRoot, env, timeout, maxBuffer: 8 * 1024 * 1024 }))
    } catch (error) {
      const failure = error as { stderr?: string; stdout?: string; code?: number | string; killed?: boolean; message?: string }
      const detail = (failure.stderr || failure.stdout || failure.message || 'unknown error').trim().slice(-2000)
      throw new Error(`data refresh failed for ${target}${failure.killed ? ' (timeout)' : ''}: ${detail}`)
    }

    let parsed: { ok?: boolean; out?: string; snapshotId?: string; code?: string; message?: string }
    try {
      parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as typeof parsed
    } catch {
      throw new Error(`data refresh returned non-JSON output for ${target}: ${stdout.trim().slice(-500)}`)
    }
    if (parsed.ok !== true) {
      throw new Error(`data refresh failed for ${target}: ${parsed.code ?? 'unknown'} ${parsed.message ?? ''}`.trim())
    }
    const path = resolve(parsed.out ?? outDir)
    if (!existsSync(join(path, 'manifest.json'))) {
      throw new Error(`data refresh reported success but ${path}/manifest.json is missing`)
    }
    return { date: target, skipped: false, path, snapshotId: parsed.snapshotId }
  }
}
