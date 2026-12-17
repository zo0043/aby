import { parseArgs } from 'node:util'
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { canonicalJson } from '../packages/contracts/src/index.ts'
import { verifyHistoryBundle } from '../packages/research/src/history.ts'
import { evaluate, forecast, forecastView, settle, type StudyProtocol } from '../packages/research/src/study.ts'
import { day, keys, numberBetween, object, sha256, window } from '../packages/research/src/validation.ts'

import { ResearchArtifactCache, type ArtifactIdentity } from '../packages/research/src/artifacts.ts'

const usage = 'Usage: ./node_modules/.bin/tsx scripts/research-evaluate.ts --history DIR --protocol FILE [--cache-dir EXISTING_DIR] [--cache-stats]'
const maxProtocolBytes = 16 * 1024

/** Fingerprint this source CLI's numeric/validation implementation, including local helpers. */
function implementationFingerprint() {
  const files = [
    'scripts/research-evaluate.ts',
    'packages/research/src/history.ts',
    'packages/research/src/study.ts',
    'packages/research/src/validation.ts',
    'packages/engine/src/blockBootstrap.ts',
    'packages/engine/src/rng.ts',
    'packages/contracts/src/index.ts',
  ]
  const sources = files.map(path => ({ path, sha256: sha256(readFileSync(new URL(`../${path}`, import.meta.url))) }))
  return { sha256: sha256(canonicalJson(sources)), node: process.versions.node }
}

function loadProtocol(path: string): StudyProtocol {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let content: string
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxProtocolBytes) throw new Error('invalid research protocol file')
    const bytes = Buffer.alloc(stat.size + 1)
    let total = 0
    while (total < bytes.length) {
      const count = readSync(fd, bytes, total, bytes.length - total, null)
      if (count === 0) break
      total += count
    }
    if (total !== stat.size) throw new Error('research protocol changed during read')
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total))
  } finally {
    closeSync(fd)
  }
  const p = object(JSON.parse(content) as unknown, 'research protocol')
  keys(p, ['schemaVersion', 'trainingStart', 'evaluation', 'minTrain', 'ridge', 'delta', 'bootstrap', 'minPaired',
    'minCoverage', 'designAlternative'], 'research protocol')
  if (p.schemaVersion !== 1) throw new Error('unsupported research protocol version')
  const bs = object(p.bootstrap, 'bootstrap protocol')
  keys(bs, ['blockLengths', 'replicates', 'seed'], 'bootstrap protocol')
  if (!Array.isArray(bs.blockLengths) || bs.blockLengths.length < 1 || bs.blockLengths.length > 8)
    throw new Error('invalid bootstrap blockLengths')
  const blockLengths = bs.blockLengths.map(v => numberBetween(v, 1, 200, 'bootstrap block length', true))
  if (blockLengths.some((v, i) => i > 0 && blockLengths[i - 1]! >= v))
    throw new Error('bootstrap blockLengths must be strictly increasing')
  const delta = numberBetween(p.delta, Number.EPSILON, 1, 'practical threshold')
  const designAlternative = numberBetween(p.designAlternative, delta, 1, 'design alternative')
  if (designAlternative <= delta) throw new Error('design alternative must exceed practical threshold')
  const trainingStart = day(p.trainingStart)
  const evaluation = window(p.evaluation, 'evaluation window')
  if (trainingStart >= evaluation.start) throw new Error('training start must precede evaluation')
  return {
    schemaVersion: 1,
    trainingStart,
    evaluation,
    minTrain: numberBetween(p.minTrain, 2, 20_000, 'minimum training count', true),
    ridge: numberBetween(p.ridge, 1e-6, 100, 'ridge penalty'),
    delta,
    bootstrap: {
      blockLengths,
      replicates: numberBetween(bs.replicates, 100, 5_000, 'bootstrap replicates', true),
      seed: numberBetween(bs.seed, 0, 0xFFFFFFFF, 'bootstrap seed', true),
    },
    minPaired: numberBetween(p.minPaired, 3, 20_000, 'minimum paired count', true),
    minCoverage: numberBetween(p.minCoverage, Number.EPSILON, 1, 'minimum coverage'),
    designAlternative,
  }
}

function cacheRoot(path: string, historyPath: string) {
  const repo = realpathSync(new URL('../', import.meta.url))
  const requested = resolve(path)
  const actual = realpathSync(requested)
  if (!statSync(actual).isDirectory()) throw new Error('research cache requires an existing directory')
  const inside = (parent: string, child: string) => {
    const rel = relative(parent, child)
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
  }
  const artifactDir = resolve(actual, 'research-artifacts-v1')
  for (const name of ['data/snapshots', 'data/reports', '.aby-cache', '.aby-runs', 'forecasts']) {
    const path = resolve(repo, name)
    let resolved = path
    try { resolved = realpathSync(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (inside(path, requested) || [path, resolved].some(root =>
      inside(root, actual) || inside(root, artifactDir) || inside(artifactDir, root)))
      throw new Error('research cache must be outside protected generated data')
  }
  const history = realpathSync(historyPath)
  if (inside(history, actual) || inside(artifactDir, history))
    throw new Error('research cache must be separate from the history bundle')
  return actual
}

async function main() {
  const { values, tokens } = parseArgs({
    options: { history: { type: 'string' }, protocol: { type: 'string' }, help: { type: 'boolean' },
      'cache-dir': { type: 'string' }, 'cache-stats': { type: 'boolean' } },
    tokens: true,
  })
  if (values.help) {
    console.log(usage)
    return
  }
  for (const opt of ['history', 'protocol']) {
    if (tokens.filter(t => t.kind === 'option' && t.name === opt).length !== 1)
      throw new Error(`specify --${opt} exactly once; ${usage}`)
  }
  if (!values.history || !values.protocol) throw new Error(usage)
  if (tokens.filter(t => t.kind === 'option' && t.name === 'cache-dir').length > 1 || values['cache-dir'] === '')
    throw new Error('specify one nonempty --cache-dir')
  const verifyStarted = performance.now()
  const protocol = loadProtocol(values.protocol)
  const bundle = verifyHistoryBundle(values.history)
  if (protocol.trainingStart < bundle.query.start || protocol.evaluation.end > bundle.query.end)
    throw new Error('study windows fall outside verified calendar coverage')
  const implementation = implementationFingerprint()
  const cache = values['cache-dir'] === undefined ? undefined : new ResearchArtifactCache(cacheRoot(values['cache-dir'], values.history))
  const verificationMs = performance.now() - verifyStarted
  const stages: Record<string, { computations: number; hit: boolean; elapsedMs: number }> = {}
  async function stage<T>(kind: string, identify: () => ArtifactIdentity['dependencies'], compute: () => T): Promise<T> {
    const start = performance.now()
    let computations = 0
    const computeOnce = () => { computations++; return compute() }
    // Text payloads preserve property order on both verified cache hits and report stdout.
    const record = cache ? await cache.getOrCompute({ kind, version: '510300-study-v1', dependencies: identify() },
      () => JSON.stringify(computeOnce())) : undefined
    const value = record ? JSON.parse(record.value) as T : computeOnce()
    stages[kind] = { computations, hit: record?.hit ?? false, elapsedMs: performance.now() - start }
    return value
  }
  const view = forecastView(protocol, bundle.sessions, bundle.bars)
  const { trainingStart, evaluation, ridge, minTrain } = protocol
  const frozen = await stage('prediction', () => ({
    implementation, protocol: { trainingStart, evaluation, ridge, minTrain },
    visibleHash: sha256(canonicalJson(view)),
  }), () => forecast(protocol, view.sessions, view.bars))
  const byDate = new Map(bundle.bars.map(bar => [bar.tradeDate, bar]))
  const scored = await stage('settlement', () => ({
    implementation, frozenHash: sha256(canonicalJson(frozen)),
    outcomeHash: sha256(canonicalJson(frozen.predictions.map(p => byDate.get(p.targetDate) ?? null))),
  }), () => settle(frozen, date => byDate.get(date)))
  const report = await stage('evaluation', () => ({
    implementation, pairedHash: sha256(canonicalJson(scored)),
    protocol: { delta: protocol.delta, bootstrap: protocol.bootstrap, minCoverage: protocol.minCoverage,
      minPaired: protocol.minPaired, designAlternative: protocol.designAlternative },
  }), () => evaluate(protocol, scored))
  console.log(JSON.stringify({
    schemaVersion: 1,
    studyId: '510300-next-open-to-close-direction-v1',
    evidenceClass: 'historical-proxy-development',
    symbol: bundle.symbol,
    calendarId: bundle.calendarId,
    lineage: { batchId: bundle.batchId, calendarHash: bundle.calendarHash },
    protocol,
    protocolHash: sha256(canonicalJson(protocol)),
    implementation,
    frozen,
    evaluation: report,
    note: 'Retrospective availability proxy; no confirmation, executable return, or investment advice.',
  }, null, 2))
  if (values['cache-stats']) process.stderr.write(JSON.stringify({ verificationMs, stages, cpu: process.cpuUsage(),
    peakRssKiB: process.resourceUsage().maxRSS }) + '\n')
}

try {
  await main()
} catch (error) {
  process.stderr.write(`research-evaluate: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
