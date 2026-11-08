import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { createMarketSnapshot, loadSnapshot } from '../packages/data/src/index.ts'
import { runEnsemble } from '../packages/engine/src/index.ts'
import { fiveDayTruthWindows, runReplayBatch } from '../packages/engine/src/replayBatch.ts'
import type { Scenario } from '../packages/contracts/src/index.ts'

const root = 'data/snapshots'
const dates = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
  .map((entry) => entry.name)
  .sort()
if (dates.length === 0) throw new Error('no snapshots')

const truthByDate = new Map<string, number | null>()
for (const date of dates) {
  const bundle = loadSnapshot(`${root}/${date}`)
  const sealed = bundle.sealedBars ?? []
  const priorClose = bundle.baselineBars.at(-1)?.close ?? sealed[0]?.open ?? 0
  truthByDate.set(date, sealed.length > 0 && priorClose > 0 ? sealed[sealed.length - 1]!.close / priorClose - 1 : null)
}
const fiveDayByDate = fiveDayTruthWindows(dates.map((date) => truthByDate.get(date) ?? null))

const started = Date.now()
const result = await runReplayBatch(dates.map((date, index) => ({
  date,
  run: async () => {
    const bundle = loadSnapshot(`${root}/${date}`)
    const scenario: Scenario = {
      scenarioId: `batch-${date}`,
      tradingDay: date,
      snapshotId: bundle.manifest.snapshotId,
      seed: 42,
      tickMinutes: 5,
      agentTemplateId: 'roster-30',
      interventions: [],
      options: { socialGraph: true, contagion: true, sentimentTemperature: 0, closingAuction: true, arbT0: false, maxAgents: 30 },
    }
    return runEnsemble({
      runId: `batch-${date}`,
      scenario,
      snapshot: createMarketSnapshot(bundle),
      sealedBars: bundle.sealedBars,
      seedCount: 3,
      fiveDayReturn: fiveDayByDate[index],
    })
  },
})))
const report = {
  generatedAt: new Date().toISOString(),
  elapsedMs: Date.now() - started,
  snapshotCount: dates.length,
  days: result.days,
  split: result.split,
  aggregate: result.aggregate,
}
mkdirSync('data/reports', { recursive: true })
writeFileSync('data/reports/replay-batch.json', JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
