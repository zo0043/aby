import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { INFO_POLICY, ROLE_PARAMS } from '../packages/engine/src/psychology.ts'
import type { SnapshotManifest } from '../packages/contracts/src/index.ts'

const params = {
  version: 'psy-2026.02',
  roles: ROLE_PARAMS,
  infoPolicy: INFO_POLICY,
  stateDecay: { fear: 0.86, greed: 0.88, confidence: 0.9, stress: 0.84, regret: 0.9 },
  initialState: { fear: [0.08, 0.28], greed: [0.08, 0.32], confidence: [0.42, 0.65], stress: [0.04, 0.16], regret: [0, 0.08] },
  beliefUpdate: { learning: [0.1, 0.3], uncertaintyDecay: 0.9, anchorWeight: 0.04, clip: [-0.08, 0.08] },
  contagion: { thresholdBase: 0.08, thresholdHerding: 0.25, thresholdStress: 0.1, followRate: 8, leaderToRetail: 0.2 },
  biases: ['disposition', 'loss_aversion', 'overconfidence', 'herding', 'fomo', 'anchoring', 'attention'],
  calibrationProtocol: { train: 0.6, validation: 0.2, test: 0.2, leakageProbeDays: 20, minScoredDays: 20 },
}
const content = `${JSON.stringify(params, null, 2)}\n`
mkdirSync('config', { recursive: true })
writeFileSync('config/psychology.json', content, 'utf8')
const parameterHash = createHash('sha256').update(content).digest('hex')

const reportPath = 'data/reports/replay-batch.json'
const report = existsSync(reportPath)
  ? JSON.parse(readFileSync(reportPath, 'utf8')) as {
      generatedAt: string
      split: { train: string[]; validation: string[]; test: string[] }
      aggregate: { scoredDays: number; hitRate: number | null; meanBrier: number | null; meanEce: number | null }
    }
  : undefined

const root = 'data/snapshots'
const dates = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
  .map((entry) => entry.name)
  .sort()
let updated = 0
for (const date of dates) {
  const path = join(root, date, 'manifest.json')
  if (!existsSync(path)) continue
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as SnapshotManifest
  manifest.parameters = { ...manifest.parameters, path: 'config/psychology.json', sha256: parameterHash }
  manifest.versions = { ...manifest.versions, parameters: params.version }
  if (report) {
    manifest.calibration = {
      paramsVersion: params.version,
      synthetic: true,
      trainDates: report.split.train as SnapshotManifest['replayDate'][],
      validationDates: report.split.validation as SnapshotManifest['replayDate'][],
      testDates: report.split.test as SnapshotManifest['replayDate'][],
      metrics: {
        scoredDays: report.aggregate.scoredDays,
        hitRate: report.aggregate.hitRate,
        meanBrier: report.aggregate.meanBrier,
        meanEce: report.aggregate.meanEce,
      },
      generatedAt: report.generatedAt,
      notes: 'fixture/synthetic snapshots; metrics are process calibration, not a statistical claim',
    }
  }
  writeFileSync(path, JSON.stringify(manifest, null, 2), 'utf8')
  updated++
}
const calibrationReport = {
  generatedAt: new Date().toISOString(),
  parameterHash,
  paramsVersion: params.version,
  snapshotsUpdated: updated,
  report: report ?? null,
  notes: [
    'All snapshots are synthetic fixtures; calibration validates mechanics and process scale, not real predictive skill.',
    'Train/validation/test are chronological 60/20/20 splits from data/reports/replay-batch.json.',
    'Real 2026 data must be refreshed through the Python sidecar before any research conclusion.',
  ],
}
writeFileSync('data/reports/calibration.json', `${JSON.stringify(calibrationReport, null, 2)}\n`, 'utf8')
console.log(JSON.stringify({ parameterHash, snapshotsUpdated: updated, calibration: report?.aggregate ?? null }, null, 2))
