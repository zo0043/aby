import { makeFixtureBundle, writeSnapshot } from '../packages/data/src/index.ts'

const dir = process.argv[2] ?? 'data/snapshots/2026-01-06'
const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
const result = writeSnapshot(dir, bundle)
console.log(JSON.stringify({
  dir: result.dir,
  snapshotId: result.manifest.snapshotId,
  replayDate: result.manifest.replayDate,
  baselineBars: bundle.baselineBars.length,
  sealedBars: bundle.sealedBars?.length,
  news: bundle.news.length,
  files: result.manifest.files.length,
}, null, 2))
