import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SnapshotManifest } from '@aby/contracts'
import { writeChecksums } from '../packages/data/src/snapshot.ts'

const root = 'data/snapshots'
for (const entry of readdirSync(root, { withFileTypes: true })) {
  if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue
  const dir = join(root, entry.name)
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as SnapshotManifest
  writeChecksums(dir, manifest)
  console.log(`checksums ${dir}`)
}
