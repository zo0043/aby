import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { createMarketSnapshot, eligibleSealedOutcome, verifiedFiveDayOutcomeReturns, loadSnapshot, replayInputs } from '../packages/data/src/index.ts'
import { runEnsemble } from '../packages/engine/src/index.ts'
import { runReplayBatch } from '../packages/engine/src/replayBatch.ts'
import type { Scenario } from '../packages/contracts/src/index.ts'

const root = 'data/snapshots'
const dates = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
  .map((entry) => entry.name)
  .sort()
if (dates.length === 0) throw new Error('no snapshots')

const started = Date.now()
const bundles = new Map(dates.map(date => [date, loadSnapshot(`${root}/${date}`)]))
const inputs = replayInputs(root, dates, bundles)
const outcomes = new Map(dates.flatMap(date => {
  const outcome = eligibleSealedOutcome(bundles.get(date)!)
  return outcome?.date === date ? [[date, outcome] as const] : []
}))
const fiveDayByDate = verifiedFiveDayOutcomeReturns([...outcomes.values()], inputs.calendarFor)
const result = await runReplayBatch(dates.map(date => ({
  date,
  run: async () => {
    const bundle = bundles.get(date)!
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
      sealedBars: outcomes.get(date)?.bars,
      seedCount: 3,
      fiveDayReturn: fiveDayByDate.get(date),
      ...inputs.historyFor(bundle),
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
