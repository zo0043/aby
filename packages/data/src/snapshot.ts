import type {
  Bar,
  DailyBar,
  EtfNav,
  FundFlow,
  HoldingProxy,
  MarketSnapshot,
  MarketView,
  NewsItem,
  PcfSnapshot,
  SnapshotBundle,
  SnapshotFile,
  SnapshotManifest,
  SocialDigest,
  StyleLaneRecord,
  Sourced,
} from '@aby/contracts'
import { canonicalJson, FutureDataError } from '@aby/contracts'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function createMarketSnapshot(bundle: SnapshotBundle): MarketSnapshot {
  const origin = bundle.manifest.fixture?.synthetic ? 'fixture' : bundle.manifest.generator.name
  return {
    manifest: bundle.manifest,
    slice(asOf, tickIndex) {
      const cutoff = instantMs(asOf)
      const visibleBars = bundle.baselineBars.filter((bar) => instantMs(bar.availableAt) <= cutoff)
      const visibleDaily = bundle.baselineDaily.filter((bar) => instantMs(bar.availableAt) <= cutoff)
      const news = bundle.news.filter((item) => instantMs(item.availableAt) <= cutoff)
      const social = latest(bundle.social, cutoff, (item) => item.asOf)
      const fundFlow = latest(bundle.fundFlow, cutoff, (item) => item.asOf)
      const holdings = latest(bundle.holdings, cutoff, (item) => item.asOf)
      const styleLanes = (bundle.styleLanes ?? []).filter((item) => instantMs(item.availableAt) <= cutoff)
      const pcf = bundle.pcf && instantMs(bundle.pcf.asOf) <= cutoff ? bundle.pcf : undefined
      const nav = bundle.nav && instantMs(bundle.nav.asOf) <= cutoff ? bundle.nav : undefined
      const priorClose = visibleBars.length > 0
        ? visibleBars[visibleBars.length - 1]!.close
        : visibleDaily.length > 0
          ? visibleDaily[visibleDaily.length - 1]!.close
          : 0
      const futureCount = bundle.news.filter((item) => instantMs(item.availableAt) > cutoff).length +
        bundle.social.filter((item) => instantMs(item.asOf) > cutoff).length +
        bundle.fundFlow.filter((item) => instantMs(item.asOf) > cutoff).length +
        bundle.holdings.filter((item) => instantMs(item.asOf) > cutoff).length +
        (bundle.styleLanes ?? []).filter((item) => instantMs(item.availableAt) > cutoff).length
      const streamTimes = news.map((item) => item.availableAt)
      if (social) streamTimes.push(social.asOf)
      if (fundFlow) streamTimes.push(fundFlow.asOf)
      const view: MarketView = {
        asOf,
        tickIndex,
        session: sessionFor(tickIndex),
        symbol: '510300',
        bars5m: visibleBars.length > 0
          ? sourced(visibleBars, visibleBars[visibleBars.length - 1]!.availableAt, visibleBars[visibleBars.length - 1]!.sourceMark, origin)
          : { status: 'missing', reason: 'not_covered', expectedAt: bundle.manifest.baselineAsOf },
        priorClose,
        limitUp: Math.round(priorClose * 1.1 * 1000) / 1000,
        limitDown: Math.round(priorClose * 0.9 * 1000) / 1000,
        news,
        social: social
          ? sourced(social, social.asOf, social.sourceMark, origin)
          : { status: 'missing', reason: 'not_published' },
        fundFlow: fundFlow
          ? sourced(fundFlow, fundFlow.asOf, fundFlow.sourceMark, origin)
          : { status: 'missing', reason: 'not_published' },
        holdings: holdings
          ? sourced(holdings, holdings.asOf, holdings.sourceMark, origin)
          : { status: 'missing', reason: 'not_published', source: 'proxy' },
        styleLanes: styleLanes.length > 0
          ? sourced(styleLanes, styleLanes[styleLanes.length - 1]!.availableAt, styleLanes[styleLanes.length - 1]!.sourceMark, origin)
          : undefined,
        pcf: pcf ? sourced(pcf, pcf.asOf, pcf.sourceMark, origin) : undefined,
        nav: nav ? sourced(nav, nav.asOf, nav.sourceMark, origin) : undefined,
        readiness: bundle.manifest.readiness,
        audit: {
          rejectedFutureRecords: futureCount,
          newestAvailableAt: latest(streamTimes, cutoff, (timestamp) => timestamp) ?? null,
        },
      }
      return view
    },
    readVisible(record, asOf) {
      const available = instantMs(record.availableAt)
      const cutoff = instantMs(asOf)
      if (!Number.isFinite(available) || !Number.isFinite(cutoff)) {
        throw new FutureDataError('record visibility requires valid offset-bearing timestamps')
      }
      if (available > cutoff) {
        throw new FutureDataError(`record available at ${record.availableAt} is after asOf ${asOf}`)
      }
      return record
    },
  }
}

function sourced<T>(value: T, availableAt: string, source: 'real' | 'proxy' | 'simulated', origin: string): Sourced<T> {
  return {
    status: 'present',
    value,
    publishedAt: availableAt,
    availableAt,
    ingestedAt: availableAt,
    source,
    origin,
  }
}

// A timezone-free Date.parse would silently use the machine's local zone.
function instantMs(value: string): number {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    ? Date.parse(value)
    : Number.NaN
}

function latest<T>(items: T[], cutoff: number, get: (item: T) => string): T | undefined {
  let chosen: T | undefined
  let newest = -Infinity
  for (const item of items) {
    const instant = instantMs(get(item))
    // Keep the last record when publication instants tie.
    if (instant <= cutoff && instant >= newest) {
      chosen = item
      newest = instant
    }
  }
  return chosen
}

function sessionFor(tickIndex: number): MarketView['session'] {
  if (tickIndex < 0) return 'call_auction'
  if (tickIndex < 24) return 'morning'
  if (tickIndex < 48) return 'afternoon'
  return 'closed'
}

export interface WriteSnapshotResult {
  dir: string
  manifest: SnapshotManifest
}

export function writeSnapshot(dir: string, bundle: SnapshotBundle): WriteSnapshotResult {
  mkdirSync(dir, { recursive: true })
  const files: Array<{ file: SnapshotFile; content: string }> = [
    { file: fileEntry('baseline/bars_5m.jsonl', 'jsonl', bundle.baselineBars.length, 'bar_5m@1.0.0', 'baseline'), content: jsonl(bundle.baselineBars) },
    { file: fileEntry('baseline/daily.jsonl', 'jsonl', bundle.baselineDaily.length, 'daily_bar@1.0.0', 'baseline'), content: jsonl(bundle.baselineDaily) },
    { file: fileEntry('stream/news.jsonl', 'jsonl', bundle.news.length, 'news@1.0.0', 'stream'), content: jsonl(bundle.news) },
    { file: fileEntry('stream/social.jsonl', 'jsonl', bundle.social.length, 'social_digest@1.0.0', 'stream'), content: jsonl(bundle.social) },
    { file: fileEntry('stream/fundflow.jsonl', 'jsonl', bundle.fundFlow.length, 'fund_flow@1.0.0', 'stream'), content: jsonl(bundle.fundFlow) },
    { file: fileEntry('baseline/holdings.jsonl', 'jsonl', bundle.holdings.length, 'holding_proxy@1.0.0', 'baseline'), content: jsonl(bundle.holdings) },
    { file: fileEntry('baseline/style_lanes.jsonl', 'jsonl', bundle.styleLanes?.length ?? 0, 'style_lane@1.0.0', 'baseline'), content: jsonl(bundle.styleLanes ?? []) },
    { file: fileEntry('baseline/pcf.json', 'json', bundle.pcf?.constituents.length ?? 0, 'pcf@1.0.0', 'baseline'), content: JSON.stringify(bundle.pcf ?? null, null, 2) },
    { file: fileEntry('baseline/nav.json', 'json', bundle.nav ? 1 : 0, 'etf_nav@1.0.0', 'baseline'), content: JSON.stringify(bundle.nav ?? null, null, 2) },
    { file: fileEntry('sealed/outcome_bars_5m.jsonl', 'jsonl', bundle.sealedBars?.length ?? 0, 'bar_5m@1.0.0', 'sealed'), content: jsonl(bundle.sealedBars ?? []) },
  ]
  const manifest: SnapshotManifest = {
    ...bundle.manifest,
    files: files.map(({ file, content }) => ({
      ...file,
      bytes: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    })),
    counts: countMarks(bundle),
  }
  manifest.snapshotId = computeSnapshotId(manifest)
  manifest.checksum = `sha256:${createHash('sha256').update(canonicalJson({ snapshotId: manifest.snapshotId, files: manifest.files })).digest('hex')}`
  for (const { file, content } of files) {
    const target = join(dir, file.path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
  const manifestText = JSON.stringify(manifest, null, 2)
  writeFileSync(join(dir, 'manifest.json'), manifestText, 'utf8')
  writeChecksums(dir, manifest, new Map([
    ...files.map(({ file, content }) => [file.path, content] as const),
    ['manifest.json', manifestText] as const,
  ]))
  return { dir, manifest }
}

export function computeSnapshotId(manifest: SnapshotManifest): string {
  const identity = {
    schemaVersion: manifest.schemaVersion,
    datasetVersion: manifest.datasetVersion,
    replayDate: manifest.replayDate,
    baselineAsOf: manifest.baselineAsOf,
    files: [...manifest.files]
      .map((file) => ({ path: file.path, sha256: file.sha256 }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  }
  return `sha256:${createHash('sha256').update(canonicalJson(identity)).digest('hex')}`
}

export function writeChecksums(dir: string, manifest: SnapshotManifest, contents?: Map<string, string>): void {
  const paths = [...new Set([...manifest.files.map((file) => file.path), 'manifest.json'])].sort()
  const lines = paths.map((path) => {
    const content = contents?.get(path) ?? readFileSync(join(dir, path), 'utf8')
    const hash = createHash('sha256').update(content).digest('hex')
    return `${hash}  ${path}`
  })
  writeFileSync(join(dir, 'checksums.sha256'), `${lines.join('\n')}\n`, 'utf8')
}

export function verifyChecksums(dir: string, manifest: SnapshotManifest): void {
  const checksumPath = join(dir, 'checksums.sha256')
  if (!existsSync(checksumPath)) return
  const expected = new Map<string, string>()
  for (const line of readFileSync(checksumPath, 'utf8').split('\n').filter(Boolean)) {
    const match = /^([a-f0-9]{64})\s{2}(.+)$/.exec(line)
    if (!match) throw new Error(`invalid checksum line: ${line}`)
    expected.set(match[2]!, match[1]!)
  }
  for (const path of [...manifest.files.map((file) => file.path), 'manifest.json']) {
    const hash = expected.get(path)
    if (!hash) throw new Error(`checksum missing for ${path}`)
    const actual = createHash('sha256').update(readFileSync(join(dir, path))).digest('hex')
    if (actual !== hash) throw new Error(`checksum mismatch for ${path}`)
  }
}

export function loadSnapshot(dir: string): SnapshotBundle {
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) throw new Error(`snapshot manifest not found: ${manifestPath}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as SnapshotManifest
  validateManifest(manifest)
  verifyChecksums(dir, manifest)
  const read = (path: string): string => readFileSync(join(dir, path), 'utf8')
  const baselineBars = parseJsonl<Bar>(read('baseline/bars_5m.jsonl'))
  const baselineDaily = parseJsonl<DailyBar>(read('baseline/daily.jsonl'))
  const news = parseJsonl<NewsItem>(read('stream/news.jsonl'))
  const social = parseJsonl<SocialDigest>(read('stream/social.jsonl'))
  const fundFlow = parseJsonl<FundFlow>(read('stream/fundflow.jsonl'))
  const holdings = parseJsonl<HoldingProxy>(read('baseline/holdings.jsonl'))
  const styleLanes = existsSync(join(dir, 'baseline/style_lanes.jsonl'))
    ? parseJsonl<StyleLaneRecord>(read('baseline/style_lanes.jsonl'))
    : undefined
  const pcf = JSON.parse(read('baseline/pcf.json')) as PcfSnapshot | null
  const nav = JSON.parse(read('baseline/nav.json')) as EtfNav | null
  const sealedBars = parseJsonl<Bar>(read('sealed/outcome_bars_5m.jsonl'))
  return {
    manifest,
    baselineBars,
    baselineDaily,
    news,
    social,
    fundFlow,
    holdings,
    styleLanes,
    pcf: pcf ?? undefined,
    nav: nav ?? undefined,
    sealedBars,
  }
}

export function validateManifest(manifest: SnapshotManifest): void {
  const required: Array<keyof SnapshotManifest> = ['snapshotId', 'replayDate', 'baselineTradeDate', 'baselineAsOf', 'readinessAsOf', 'sources', 'coverage', 'files', 'counts', 'missing', 'versions', 'compat', 'readiness']
  for (const key of required) {
    if (manifest[key] === undefined || manifest[key] === null) throw new Error(`manifest missing required field: ${key}`)
  }
  if (!manifest.files.every((file) => file.sha256 && file.sha256.length === 64)) {
    throw new Error('manifest contains a file without sha256')
  }
  if (manifest.replayDate <= manifest.baselineTradeDate) throw new Error('replayDate must be after baselineTradeDate')
}

function fileEntry(path: string, format: 'json' | 'jsonl', rows: number, schema: string, visibility: SnapshotFile['visibility']): SnapshotFile {
  return { path, format, rows, bytes: 0, sha256: '', schema, visibility }
}
function jsonl<T>(items: T[]): string {
  return items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '')
}
function parseJsonl<T>(content: string): T[] {
  return content.split('\n').filter(Boolean).map((line) => JSON.parse(line) as T)
}
function countMarks(bundle: SnapshotBundle): SnapshotManifest['counts'] {
  const records = [...bundle.baselineBars, ...bundle.baselineDaily, ...bundle.news, ...bundle.social, ...bundle.fundFlow, ...bundle.holdings, ...(bundle.styleLanes ?? []), ...(bundle.sealedBars ?? [])]
  const counts = { real: 0, proxy: 0, simulated: 0, byDataset: {} as Record<string, { real: number; proxy: number; simulated: number }> }
  for (const record of records) {
    const mark = 'sourceMark' in record ? record.sourceMark : 'simulated'
    counts[mark]++
  }
  return counts
}
