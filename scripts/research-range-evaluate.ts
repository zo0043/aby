import { closeSync, constants, fstatSync, openSync, readSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { canonicalJson } from '../packages/contracts/src/index.ts'
import { verifyHistoryBundle } from '../packages/research/src/history.ts'
import { evaluateRange, forecastRange, parseRangeProtocol, settleRange } from '../packages/research/src/rangeStudy.ts'
import { sha256 } from '../packages/research/src/validation.ts'

const usage = `Usage: ./node_modules/.bin/tsx scripts/research-range-evaluate.ts --history DIR --protocol FILE
Offline 510300 distribution study (historical proxy, not confirmation).
Protocol example (illustrative thresholds; freeze choices before inspecting evaluation outcomes):
{"schemaVersion":1,"trainingStart":"2020-01-01","evaluation":{"start":"2024-01-01","end":"2024-12-30"},"lambda":0.94,"sigmaFloor":0.001,"minHistory":80,"minPaired":60,"minCoverage":0.95,"delta":0.0001,"bootstrap":{"blockLengths":[5,20],"replicates":2000,"seed":51}}`

function readProtocol(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 16 * 1024) throw new Error('invalid range protocol file')
    const bytes = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, null)
      if (n === 0) break
      length += n
    }
    if (length !== stat.size) throw new Error('range protocol changed during read')
    return parseRangeProtocol(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))))
  } finally {
    closeSync(fd)
  }
}

function main() {
  const { values, tokens } = parseArgs({ options: {
    history: { type: 'string' }, protocol: { type: 'string' }, help: { type: 'boolean' },
  }, tokens: true })
  if (values.help) { console.log(usage); return }
  for (const key of ['history', 'protocol']) {
    if (tokens.filter(t => t.kind === 'option' && t.name === key).length !== 1) throw new Error(`specify --${key} exactly once`)
  }
  if (!values.history || !values.protocol) throw new Error(usage)
  const protocol = readProtocol(values.protocol)
  const bundle = verifyHistoryBundle(values.history)
  if (protocol.trainingStart < bundle.query.start || protocol.evaluation.end > bundle.query.end)
    throw new Error('range study windows fall outside verified calendar coverage')
  // The future closing price is not available through the prediction boundary.
  const visible = bundle.bars.filter(row => row.tradeDate >= protocol.trainingStart && row.tradeDate <= protocol.evaluation.end)
  const frozen = forecastRange(protocol, bundle.sessions, visible)
  const byDate = new Map(bundle.bars.map(row => [row.tradeDate, row]))
  const evaluation = evaluateRange(protocol, settleRange(frozen, date => byDate.get(date)))
  const sources = [
    'scripts/research-range-evaluate.ts', 'packages/research/src/rangeStudy.ts', 'packages/research/src/history.ts',
    'packages/research/src/validation.ts', 'packages/contracts/src/index.ts', 'packages/engine/src/blockBootstrap.ts', 'packages/engine/src/rng.ts',
  ].map(path => ({ path, sha256: sha256(readFileSync(new URL(`../${path}`, import.meta.url))) }))
  console.log(JSON.stringify({
    schemaVersion: 1, studyId: '510300-next-open-to-close-distribution-v1',
    evidenceClass: 'historical-proxy-development', symbol: bundle.symbol, calendarId: bundle.calendarId,
    metric: 'empirical-crps', lineage: { batchId: bundle.batchId, calendarHash: bundle.calendarHash },
    protocol, protocolHash: sha256(canonicalJson(protocol)),
    implementation: { sha256: sha256(canonicalJson(sources)), node: process.versions.node },
    methods: {
      target: 'Next official SSE session close/open − 1; T 15:30 Shanghai proxy decision.',
      baseline: 'Expanding empirical CDF of visible open-to-close returns.',
      challenger: 'Daily, nonseasonal EWMA mean and innovation variance; first two eligible returns initialize the state. Later returns are standardized against the previous state. Transform prior innovations by the forecast state, flooring support at −1.',
      intervals: 'Central 80% empirical inverse-CDF intervals; inclusive coverage. Extreme: |outcome| exceeds the forecast-time 90th percentile of historical |return|. Diagnostic only.',
      inference: '95% moving-block paired CRPS deltas (challenger − baseline). Non-IID blocks only; effective count capped at nominal.',
    },
    frozen, evaluation,
    note: 'Historical availability is a proxy. This diagnostic is not confirmation, a trading return, or investment advice.',
  }, null, 2))
}

try { main() } catch (error) {
  process.stderr.write(`research-range-evaluate: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
