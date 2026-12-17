import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, platform } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { canonicalJson } from '../packages/contracts/src/index.ts'
import { sha256 } from '../packages/research/src/validation.ts'
import { verifyHistoryBundle } from '../packages/research/src/history.ts'
import type { StudyProtocol } from '../packages/research/src/study.ts'

const repo = fileURLToPath(new URL('../', import.meta.url))
const cli = fileURLToPath(new URL('./research-evaluate.ts', import.meta.url))
const usage = 'Usage: ./node_modules/.bin/tsx scripts/benchmark-research.ts --history DIR --protocol FILE --source fixture|local [--trials 2..10] [--revised-history DIR]'
const stages = ['prediction', 'settlement', 'evaluation'] as const
type Stage = typeof stages[number]
interface Stats {
  verificationMs: number
  stages: Record<Stage, { computations: number; hit: boolean; elapsedMs: number }>
  cpu: { user: number; system: number }
  peakRssKiB: number
}
interface Report {
  protocol: StudyProtocol
  lineage: { batchId: string; calendarHash: string }
  protocolHash: string
  implementation: { sha256: string; node: string }
  frozen: { predictions: Array<{ targetDate: string }> }
  evaluation: { verdict: string; pairedCount: number; powerQualified: boolean; rows: Array<{ targetDate: string; label: number }> }
}

function artifactBytes(dir: string): number {
  const subdir = join(dir, 'research-artifacts-v1')
  return readdirSync(subdir).reduce((bytes, name) => bytes + statSync(join(subdir, name)).size, 0)
}

function run(history: string, protocol: string, cache?: string) {
  const args = ['--import', 'tsx', cli, '--history', history, '--protocol', protocol, '--cache-stats']
  if (cache !== undefined) args.push('--cache-dir', cache)
  const start = performance.now()
  const child = spawnSync(process.execPath, args, {
    cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300_000,
    env: { ...process.env, TSX_DISABLE_CACHE: '1' },
  })
  const wallMs = performance.now() - start
  if (child.error) throw child.error
  if (child.status !== 0) throw new Error(`evaluator failed: ${child.stderr.trim()}`)
  const stats: Stats = JSON.parse(child.stderr)
  return { stdout: child.stdout, result: JSON.parse(child.stdout) as Report, metrics: { wallMs,
    reportBytes: Buffer.byteLength(child.stdout), ...stats } }
}

const median = (xs: number[]) => {
  const ordered = [...xs].sort((a, b) => a - b)
  return (ordered[Math.floor((xs.length - 1) / 2)]! + ordered[Math.ceil((xs.length - 1) / 2)]!) / 2
}
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!

function main() {
  const { values, tokens } = parseArgs({ options: {
    history: { type: 'string' }, protocol: { type: 'string' }, source: { type: 'string' }, trials: { type: 'string' },
    'revised-history': { type: 'string' }, help: { type: 'boolean' },
  }, tokens: true })
  if (values.help) { console.log(usage); return }
  const seen = new Set()
  for (const token of tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name)) throw new Error(`duplicate --${token.name}`)
    seen.add(token.name)
  }
  const { source, 'revised-history': revision } = values
  const trials = Number(values.trials ?? 3)
  if (!values.history || !values.protocol || (source !== 'fixture' && source !== 'local') ||
      !Number.isInteger(trials) || trials < 2 || trials > 10) throw new Error(usage)
  const history = resolve(values.history)
  const protocol = resolve(values.protocol)
  const original = run(history, protocol)
  const preflight = original.result
  const sameImplementation = (report: Report) => report.implementation.sha256 === preflight.implementation.sha256 &&
    report.implementation.node === preflight.implementation.node
  if (preflight.frozen.predictions.length === 0) throw new Error('benchmark requires at least one forecast')
  if (revision !== undefined && !revision) throw new Error('revised history path must not be empty')
  const revised = revision === undefined ? undefined : resolve(revision)
  const correction = revised === undefined ? undefined : run(revised, protocol)
  if (revised !== undefined && correction) {
    const other = correction.result
    const originalInput = verifyHistoryBundle(history)
    const revisedInput = verifyHistoryBundle(revised)
    const end = preflight.frozen.predictions.at(-1)?.targetDate
    const left = preflight.evaluation.rows
    const right = other.evaluation.rows
    const unchangedInputs = originalInput.batchId === preflight.lineage.batchId &&
      revisedInput.batchId === other.lineage.batchId &&
      JSON.stringify(originalInput.sessions) === JSON.stringify(revisedInput.sessions) &&
      JSON.stringify(originalInput.bars.filter(bar => bar.tradeDate !== end)) ===
        JSON.stringify(revisedInput.bars.filter(bar => bar.tradeDate !== end))
    if (!end || !unchangedInputs || !sameImplementation(other) || preflight.protocolHash !== other.protocolHash ||
      JSON.stringify(preflight.frozen) !== JSON.stringify(other.frozen) ||
      left.length !== right.length || left.at(-1)?.targetDate !== end ||
      left.slice(0, -1).some((row, i) => row.targetDate !== right[i]?.targetDate || row.label !== right[i]?.label) ||
      right.at(-1)?.targetDate !== end || left.at(-1)?.label === right.at(-1)?.label)
      throw new Error('revised bundle must preserve the forecast, calendar and earlier labels, changing only the final settled label')
  }

  const scratch = mkdtempSync('/tmp/aby-bench-')
  try {
    const sensitivity = join(scratch, 'sensitivity.json')
    const predictionChange = join(scratch, 'prediction-change.json')
    const spec = preflight.protocol
    const variant = (path: string, settings: StudyProtocol) => {
      writeFileSync(path, JSON.stringify(settings))
      const report = run(history, path)
      if (!sameImplementation(report.result) || report.result.lineage.batchId !== preflight.lineage.batchId ||
          report.result.lineage.calendarHash !== preflight.lineage.calendarHash ||
          report.result.protocolHash !== sha256(canonicalJson(settings)))
        throw new Error('workload changed while pinning protocol variants')
      return report
    }
    const changedPrediction = variant(predictionChange, { ...spec, ridge: spec.ridge <= 50 ? spec.ridge * 2 : spec.ridge / 2 })
    const changedEvaluation = variant(sensitivity, { ...spec, bootstrap: { ...spec.bootstrap, seed: (spec.bootstrap.seed ^ 1) >>> 0 } })
    const plans = [
      { name: 'cold', prewarm: false, history, protocol, computations: [1, 1, 1], expected: original },
      { name: 'warm', prewarm: true, history, protocol, computations: [0, 0, 0], expected: original },
      { name: 'evaluation-change', prewarm: true, history, protocol: sensitivity, computations: [0, 0, 1], expected: changedEvaluation },
      ...(revised && correction ? [{ name: 'outcome-correction', prewarm: true, history: revised, protocol,
        computations: [0, 1, 1], expected: correction }] : []),
      { name: 'prediction-change', prewarm: true, history, protocol: predictionChange, computations: [1, 1, 1], expected: changedPrediction },
      { name: 'full-cache-reset', prewarm: true, history, protocol, computations: [1, 1, 1], expected: original },
    ]
    const cases = plans.map(plan => {
      const reportSha256 = sha256(plan.expected.stdout)
      const samples = Array.from({ length: trials }, (_, i) => {
        const initial = join(scratch, `${plan.name}-${i}`)
        mkdirSync(initial)
        const prewarm = plan.prewarm ? run(history, protocol, initial) : null
        if (prewarm && prewarm.stdout !== original.stdout) throw new Error('workload changed during prewarm')
        const cache = plan.name === 'full-cache-reset' ? initial + '-empty' : initial
        if (cache !== initial) mkdirSync(cache)
        const readCached = () => run(plan.history, plan.protocol, cache)
        const readUncached = () => run(plan.history, plan.protocol)
        const [uncached, cached] = i % 2 === 0 ? [readUncached(), readCached()] : [readCached(), readUncached()].reverse()
        if (!cached || !uncached || cached.stdout !== uncached.stdout) throw new Error(`report parity failed: ${plan.name}`)
        if (uncached.stdout !== plan.expected.stdout) throw new Error(`workload changed during benchmark: ${plan.name}`)
        stages.forEach((stage, index) => {
          if (cached.metrics.stages[stage].computations !== plan.computations[index] ||
              uncached.metrics.stages[stage].computations !== 1)
            throw new Error(`unexpected stage calls: ${plan.name}/${stage}`)
        })
        return { order: i % 2 === 0 ? 'uncached-first' : 'cached-first', prewarm: prewarm?.metrics ?? null, artifactBytes: artifactBytes(cache),
          reportSha256, uncached: uncached.metrics, cached: cached.metrics }
      })
      const uncached = samples.map(sample => sample.uncached.wallMs)
      const cached = samples.map(sample => sample.cached.wallMs)
      return { name: plan.name, parity: true, preflight: {
        lineage: plan.expected.result.lineage, protocolHash: plan.expected.result.protocolHash, reportSha256,
      }, trials: samples,
        uncached: { medianMs: median(uncached), p95Ms: p95(uncached) },
        cached: { medianMs: median(cached), p95Ms: p95(cached) },
        pairedMedianSpeedup: median(samples.map(pair => pair.uncached.wallMs / pair.cached.wallMs)) }
    })
    console.log(JSON.stringify({
      schemaVersion: 1, family: '510300-next-open-to-close-direction-v1', source, uniqueResearchQuestions: 1,
      baseline: 'current-uncached-cli', historicalSpeedup: null, sandboxSpeedup: null, acceptance100x: 'not-validated',
      scope: 'single serialized child process; app cache state only, OS cache uncontrolled',
      resourceContext: { node: process.versions.node, platform: platform(), availableParallelism: availableParallelism(), workers: 1 },
      workload: { original: preflight.lineage, protocolHash: preflight.protocolHash,
        pairedCount: preflight.evaluation.pairedCount, powerQualified: preflight.evaluation.powerQualified,
        verdict: preflight.evaluation.verdict, outcomeCorrection: revised !== undefined ? 'measured' : 'not-supplied' },
      cases,
    }, null, 2))
  } finally {
    rmSync(scratch, { recursive: true })
  }
}

try { main() } catch (error) {
  process.stderr.write(`benchmark-research: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
