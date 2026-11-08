import { existsSync, rmSync } from 'node:fs'
import { nextTradingDay } from '../packages/engine/src/time.ts'
import { makeFixtureBundle } from '../packages/data/src/fixture.ts'
import { writeSnapshot } from '../packages/data/src/snapshot.ts'

const days = Number(process.argv[2] ?? 20)
const start = process.argv[3] ?? '2026-01-06'
const force = process.argv.includes('--force')
let replay = start
let baseline = '2026-01-05'
for (let index = 0; index < days; index++) {
  const dir = `data/snapshots/${replay}`
  if (existsSync(dir) && force) rmSync(dir, { recursive: true, force: true })
  if (existsSync(dir)) {
    console.log(`skip ${dir}`)
  } else {
    const drift = (index * 2654435761) % 2 === 0 ? 0.006 : -0.006
    const bundle = makeFixtureBundle({
      replayDate: replay,
      baselineDay: baseline,
      seed: 42 + index,
      startPrice: Math.round((4 + index * 0.02) * 1000) / 1000,
      baselineDrift: drift / 3,
      sealedDrift: drift,
      sealedSeedOffset: 1,
    })
    const written = writeSnapshot(dir, bundle)
    console.log(`wrote ${dir} ${written.manifest.snapshotId}`)
  }
  baseline = replay
  replay = nextTradingDay(replay)
}
