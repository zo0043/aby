#!/usr/bin/env tsx
/**
 * T1.2: the single loop entry point.
 *
 * One cycle, in order:
 *   refresh (skipped when the day's snapshot already exists)
 *   -> run the baseline replay
 *   -> freeze the forecast WITH its provenance
 *   -> reconcile every previously-frozen forecast that has truth available
 *   -> print diagnostics; never write to the legacy evidence ledger.
 *
 * Idempotent per date: a second run for the same date reuses the frozen
 * forecast, re-runs nothing, and adds no duplicate evidence rows.
 *
 * Artifact isolation: `--store` (runs) and `--out` (forecasts + ledger) let the
 * loop run against a scratch directory, because `.aby-runs/`, `.aby-cache/` and
 * `forecasts/` are protected generated dirs in this repository.
 *
 *   npx tsx scripts/aby-cycle.ts --date 2026-12-03
 *   npx tsx scripts/aby-cycle.ts --date 2026-12-03 --store /tmp/c/runs --out /tmp/c/forecasts
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { EvidenceStore, type EvidenceSummary } from '@aby/engine'
import type { TradingDay } from '@aby/contracts'
import { loadSnapshot } from '@aby/data'
import { SandboxRuntime, RuntimeError } from '../packages/host/src/runtime.ts'
import { createPythonRefresher } from '../packages/host/src/refresher.ts'
import { ForecastStore, FORWARD_EVIDENCE_UNAVAILABLE, resolveProvenance, shanghaiClock, type ForecastProvenance } from '../packages/host/src/forecastStore.ts'

export interface CycleOptions {
  date: TradingDay
  snapshotRoot: string
  runStorePath: string
  forecastRoot: string
  ledgerPath: string
  seed: number
  agentCount?: number
  /** Attempt the Python refresh when the day's snapshot is missing. */
  refresh: boolean
  now?: () => Date
  log?: (line: string) => void
}

export interface CycleReconciliation {
  date: TradingDay
  hit: boolean
  realizedReturn: number
  brier: number
  provenance: ForecastProvenance
  /** Compatibility field: replay diagnostics are never written to the forward ledger. */
  enteredLedger: boolean
  note: string
}

export interface CycleReport {
  date: TradingDay
  clock: { date: string; time: string; provenance: ForecastProvenance }
  snapshot: { date: TradingDay; snapshotId: string; refreshed: boolean; skippedRefresh: boolean }
  run: { runId: string; reused: boolean; status: string; ms: number }
  forecast: { frozenAt: string; provenance: ForecastProvenance; contentHash: string; pUp: number; pDown: number; pFlat: number }
  reconciliations: CycleReconciliation[]
  forwardEvidence: typeof FORWARD_EVIDENCE_UNAVAILABLE
  /** Read-only summary of the legacy ledger; not verified forward evidence. */
  evidence: EvidenceSummary
  warnings: string[]
}

const DEFAULT_SEED = 42

/** Identity of the engine code: content hash over its own sources. */
export function engineShaOf(engineSrcDir: string): string {
  if (!existsSync(engineSrcDir)) return 'engine-src-missing'
  const files = readdirSync(engineSrcDir).filter((name) => name.endsWith('.ts')).sort()
  const hash = createHash('sha256')
  for (const name of files) {
    hash.update(name)
    hash.update('\0')
    hash.update(readFileSync(join(engineSrcDir, name)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/** Identity of the parameter set; a missing config is hashed as an explicit sentinel. */
export function paramsShaOf(configPath: string): string {
  if (!existsSync(configPath)) return createHash('sha256').update('no-params-config').digest('hex')
  return createHash('sha256').update(readFileSync(configPath)).digest('hex')
}

/** Realised move for a replay date: sealed close over the prior baseline close. */
export function realizedReturnOf(input: { sealedClose: number; priorClose: number }): number {
  if (!(input.priorClose > 0) || !Number.isFinite(input.sealedClose)) {
    throw new Error('realizedReturn: 需要正的 priorClose 与有限的 sealedClose')
  }
  return input.sealedClose / input.priorClose - 1
}

/**
 * Provenance for a freeze happening at `at` for `date`. A cycle starting before
 * the 09:15 cut-off on the replay date is `pre_session`; anything after is
 * `post_hoc`. Both are recorded as-is — the point is to stop calling an
 * after-close freeze "pre-open".
 */
export function clipProvenance(at: Date, date: TradingDay): ForecastProvenance {
  return resolveProvenance({ frozenAt: at.toISOString(), replayDate: date })
}

export async function runCycle(options: CycleOptions): Promise<CycleReport> {
  const now = options.now ?? (() => new Date())
  const log = options.log ?? (() => undefined)
  const warnings: string[] = []
  const startedAt = Date.now()
  const forecastStore = new ForecastStore(options.forecastRoot)
  const legacyEvidence = new EvidenceStore(options.ledgerPath)
  const bundleDir = join(options.snapshotRoot, options.date)

  // ── 1. refresh ────────────────────────────────────────────────────────────
  let refreshed = false
  let skippedRefresh = false
  if (existsSync(join(bundleDir, 'manifest.json'))) {
    skippedRefresh = true
    log(`refresh: 跳过（${options.date} 快照已存在）`)
  } else if (!options.refresh) {
    throw new Error(`快照 ${options.date} 不存在，且未启用 --refresh`)
  } else {
    const refresher = createPythonRefresher({ snapshotRoot: options.snapshotRoot })
    const result = await refresher({ date: options.date })
    refreshed = !result.skipped
    skippedRefresh = result.skipped
    log(`refresh: ${refreshed ? '已刷新' : '已跳过'} ${options.date}`)
  }
  const bundle = loadSnapshot(bundleDir)
  const flatBand = bundle.manifest.flatBand ?? 0.002

  // ── 2. run baseline (reused when this date was already replayed) ──────────
  const existingForecast = forecastStore.first(options.date)
  const runtime = new SandboxRuntime({
    snapshotRoot: options.snapshotRoot,
    runStorePath: options.runStorePath,
    forecastRoot: options.forecastRoot,
    seed: options.seed,
    agentCount: options.agentCount,
    defaultDate: options.date,
  })
  let runId: string
  let reused = false
  if (existingForecast) {
    runId = existingForecast.runId
    reused = true
    log(`run: 复用已冻结预测的 run ${runId}（本日已循环过，不重跑）`)
  } else {
    const status = await runtime.startRun({ date: options.date, seed: options.seed, agentCount: options.agentCount })
    runId = status.runId
    log(`run: ${runId} ${status.status}`)
  }
  const runMs = Date.now() - startedAt

  // ── 3. freeze with provenance ─────────────────────────────────────────────
  const frozen = existingForecast ?? (() => {
    runtime.getPreopenForecast(runId, 'baseline', { now })
    return forecastStore.first(options.date)!
  })()
  const model = frozen.payload.model as { pUp: number; pDown: number; pFlat: number }
  log(`freeze: ${frozen.provenance} @ ${frozen.frozenAt}`)

  // ── 4. reconcile everything with truth available ──────────────────────────
  const reconciliations: CycleReconciliation[] = []
  const settlingAt = now()
  const candidates = forecastStore.unreconciledDates().filter((date) => date <= options.date)
  for (const date of candidates) {
    // A historical file on disk does not advance the injected clock.
    if (!(settlingAt.getTime() >= Date.parse(`${date}T15:00:00+08:00`))) continue
    const target = forecastStore.first(date)
    if (!target) continue
    const dir = join(options.snapshotRoot, date)
    if (!existsSync(join(dir, 'sealed', 'outcome_bars_5m.jsonl'))) {
      warnings.push(`${date}: 无 sealed 真值，跳过结算`)
      continue
    }
    const dayBundle = loadSnapshot(dir)
    const sealed = dayBundle.sealedBars ?? []
    const priorClose = dayBundle.baselineBars.at(-1)?.close ?? 0
    if (sealed.length === 0 || !(priorClose > 0)) {
      warnings.push(`${date}: 无 sealed 真值（sealedBars 为空或 priorClose 非正），跳过结算`)
      continue
    }
    const last = sealed[sealed.length - 1]!
    if (!(settlingAt.getTime() >= Date.parse(last.availableAt))) {
      warnings.push(`${date}: sealed 收盘价在结算时点不可用，跳过结算`)
      continue
    }
    const dayFlatBand = dayBundle.manifest.flatBand ?? flatBand
    try {
      const realizedReturn = realizedReturnOf({ sealedClose: last.close, priorClose })
      const reconciliation = forecastStore.reconcile(date, {
        forecastId: target.forecastId,
        realizedReturn,
        flatBand: dayFlatBand,
        now: () => settlingAt,
      })
      reconciliations.push({
        date,
        hit: reconciliation.hit,
        realizedReturn: reconciliation.realizedReturn,
        brier: reconciliation.brier,
        provenance: reconciliation.provenance,
        enteredLedger: false,
        note: `${dayBundle.manifest.fixture?.synthetic ? '合成夹具' : '回放'}诊断：无法验证实际盘前输入，不进入证据账本`,
      })
    } catch (error) {
      warnings.push(`${date}: 结算失败 ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return {
    date: options.date,
    clock: { ...shanghaiClock(now()), provenance: clipProvenance(now(), options.date) },
    snapshot: {
      date: options.date,
      snapshotId: bundle.manifest.snapshotId,
      refreshed,
      skippedRefresh,
    },
    run: { runId, reused, status: 'done', ms: runMs },
    forecast: {
      frozenAt: frozen.frozenAt,
      provenance: frozen.provenance ?? 'unmarked',
      contentHash: frozen.contentHash,
      pUp: model.pUp,
      pDown: model.pDown,
      pFlat: model.pFlat,
    },
    reconciliations,
    forwardEvidence: FORWARD_EVIDENCE_UNAVAILABLE,
    evidence: legacyEvidence.summarize(),
    warnings,
  }
}

export function formatReport(report: CycleReport): string {
  const pct = (value: number): string => `${(value * 100).toFixed(2)}%`
  const rows: string[] = []
  rows.push(`ABY cycle · ${report.date}`)
  rows.push('─'.repeat(64))
  rows.push(`clock        本地 ${report.clock.date} ${report.clock.time} → ${report.clock.provenance}`)
  rows.push(`snapshot     ${report.snapshot.snapshotId.slice(0, 19)}… ${report.snapshot.skippedRefresh ? '已存在(跳过 refresh)' : report.snapshot.refreshed ? '刚刷新' : '未刷新'}`)
  rows.push(`run          ${report.run.runId}${report.run.reused ? ' (复用)' : ''} · ${report.run.status} · ${report.run.ms}ms`)
  rows.push(`forecast     ${report.forecast.provenance} @ ${report.forecast.frozenAt}（不证明前瞻资格）`)
  rows.push(`             pUp ${pct(report.forecast.pUp)} / pDown ${pct(report.forecast.pDown)} / pFlat ${pct(report.forecast.pFlat)}`)
  if (report.reconciliations.length === 0) {
    rows.push('reconcile    无待结算预测')
  } else {
    for (const item of report.reconciliations) {
      rows.push(`reconcile    ${item.date} ret ${pct(item.realizedReturn)} ${item.hit ? '命中' : '未命中'} brier ${item.brier.toFixed(3)} [${item.provenance}] ${item.note}`)
    }
  }
  const { evidence } = report
  rows.push('─'.repeat(64))
  rows.push(`forward      不可用 · ${report.forwardEvidence.reason}`)
  rows.push(`legacy       n=${evidence.n} pending=${evidence.pending} hitRate=${evidence.hitRate === null ? '—' : pct(evidence.hitRate)} meanBrier=${evidence.meanBrier === null ? '—' : evidence.meanBrier.toFixed(4)} vsNull=${evidence.brierVsNull === null ? '—' : evidence.brierVsNull.toFixed(4)}（旧账本诊断，非前瞻证据）`)
  rows.push(`chain        ${evidence.chainIntact ? '完整' : `断裂于第 ${evidence.brokenAt} 行`}`)
  rows.push(`power        verdict=${evidence.power.verdict}`)
  rows.push(`             ${evidence.power.note}`)
  if (report.warnings.length > 0) {
    rows.push('─'.repeat(64))
    for (const warning of report.warnings) rows.push(`warning      ${warning}`)
  }
  return rows.join('\n')
}

interface ParsedArgs {
  date?: TradingDay
  snapshotRoot: string
  store: string
  out: string
  seed: number
  refresh: boolean
  json: boolean
  help: boolean
}

export function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    snapshotRoot: 'data/snapshots',
    store: '.aby-runs',
    out: 'forecasts',
    seed: DEFAULT_SEED,
    refresh: true,
    json: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    const next = (): string => {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`${arg} 需要一个值`)
      index += 1
      return value
    }
    switch (arg) {
      case '--date': parsed.date = next(); break
      case '--snapshots': parsed.snapshotRoot = next(); break
      case '--store': parsed.store = next(); break
      case '--out': parsed.out = next(); break
      case '--seed': parsed.seed = Number(next()); break
      case '--no-refresh': parsed.refresh = false; break
      case '--json': parsed.json = true; break
      case '--help': case '-h': parsed.help = true; break
      default: throw new Error(`未知参数 ${arg}`)
    }
  }
  return parsed
}

export const USAGE = `用法: npx tsx scripts/aby-cycle.ts --date YYYY-MM-DD [选项]

  --date <YYYY-MM-DD>   循环日期（默认：今天，+08）
  --snapshots <dir>     快照根目录（默认 data/snapshots）
  --store <dir>         运行存档目录（默认 .aby-runs）
  --out <dir>           预测与账本目录（默认 forecasts）
  --seed <n>            随机种子（默认 ${DEFAULT_SEED}）
  --no-refresh          跳过 Python 数据刷新
  --json                输出 JSON 报告
  -h, --help            显示本帮助

缺少可验证的实际盘前采集，前瞻入账不可用。回放冻结和结算仅用于诊断；
<out>/evidence-ledger.jsonl 是只读旧账本，不作为前瞻证据。`

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv)
  if (args.help) {
    console.log(USAGE)
    return 0
  }
  const date = args.date ?? shanghaiClock(new Date()).date
  const forecastRoot = resolve(args.out)
  mkdirSync(forecastRoot, { recursive: true })
  try {
    const report = await runCycle({
      date,
      snapshotRoot: args.snapshotRoot,
      runStorePath: args.store,
      forecastRoot,
      ledgerPath: join(forecastRoot, 'evidence-ledger.jsonl'),
      seed: args.seed,
      refresh: args.refresh,
      log: (line) => { if (!args.json) console.log(`  ${line}`) },
    })
    console.log(args.json ? JSON.stringify(report, null, 2) : formatReport(report))
    return 0
  } catch (error) {
    if (error instanceof RuntimeError) {
      console.error(`cycle 失败 [${error.code}]: ${error.message}`)
      return 2
    }
    console.error(`cycle 失败: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main(process.argv.slice(2))
}