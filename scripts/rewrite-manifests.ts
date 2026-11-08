import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { SnapshotManifest } from '@aby/contracts'
import { canonicalJson } from '@aby/contracts'
import { computeSnapshotId, writeChecksums } from '../packages/data/src/snapshot.ts'

const root = 'data/snapshots'
for (const entry of readdirSync(root, { withFileTypes: true })) {
  if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue
  const dir = join(root, entry.name)
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as SnapshotManifest
  manifest.snapshotId = computeSnapshotId(manifest)
  manifest.checksum = `sha256:${createHash('sha256').update(canonicalJson({ snapshotId: manifest.snapshotId, files: manifest.files })).digest('hex')}`
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  writeChecksums(dir, manifest)
  console.log(`${entry.name} ${manifest.snapshotId}`)
}
